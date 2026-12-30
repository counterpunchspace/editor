/**
 * Undo of an edit from a linked window that didn’t know a collaborator’s
 * latest edit yet: it never changes what the collaborator set. The values
 * the relayed entries carry are that window’s, not the documents’.
 */
const {
    FROM_LINKED,
    FROM_MAIN,
    clone,
    closeWindows,
    commitDrawing,
    deliver,
    edit,
    openWindow,
    path,
    receive,
    stored,
    use
} = require('./helpers/structural-edits');

const BLOCKED = 'blocked:collaborator-edit';

beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    closeWindows();
    jest.restoreAllMocks();
});

function openThree(linkedClient = 900, otherClient = 100) {
    const main = openWindow('main');
    const state = main.engine.encodeDocumentSet();
    return {
        main,
        linked: openWindow('linked', state, linkedClient),
        other: openWindow('other', state, otherClient)
    };
}

const nodes = (win) => stored(win).shapes.flatMap((shape) => shape.nodes ?? []);
const node = (win, id) => nodes(win).find((entry) => entry.id === id);
const document = (win) => clone(win.engine.captureYDocFontJson());

function replay(win, action = 'undo') {
    use(win);
    return win.engine[action]('A', 'M1');
}

function expectRefused(win, action = 'undo') {
    const before = document(win);
    expect(replay(win, action)).toBeNull();
    expect(win.problems).toEqual([BLOCKED]);
    expect(document(win)).toEqual(before);
}

const contourQ = (json) => json.shapes.find(({ id }) => id === 'q');
const STRUCTURAL = {
    'inserts a node': (win) =>
        edit(win, (d) => path(d, 'q').insertNode(2, 460, 25, 'Line')),
    'inserts a node on the canvas': (win) =>
        commitDrawing(win, (json) =>
            contourQ(json).nodes.splice(2, 0, {
                id: 'new',
                x: 460,
                y: 25,
                nodetype: 'Line',
                smooth: false
            })
        ),
    'reverses the contour': (win) =>
        edit(win, (d) => path(d, 'q')._reverseDirection()),
    'sets the start node': (win) =>
        edit(win, (d) => path(d, 'q')._setStartNode(2)),
    'deletes a node': (win) => edit(win, (d) => path(d, 'q').removeNode(3)),
    'deletes the node itself': (win) =>
        edit(win, (d) => path(d, 'q').removeNode(1)),
    'deletes the contour': (win) => edit(win, (d) => d.removeShape(1)),
    'deletes it on the canvas': (win) =>
        commitDrawing(win, (json) => {
            json.shapes = json.shapes.filter(({ id }) => id !== 'q');
        }),
    'reorders the contours': (win) =>
        edit(win, (d) => d.moveShapes([0], 'forward')),
    'makes several edits at once': (win) =>
        edit(win, (d) => {
            const added = d.addPath(true);
            added.appendNode(1, 2);
            added.appendNode(3, 4);
            path(d, 'q').insertNode(2, 460, 25, 'Line');
            path(d, 'q').removeNode(0);
        })
};

describe.each(Object.keys(STRUCTURAL))('the linked window %s', (name) => {
    test.each([
        ['before it knows', false],
        ['knowing', true]
    ])('%s that a collaborator moved a node', (_when, isKnown) => {
        const { main, linked, other } = openThree();
        edit(other, (d) => {
            path(d, 'q').nodes[1].x = 900;
        });
        const move = deliver(other, main);
        if (isKnown) receive(linked, move);
        const before = stored(main);
        STRUCTURAL[name](linked);
        deliver(linked, main, FROM_LINKED);
        if (!isKnown) receive(linked, move);
        const after = stored(main);
        expect(after).toEqual(stored(linked));
        expect(after.shapes).not.toEqual(before.shapes);

        expect(replay(main)).not.toBeNull();
        expect(stored(main)).toEqual(before);
        expect(node(main, 'q1').x).toBe(900);
        expect(replay(main, 'redo')).not.toBeNull();
        expect(stored(main)).toEqual(after);
        deliver(main, linked, FROM_MAIN);
        expect(stored(linked)).toEqual(after);
        expect(main.problems).toEqual([]);
    });
});

const VALUES = {
    anchor: {
        set: (d, value) => {
            d.anchors[0].x = value;
        },
        get: (win) => stored(win).anchors[0].x
    },
    node: {
        set: (d, value) => {
            path(d, 'q').nodes[1].x = value;
        },
        get: (win) => node(win, 'q1').x
    },
    width: {
        set: (d, value) => {
            d.width = value;
        },
        get: (win) => stored(win).width
    }
};

describe.each(Object.keys(VALUES))('both change one %s', (name) => {
    const { set, get } = VALUES[name];

    test('the collaborator’s value stands: undo is refused', () => {
        const { main, linked, other } = openThree(100, 900);
        edit(other, (d) => set(d, 901));
        deliver(other, main);
        edit(linked, (d) => set(d, 333));
        deliver(linked, main, FROM_LINKED);
        expect(get(main)).toBe(901);
        expectRefused(main);
    });

    test('the linked window’s stands: undo brings the other back', () => {
        const { main, linked, other } = openThree(900, 100);
        edit(other, (d) => set(d, 901));
        deliver(other, main);
        edit(linked, (d) => set(d, 333));
        deliver(linked, main, FROM_LINKED);
        expect(get(main)).toBe(333);
        expect(replay(main)).not.toBeNull();
        expect(get(main)).toBe(901);
        expect(replay(main, 'redo')).not.toBeNull();
        expect(get(main)).toBe(333);
    });

    test('redo after the linked window’s undo, which lost, is refused', () => {
        const { main, linked, other } = openThree(100, 900);
        edit(linked, (d) => set(d, 333));
        deliver(linked, main, FROM_LINKED);
        edit(other, (d) => set(d, 901));
        deliver(other, main);
        expect(replay(linked)).not.toBeNull();
        deliver(linked, main, FROM_LINKED);
        expect(get(main)).toBe(901);
        expectRefused(main, 'redo');
    });
});

test('only the own move of two is undone', () => {
    const { main, linked, other } = openThree(100, 900);
    edit(other, (d) => {
        path(d, 'q').nodes[1].x = 900;
    });
    deliver(other, main);
    edit(linked, (d) => {
        path(d, 'q').nodes[1].x = 1;
        path(d, 'q').nodes[2].x = 2;
    });
    deliver(linked, main, FROM_LINKED);
    expect([node(main, 'q1').x, node(main, 'q2').x]).toEqual([900, 2]);
    expect(replay(main)).not.toBeNull();
    expect([node(main, 'q1').x, node(main, 'q2').x]).toEqual([900, 450]);
});

const LISTS = {
    masters: (id) => ({
        id,
        name: { dflt: id },
        location: {},
        guides: [],
        metrics: {},
        kerning: {}
    }),
    instances: (id) => ({ id, name: { dflt: id }, location: {} })
};
const listed = (win, key) =>
    win.engine.captureYDocFontJson()[key].map(({ id }) => id);
/** What Font Info does: writes the whole list. */
function addToList(win, key, item) {
    use(win);
    const list = clone(win.engine.getDocView()[key]);
    win.engine.beginTransaction('add', null, {
        compileChangeSource: 'font-info',
        compileEditType: null
    });
    win.engine.recordChange([], key, list, [...list, item], list);
    win.engine.endTransaction();
}

describe.each(Object.keys(LISTS))('the font’s %s', (key) => {
    test.each([false, true])(
        'undo of an addition leaves a collaborator’s there (known: %s)',
        (isKnown) => {
            const { main, linked, other } = openThree();
            const before = listed(main, key);
            use(other);
            other.engine.recordAdd([key, 0], LISTS[key]('THEIRS'));
            const theirs = deliver(other, main);
            if (isKnown) receive(linked, theirs);
            addToList(linked, key, LISTS[key]('MINE'));
            deliver(linked, main, FROM_LINKED);
            if (!isKnown) receive(linked, theirs);
            const all = listed(main, key);
            expect([...all].sort()).toEqual(
                ['THEIRS', ...before, 'MINE'].sort()
            );
            for (const [action, ids] of [
                ['undo', all.filter((id) => id !== 'MINE')],
                ['redo', all]
            ]) {
                use(main);
                expect(main.engine[action]()).not.toBeNull();
                expect(listed(main, key)).toEqual(ids);
                deliver(main, linked, FROM_MAIN);
                expect(listed(linked, key)).toEqual(ids);
            }
            expect(main.problems).toEqual([]);
        }
    );

    test('a list that isn’t as the edit left it is not replaced', () => {
        const { main } = openThree();
        addToList(main, key, LISTS[key]('MINE'));
        const [entry] = main.engine.getChangeLog();
        const { HistoryItems } = require('../js/history-items');
        const items = new HistoryItems(() => null, main.engine.fontMap);
        const isAsLeft = (list) => items.isAsLeft('', [key], list, []);
        const left = entry.newValue ?? entry.replayNewValue;
        expect(isAsLeft(left)).toBe(true);
        expect(isAsLeft(left.slice(0, -1))).toBe(false);
        expect(isAsLeft([...left].reverse())).toBe(left.length < 2);
    });
});

test('a relayed entry that names a place without an id is refused', () => {
    const { main, linked } = openThree();
    edit(linked, (d) => d.removeAnchor(0));
    const packets = linked.out.splice(0);
    for (const { shared } of packets)
        for (const change of shared.changes) delete change.itemIds;
    receive(main, packets, FROM_LINKED);
    expect(stored(main).anchors).toEqual([]);
    expectRefused(main);
});

test.each([1, 2, 3])(
    'a write that fails after it wrote is taken out again (write %i)',
    (failing) => {
        const main = openWindow('main');
        edit(main, (d) => {
            path(d, 'q').nodes[1].x = 470;
            d.width = 640;
            d.anchors[0].x = 5;
        });
        const other = openWindow('other', main.engine.encodeDocumentSet());
        main.out.length = 0;
        const before = document(main);
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const write = main.engine._setRoutedYPath;
        let writes = 0;
        const spy = jest
            .spyOn(main.engine, '_setRoutedYPath')
            .mockImplementation(function (...args) {
                writes += 1;
                write.apply(this, args);
                if (writes === failing) throw new Error('disk on fire');
            });
        expect(() => replay(main)).toThrow('disk on fire');
        spy.mockRestore();
        expect(document(main)).toEqual(before);
        expect(main.engine.isDocumentIdBroken('glyph:id-A')).toBe(false);
        deliver(main, other);
        expect(document(other)).toEqual(before);
        expect(replay(main)).not.toBeNull();
        expect(stored(main).width).toBe(500);
    }
);

test('a document whose failed write can’t be taken out sends nothing', () => {
    const main = openWindow('main');
    edit(main, (d) => {
        path(d, 'q').nodes[1].x = 470;
        d.width = 640;
    });
    main.out.length = 0;
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const write = main.engine._setRoutedYPath;
    let writes = 0;
    jest.spyOn(main.engine, '_setRoutedYPath').mockImplementation(function (
        ...args
    ) {
        writes += 1;
        if (writes > 1) throw new Error('disk on fire');
        write.apply(this, args);
    });
    expect(() => replay(main)).toThrow('disk on fire');
    expect(main.engine.isDocumentIdBroken('glyph:id-A')).toBe(true);
    expect(main.out).toEqual([]);
});

test('the lists are not copied for every write', () => {
    const { HistoryItems } = require('../js/history-items');
    const main = openWindow('main');
    const count = 3000;
    commitDrawing(main, (json) => {
        contourQ(json).nodes = Array.from({ length: count }, (_entry, x) => ({
            id: `n${x}`,
            x,
            y: x,
            nodetype: 'Line',
            smooth: false
        }));
    });
    const items = new HistoryItems(
        (id) => main.engine._docForId(id),
        main.engine.fontMap
    );
    const at = (index) => [
        ...['glyphs', 'A', 'layers', 'M1', 'shapes', 1, 'nodes', index],
        'smooth'
    ];
    let copied = 0;
    const iterate = Array.prototype[Symbol.iterator];
    const slice = Array.prototype.slice;
    const noted = (original) =>
        function (...args) {
            copied += this.length;
            return original.apply(this, args);
        };
    // eslint-disable-next-line no-extend-native
    Array.prototype[Symbol.iterator] = noted(iterate);
    // eslint-disable-next-line no-extend-native
    Array.prototype.slice = noted(slice);
    try {
        for (let index = 0; index < count; index += 1) {
            const found = items.find(
                'glyph:id-A',
                at(index),
                ['q', `n${index}`],
                'set',
                true,
                () => false
            );
            items.wrote('glyph:id-A', found, 'set', true);
        }
    } finally {
        // eslint-disable-next-line no-extend-native
        Array.prototype[Symbol.iterator] = iterate;
        // eslint-disable-next-line no-extend-native
        Array.prototype.slice = slice;
    }
    // Before, each write copied the list: 3,000 times 3,000 nodes.
    expect(copied).toBeLessThan(count * 200);
});

/** Edits of the font’s other data: each of its own value, or of one. */
const FONT_EDITS = {
    'a class': (id, code) => [['features', 'classes'], id, { code }],
    'a prefix': (id, code) => [['features', 'prefixes'], id, { code }],
    'the whole features': (id, code) => [
        [],
        'features',
        { classes: { [id]: { code } }, prefixes: {}, features: [] }
    ],
    'feature code': (id, code) => [
        ['features'],
        'features',
        [['liga', { code: `${id} ${code}` }]]
    ],
    'the codepoints': (id, code) => [
        ['glyphs', 'A'],
        'codepoints',
        [65, id.length, code.length]
    ],
    'the export flag': (_id, code) => [
        ['glyphs', 'A'],
        'exported',
        code.length % 2 === 0
    ],
    'a station’s name': (id) => [['masters', 1, 'name'], 'dflt', id]
};

test.each(Object.keys(FONT_EDITS))(
    'a window that knows of a collaborator’s change undoes its own of %s',
    (name) => {
        const { main, linked, other } = openThree();
        const change = (win, id, code) => {
            const [at, key, value] = FONT_EDITS[name](id, code);
            use(win);
            let holder = win.engine.getDocView();
            for (const segment of at)
                holder = Array.isArray(holder)
                    ? (holder.find((entry) => entry.name === segment) ??
                      holder[segment])
                    : holder[segment];
            const old = holder[key] === undefined ? undefined : holder[key];
            win.engine.beginTransaction(name, null, {
                compileChangeSource: 'font-info',
                compileEditType: null
            });
            win.engine.recordChange(
                at,
                key,
                old === undefined ? undefined : clone(old),
                value
            );
            win.engine.endTransaction();
        };
        change(other, 'theirs', 'abc');
        receive(linked, deliver(other, main));
        const before = document(main);
        change(linked, 'my', 'xy');
        deliver(linked, main, FROM_LINKED);
        const after = document(main);
        expect(after).not.toEqual(before);
        for (const [action, state] of [
            ['undo', before],
            ['redo', after]
        ]) {
            use(main);
            const isGlyphs = name.startsWith('the codepoints');
            const args = isGlyphs || name === 'the export flag' ? ['A'] : [];
            expect(main.engine[action](...args)).not.toBeNull();
            expect(document(main)).toEqual(state);
        }
        expect(main.problems).toEqual([]);
    }
);
