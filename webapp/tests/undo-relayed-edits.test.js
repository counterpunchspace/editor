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
    commitDrawings,
    correct,
    deliver,
    drawingOf,
    edit,
    openWindow,
    path,
    receive,
    stored,
    use
} = require('./helpers/structural-edits');

const { namespaceHistoryItems } = require('../js/collaboration-message');
const { WindowSync } = require('../js/window-sync');
const { Font } = require('../js/babelfont-model');
const { getUndoReachabilityForContext } = require('../js/change-log');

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

function expectRefused(win, action = 'undo', problem = BLOCKED) {
    const before = document(win);
    expect(replay(win, action)).toBeNull();
    expect(win.problems).toEqual([problem]);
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

    test('undo after the linked window’s redo, which won, is refused', () => {
        const { main, linked, other } = openThree(900, 100);
        edit(linked, (d) => set(d, 10));
        receive(other, deliver(linked, main, FROM_LINKED));
        expect(replay(linked)).not.toBeNull();
        receive(other, deliver(linked, main, FROM_LINKED));
        // Main has the collaborator’s value; the linked window not yet.
        edit(other, (d) => set(d, 50));
        deliver(other, main);
        expect(get(main)).toBe(50);
        expect(replay(linked, 'redo')).not.toBeNull();
        deliver(linked, main, FROM_LINKED);
        expect(get(main)).toBe(10);
        expectRefused(main);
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

describe('a value of a stroke’s pen point', () => {
    const PEN = 'com.counterpunch.pen';
    const setPenPoint = (win, place, key, value) =>
        commitDrawing(win, (json) => {
            contourQ(json).format_specific[PEN].penPoints[place][key] = value;
        });
    const penPoint = (win, place) =>
        contourQ(stored(win)).format_specific[PEN].penPoints[place];

    /** Both know the stroke; the collaborator then moves a node near it. */
    function openStroke() {
        const windows = openThree();
        const { main, linked, other } = windows;
        commitDrawing(main, (json) => {
            contourQ(json).format_specific = {
                [PEN]: {
                    defaultWidth: 40,
                    penPoints: [
                        { id: 'pen-0', x: 400, y: 0, tensionOut: 1.6 },
                        { id: 'pen-1', x: 450, y: 50, tensionIn: 1.6 }
                    ]
                }
            };
        });
        const stroke = main.out.splice(0);
        receive(linked, stroke, FROM_MAIN);
        receive(other, stroke);
        edit(other, (d) => {
            path(d, 'p').nodes[1].x = 900;
        });
        const move = deliver(other, main);
        receive(linked, move);
        return windows;
    }

    test.each(['main', 'linked'])('%s undoes and redoes its own', (name) => {
        const windows = openStroke();
        const { main } = windows;
        setPenPoint(windows[name], 1, 'tensionIn', 2.2);
        if (name === 'linked') deliver(windows.linked, main, FROM_LINKED);
        expect(penPoint(main, 1).tensionIn).toBe(2.2);
        expect(replay(main)).not.toBeNull();
        expect(penPoint(main, 1).tensionIn).toBe(1.6);
        expect(replay(main, 'redo')).not.toBeNull();
        expect(penPoint(main, 1).tensionIn).toBe(2.2);
        expect(main.problems).toEqual([]);
        expect(nodes(main).find(({ id }) => id === 'p1').x).toBe(900);
    });

    test('the collaborator’s value stands', () => {
        const { main, other } = openStroke();
        setPenPoint(main, 1, 'tensionIn', 2.2);
        deliver(main, other);
        setPenPoint(other, 1, 'tensionIn', 0.8);
        deliver(other, main);
        expectRefused(main);
        expect(penPoint(main, 1).tensionIn).toBe(0.8);
    });
});

/** A pen stroke’s points have ids; those of a node go by where they are. */
const PEN_KEY = 'com.counterpunch.pen';
const USER_DATA_KEY = 'com.schriftgestalt.Glyphs.userData';
const PEN_POINTS = {
    'a pen stroke': {
        hold: (contour, penPoints) => {
            contour.format_specific = {
                [PEN_KEY]: { defaultWidth: 40, penPoints }
            };
        },
        read: (contour) => contour.format_specific[PEN_KEY].penPoints,
        point: (id, t, width) => ({ id, t, width })
    },
    'a node': {
        hold: (contour, penPoints) => {
            contour.nodes[1].format_specific = {
                [USER_DATA_KEY]: { penPoints }
            };
        },
        read: (contour) =>
            contour.nodes[1].format_specific[USER_DATA_KEY].penPoints,
        point: (_id, t, width) => ({ t, width })
    }
};

describe.each(Object.keys(PEN_POINTS))('the pen points of %s', (kind) => {
    const { hold, read, point } = PEN_POINTS[kind];
    const penPoints = (win) => read(contourQ(stored(win)));
    const change = (win, what) =>
        commitDrawing(win, (json) => what(read(contourQ(json))));
    const widths = (win) => penPoints(win).map(({ width }) => width);

    function openPen(linkedClient, otherClient) {
        const windows = openThree(linkedClient, otherClient);
        const { main, linked, other } = windows;
        commitDrawing(main, (json) =>
            hold(contourQ(json), [
                point('a', 0.2, 10),
                point('b', 0.6, 20),
                point('c', 1, 30)
            ])
        );
        const packets = main.out.splice(0);
        receive(linked, packets, FROM_MAIN);
        receive(other, packets);
        return windows;
    }
    const insertFirst = (win) =>
        change(win, (list) => list.unshift(point('new', 0.1, 70)));
    const setWidth = (win) =>
        change(win, (list) => {
            list[1].width = 25;
        });

    describe.each([
        [900, 100],
        [100, 900]
    ])('client ids %i and %i', (linkedClient, otherClient) => {
        test('undo and redo find theirs after a collaborator’s insertion', () => {
            const { linked, other } = openPen(linkedClient, otherClient);
            setWidth(linked);
            deliver(linked, other);
            insertFirst(other);
            deliver(other, linked);
            expect(replay(linked)).not.toBeNull();
            expect(widths(linked)).toEqual([70, 10, 20, 30]);
            expect(replay(linked, 'redo')).not.toBeNull();
            expect(widths(linked)).toEqual([70, 10, 25, 30]);
            deliver(linked, other);
            expect(penPoints(other)).toEqual(penPoints(linked));
        });

        test('and after a simultaneous one, in either window', () => {
            const { main, linked, other } = openPen(linkedClient, otherClient);
            insertFirst(other);
            const theirs = deliver(other, main);
            setWidth(linked);
            deliver(linked, main, FROM_LINKED);
            // The linked window undoes before it hears of the insertion.
            expect(replay(linked)).not.toBeNull();
            deliver(linked, main, FROM_LINKED);
            receive(linked, theirs);
            for (const win of [main, linked])
                expect(widths(win)).toEqual([70, 10, 20, 30]);
            expect(replay(main, 'redo')).not.toBeNull();
            expect(widths(main)).toEqual([70, 10, 25, 30]);
            deliver(main, linked, FROM_MAIN);
            expect(replay(linked)).not.toBeNull();
            expect(widths(linked)).toEqual([70, 10, 20, 30]);
        });
    });

    test('a point moved along the segment moves back', () => {
        const { linked, other } = openPen();
        change(linked, (list) => {
            list[1].t = 0.7;
            list[1].width = 25;
        });
        deliver(linked, other);
        insertFirst(other);
        deliver(other, linked);
        expect(replay(linked)).not.toBeNull();
        expect(penPoints(linked)[2]).toEqual(point('b', 0.6, 20));
        expect(replay(linked, 'redo')).not.toBeNull();
        expect(penPoints(linked)[2]).toEqual(point('b', 0.7, 25));
        expect(widths(linked)).toEqual([70, 10, 25, 30]);
    });

    test.each([
        ['removed it', (list) => list.splice(1, 1)],
        [
            'removed it and put another there',
            (list) => list.splice(1, 1, point('other', 0.6, 99))
        ],
        [
            'changed the same value',
            (list) => {
                list[1].width = 26;
            }
        ]
    ])('undo is refused when a collaborator %s', (_what, theirs) => {
        const { linked, other } = openPen();
        setWidth(linked);
        deliver(linked, other);
        change(other, theirs);
        deliver(other, linked);
        expectRefused(linked);
    });

    test('undo of an insertion leaves a collaborator’s alone', () => {
        const { linked, other } = openPen();
        insertFirst(linked);
        deliver(linked, other);
        change(other, (list) => list.push(point('theirs', 0.9, 90)));
        deliver(other, linked);
        expectRefused(linked);
    });

    test('undo of an insertion keeps what it didn’t know of another', () => {
        const { main, linked, other } = openPen();
        change(other, (list) => {
            list[1].angle = 60;
        });
        const theirs = deliver(other, main);
        insertFirst(linked);
        deliver(linked, main, FROM_LINKED);
        receive(linked, theirs);
        expect(penPoints(main)[2].angle).toBe(60);
        expect(replay(main)).not.toBeNull();
        expect(penPoints(main)[1]).toEqual({
            ...point('b', 0.6, 20),
            angle: 60
        });
        expect(replay(main, 'redo')).not.toBeNull();
        expect(widths(main)).toEqual([70, 10, 20, 30]);
        expect(penPoints(main)[2].angle).toBe(60);
    });

    test('points that share a place for a while can be undone', () => {
        const { main } = openPen();
        const steps = [
            setWidth,
            (win) => change(win, (list) => void (list[1].t = 1)),
            (win) => change(win, (list) => void (list[1].width = 26)),
            (win) => change(win, (list) => void (list[1].t = 0.7))
        ];
        const states = steps.map((step) => {
            const before = penPoints(main);
            step(main);
            return before;
        });
        const last = penPoints(main);
        for (const before of states.toReversed()) {
            expect(replay(main)).not.toBeNull();
            expect(penPoints(main)).toEqual(before);
        }
        for (const after of [...states.slice(1), last]) {
            expect(replay(main, 'redo')).not.toBeNull();
            expect(penPoints(main)).toEqual(after);
        }
        expect(main.problems).toEqual([]);
    });

    test('each of several new pen points is stored as it is', () => {
        const { main } = openPen();
        const others = [point('x', 0.6, 1), point('y', 0.2, 2)];
        change(main, (list) => list.splice(0, 2, ...others));
        expect(penPoints(main).slice(0, 2)).toEqual(others);
        expect(replay(main)).not.toBeNull();
        expect(widths(main)).toEqual([10, 20, 30]);
    });
});

/**
 * Every value a drawing can hold is changed in turn, near a collaborator’s
 * edit: undo has to find each one where its history entry says it is.
 */
test('each value of a drawing can be undone near a collaborator’s edit', () => {
    const extra = (id) => ({
        'com.example.data': {
            flag: true,
            pair: [1, 2],
            records: [
                { id: `${id}-r0`, size: 1, deep: [{ id: `${id}-d`, at: 3 }] },
                { id: `${id}-r1`, size: 2, nodes: [{ id: 'n', x: 4 }] }
            ],
            plain: [{ size: 5 }]
        }
    });
    const { main, other } = openThree();
    commitDrawing(main, (json) => {
        json.format_specific = extra('drawing');
        json.anchors[0].format_specific = extra('anchor');
        json.guides = [
            {
                id: 'guide',
                name: 'g',
                pos: { x: 1, y: 2, angle: 3 },
                format_specific: extra('guide')
            }
        ];
        for (const shape of json.shapes)
            shape.format_specific = extra(shape.id);
        contourQ(json).nodes[1].format_specific = extra('node');
    });
    deliver(main, other);
    edit(other, (d) => {
        path(d, 'p').nodes[1].x = 900;
        d.anchors[0].x = 77;
    });
    deliver(other, main);

    const leaves = [];
    const collect = (value, at) => {
        if (value && typeof value === 'object')
            for (const [key, entry] of Object.entries(value))
                collect(entry, [...at, key]);
        else if (typeof value === 'number' || typeof value === 'boolean')
            leaves.push(at);
    };
    const start = stored(main);
    collect(start, []);
    expect(leaves.length).toBeGreaterThan(80);

    const refused = [];
    for (const leaf of leaves) {
        commitDrawing(main, (json) => {
            const holder = leaf.slice(0, -1).reduce((v, key) => v[key], json);
            const key = leaf.at(-1);
            holder[key] =
                typeof holder[key] === 'number'
                    ? holder[key] + 1
                    : !holder[key];
        });
        const isChanged =
            JSON.stringify(stored(main)) !== JSON.stringify(start);
        if (!isChanged) refused.push(`${leaf.join('.')} not written`);
        else if (!replay(main)) refused.push(leaf.join('.'));
        // The next one starts from the same drawing either way.
        else expect(stored(main)).toEqual(start);
    }
    expect(refused).toEqual([]);
});

test('a whole drawing’s redo doesn’t bring back a width that lost', () => {
    const { main, linked, other } = openThree(100, 900);
    const before = stored(linked);
    const after = clone(before);
    after.width = 333;
    after.anchors[0].x = 11;
    use(linked);
    linked.engine.recordChange(['glyphs', 'A', 'layers'], 'M1', before, after);
    receive(other, deliver(linked, main, FROM_LINKED));
    const [entry] = main.engine.getChangeLog();
    expect(entry.path).toMatch(/^glyphs.A:layers.M1:?$/);
    edit(other, (d) => {
        d.width = 901;
    });
    deliver(other, main);
    expect(replay(linked)).not.toBeNull();
    deliver(linked, main, FROM_LINKED);
    expect(stored(main).width).toBe(901);
    expect(stored(main).anchors[0].x).toBe(100);
    expectRefused(main, 'redo');
});

/** The structure is one value: theirs has the own point as it was. */
test.each([
    [
        'another point of the contour',
        (win) =>
            commitDrawing(win, (json) => {
                contourQ(json).nodes[1].smooth = true;
            })
    ],
    [
        'another contour',
        (win) => edit(win, (d) => path(d, 'p').insertNode(1, 150, 9, 'Line'))
    ]
])('a smooth point that lost to %s isn’t redone', (_what, change) => {
    const { main, linked, other } = openThree(100, 900);
    edit(linked, (d) => {
        path(d, 'p').nodes[0].x = 7;
    });
    receive(other, deliver(linked, main, FROM_LINKED));
    commitDrawing(linked, (json) => {
        contourQ(json).nodes[3].smooth = true;
    });
    deliver(linked, main, FROM_LINKED);
    expect(node(main, 'q3').smooth).toBe(true);
    change(other);
    deliver(other, main);
    expect(node(main, 'q3').smooth).toBe(false);
    expectRefused(main);
    expectRefused(main, 'redo');
});

test('a point is known by its id when a collaborator brings a contour back', () => {
    const { linked, other } = openThree(100, 900);
    commitDrawing(linked, (json) => {
        json.shapes = json.shapes.filter(({ id }) => id !== 'p');
    });
    // Its contour is the first here, and the second again after theirs.
    commitDrawing(linked, (json) => {
        contourQ(json).nodes[0].smooth = true;
    });
    commitDrawing(other, (json) => {
        json.shapes[0].nodes[4].smooth = true;
    });
    deliver(other, linked);
    expect(node(linked, 'p4').smooth).toBe(true);
    expect(node(linked, 'q0').smooth).toBe(false);
    expectRefused(linked);
});

test('a position is one value: their y also takes back a simultaneous x', () => {
    const { linked, other } = openThree(100, 900);
    commitDrawing(linked, (json) => {
        contourQ(json).nodes[1].x = 470;
    });
    commitDrawing(other, (json) => {
        contourQ(json).nodes[1].y = 33;
    });
    deliver(other, linked);
    expect(node(linked, 'q1')).toMatchObject({ x: 450, y: 33 });
    expectRefused(linked);
});

test('a collaborator who doesn’t know of a rename is still in the way', () => {
    const { linked, other } = openThree(100, 900);
    use(linked);
    linked.model.renameGlyphs(new Map([['A', 'AA']]));
    const renamed = stored(linked, 'M1', 'AA');
    renamed.shapes[1].nodes[1].x = 470;
    commitDrawings(linked, { AA: renamed }, 'M1', 'edit');
    edit(other, (d) => {
        path(d, 'q').nodes[1].x = 999;
    });
    deliver(other, linked);
    const x = () =>
        stored(linked, 'M1', 'AA')
            .shapes.flatMap(({ nodes = [] }) => nodes)
            .find(({ id }) => id === 'q1').x;
    expect(x()).toBe(999);
    use(linked);
    expect(linked.engine.undo('AA', 'M1')).toBeNull();
    expect(x()).toBe(999);
});

test.each([
    [
        'scales a component I moved',
        (d) => {
            d.shapes[2].transform = {
                ...d.shapes[2].transform,
                translation: [70, 5]
            };
        },
        (d) => {
            d.shapes[2].transform = { ...d.shapes[2].transform, scale: [2, 2] };
        },
        (win) => stored(win).shapes[2].transform,
        { translation: [5, 5], scale: [2, 2] }
    ],
    [
        'adds data to a contour I added data to',
        (d) => {
            d.shapes[1].format_specific = { old: 1, a: 1 };
        },
        (d) => {
            d.shapes[1].format_specific = {
                ...d.shapes[1].format_specific,
                b: 2
            };
        },
        (win) => stored(win).shapes[1].format_specific,
        { old: 1, b: 2 }
    ]
])('undo goes on when a collaborator %s', (_what, mine, theirs, read, left) => {
    const { main, other } = openThree(100, 900);
    commitDrawing(main, (d) => {
        d.shapes[1].format_specific = { old: 1 };
    });
    commitDrawing(main, mine);
    deliver(main, other);
    commitDrawing(other, theirs);
    deliver(other, main);
    expect(replay(main)).not.toBeNull();
    expect(read(main)).toMatchObject(left);
});

test('a move in a contour that was reordered here is not in the way', () => {
    const { linked, other } = openThree(100, 900);
    edit(linked, (d) => d.moveShapes([0], 'forward'));
    commitDrawing(linked, (json) => {
        contourQ(json).nodes[1].x = 470;
    });
    commitDrawing(other, (json) => {
        json.shapes[0].nodes[4].x = 12;
    });
    deliver(other, linked);
    expect(node(linked, 'p4').x).toBe(12);
    expect(replay(linked)).not.toBeNull();
    expect(node(linked, 'q1').x).toBe(450);
    expect(node(linked, 'p4').x).toBe(12);
});

test('a contour that was deleted here while they moved its point stays so', () => {
    const { linked, other } = openThree(100, 900);
    commitDrawing(linked, (json) => {
        json.shapes = json.shapes.filter(({ id }) => id !== 'p');
    });
    commitDrawing(other, (json) => {
        json.shapes[0].nodes[4].x = 12;
    });
    deliver(other, linked);
    expectRefused(linked);
});

test('whether a big edit can be undone is known quickly', () => {
    const { main } = openThree(100, 900);
    const nodes = Array.from({ length: 1000 }, (_, place) => ({
        id: `n${place}`,
        x: place,
        y: 0,
        nodetype: 'Line',
        smooth: false
    }));
    commitDrawing(main, (json) => {
        contourQ(json).nodes = nodes;
    });
    commitDrawing(main, (json) => {
        for (const point of contourQ(json).nodes) point.y += 5;
        for (const point of contourQ(json).nodes) point.x += 5;
    });
    const start = performance.now();
    expect(main.engine.canUndo('A', 'M1')).toBe(true);
    // Every entry once looked through all others: 4 s for 600 points.
    expect(performance.now() - start).toBeLessThan(3000);
});

test('a collaborator’s other contour is not in the way', () => {
    const { main, other } = openThree(100, 900);
    commitDrawing(main, (json) => {
        contourQ(json).nodes[3].smooth = true;
    });
    deliver(main, other);
    edit(other, (d) => path(d, 'p').insertNode(1, 150, 9, 'Line'));
    deliver(other, main);
    expect(replay(main)).not.toBeNull();
    expect(node(main, 'q3').smooth).toBe(false);
    expect(node(main, 'p1')).toBeDefined();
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

/** One step that isn’t about a single drawing. */
function step(win, change) {
    use(win);
    win.engine.beginTransaction('step', null, {
        compileChangeSource: 'keyboard-outline',
        compileEditType: null
    });
    change(win);
    win.engine.endTransaction();
}
const setKerning = (win, pair, value) =>
    win.engine.recordChange(
        ['masters', 0, 'kerning'],
        pair,
        win.engine.captureYDocFontJson().masters[0].kerning[pair],
        value
    );

describe.each([
    ['A', 'b'],
    ['b', 'A']
])('one step over %s and %s', (theirs, own) => {
    const widths = (win) =>
        [theirs, own].map((name) => stored(win, 'M1', name).width);
    test.each([
        ['collaborator’s', 100, 900, [901, 444], [901, 500]],
        ['linked window’s', 900, 100, [333, 444], [901, 500]]
    ])(
        'undo never writes over the collaborator’s width (the %s stands)',
        (_whose, linkedClient, otherClient, met, left) => {
            const { main, linked, other } = openThree();
            for (const [win, client] of [
                [linked, linkedClient],
                [other, otherClient]
            ])
                for (const name of ['A', 'b'])
                    win.engine._docForId(`glyph:id-${name}`).clientID = client;
            step(other, (win) => {
                drawingOf(win, 'M1', theirs).width = 901;
            });
            deliver(other, main);
            step(linked, (win) => {
                drawingOf(win, 'M1', theirs).width = 333;
                drawingOf(win, 'M1', own).width = 444;
            });
            deliver(linked, main, FROM_LINKED);
            expect(widths(main)).toEqual(met);
            use(main);
            expect(main.engine.undo()).not.toBeNull();
            expect(widths(main)).toEqual(left);
            use(main);
            expect(main.engine.redo()).not.toBeNull();
            expect(widths(main)).toEqual(met);
        }
    );

    test('redo after the linked window’s undo met the collaborator’s', () => {
        const { main, linked, other } = openThree();
        for (const [win, client] of [
            [linked, 100],
            [other, 900]
        ])
            for (const name of ['A', 'b'])
                win.engine._docForId(`glyph:id-${name}`).clientID = client;
        step(linked, (win) => {
            drawingOf(win, 'M1', theirs).width = 333;
            drawingOf(win, 'M1', own).width = 444;
        });
        receive(other, deliver(linked, main, FROM_LINKED));
        step(other, (win) => {
            drawingOf(win, 'M1', theirs).width = 901;
        });
        deliver(other, main);
        use(linked);
        expect(linked.engine.undo()).not.toBeNull();
        // One packet for each glyph: the second doesn’t hide the first.
        expect(deliver(linked, main, FROM_LINKED)).toHaveLength(2);
        expect(widths(main)).toEqual([901, 500]);
        const late = openWindow('late', main.engine.encodeDocumentSet());
        late.engine.importChangeLog(clone(main.engine.getChangeLog()));
        for (const win of [main, late]) {
            use(win);
            expect(win.engine.redo()).toBeNull();
            expect(widths(win)).toEqual([901, 500]);
        }
    });
});

const REDONE = {
    'adds a contour to every drawing': (win) =>
        step(win, () => {
            for (const stationId of ['M1', 'M2']) {
                const added = drawingOf(win, stationId).addPath(true);
                added.appendNode(210, 570);
                added.appendNode(242, 570);
                added.appendNode(242, 622);
            }
        }),
    'makes a point smooth': (win) =>
        edit(win, (d) => {
            path(d, 'q').nodes[2].smooth = true;
        }),
    'moves the component': (win) =>
        edit(win, (d) => {
            d.shapes[2].asComponent().transform = {
                ...clone(d.shapes[2].asComponent().transform),
                translation: [9, 9]
            };
        }),
    'deletes the anchor': (win) => edit(win, (d) => d.removeAnchor(0)),
    'sets kerning': (win) => step(win, () => setKerning(win, 'A:b', -50)),
    ...STRUCTURAL
};

describe.each(Object.keys(REDONE))('after the linked window %s', (name) => {
    test.each([
        ['linked', 'main'],
        ['linked', 'linked'],
        ['main', 'linked']
    ])('%s undoes it and %s redoes it', (undoes, redoes) => {
        const { main, linked, other } = openThree();
        // Near the edit, but it is not in the way.
        step(other, (win) => {
            path(drawingOf(win), 'q').nodes[1].x = 901;
            drawingOf(win).anchors[0].y = 701;
            setKerning(win, 'b:b', -9);
        });
        receive(linked, deliver(other, main));
        const wins = { main, linked };
        const share = () => {
            deliver(linked, main, FROM_LINKED);
            deliver(main, linked, FROM_MAIN);
        };
        const before = document(main);
        REDONE[name](linked);
        share();
        const after = document(main);
        expect(after).not.toEqual(before);
        for (const [win, action, state] of [
            [wins[undoes], 'undo', before],
            [wins[redoes], 'redo', after]
        ]) {
            use(win);
            expect(win.engine[action]()).not.toBeNull();
            share();
            expect(document(main)).toEqual(state);
            expect(document(linked)).toEqual(state);
        }
        expect([...main.problems, ...linked.problems]).toEqual([]);
    });
});

describe('main’s entries take the place of the linked window’s', () => {
    /** The linked window’s 333 replaces a 901 it didn’t know. */
    function editUnaware(linkedClient = 900, otherClient = 100) {
        const { main, linked, other } = openThree(linkedClient, otherClient);
        const { set, get } = VALUES.node;
        edit(other, (d) => set(d, 901));
        const theirs = deliver(other, main);
        edit(linked, (d) => set(d, 333));
        deliver(linked, main, FROM_LINKED);
        return { main, linked, theirs, get };
    }

    test.each(['main', 'linked'])(
        'undo in %s brings back the collaborator’s value, redo in the linked window the own',
        (undoes) => {
            const { main, linked, theirs, get } = editUnaware();
            receive(linked, theirs);
            deliver(main, linked, FROM_MAIN);
            const win = { main, linked }[undoes];
            // The linked window got the 901 after its edit: refused there.
            const isRefused = undoes === 'linked';
            expect(replay(win) === null).toBe(isRefused);
            deliver(win, isRefused ? main : linked, FROM_MAIN);
            for (const one of [main, linked])
                expect(get(one)).toBe(isRefused ? 333 : 901);
            if (isRefused) return;
            const redone = replay(linked, 'redo');
            deliver(linked, main, FROM_LINKED);
            for (const one of [main, linked])
                expect(get(one)).toBe(redone ? 333 : 901);
        }
    );

    test('until they arrive, the linked window refuses', () => {
        const { main, linked, theirs, get } = editUnaware();
        const corrections = main.corrections.splice(0);
        expect(corrections).toHaveLength(1);
        receive(linked, theirs);
        expect(replay(main)).not.toBeNull();
        deliver(main, linked, FROM_MAIN);
        expect(get(linked)).toBe(901);
        expectRefused(linked, 'redo');
        expect(get(linked)).toBe(901);
    });

    test('a window without the edit doesn’t take them', () => {
        const { main, linked } = editUnaware();
        const [correction] = main.corrections;
        const late = openWindow('late', main.engine.encodeDocumentSet());
        expect(late.engine.correctHistoryEntries(correction)).toBe(false);
        expect(linked.engine.correctHistoryEntries(correction)).toBe(true);
        expect(linked.engine.getChangeLog()[0].replayOldValue).toEqual(
            main.engine.getChangeLog()[0].replayOldValue
        );
    });

    test('a window opened later refuses what main refuses', () => {
        const { main, get } = editUnaware(100, 900);
        const late = openWindow('late', main.engine.encodeDocumentSet());
        late.engine.importChangeLog(clone(main.engine.getChangeLog()));
        expect(get(late)).toBe(901);
        expectRefused(late);
        expectRefused(main);
    });
});

test('main reads the kerning once for a packet, not for every pair', () => {
    const { main, linked, other } = openThree();
    step(other, () => setKerning(other, 'b:b', -9));
    receive(linked, deliver(other, main));
    const reads = jest.spyOn(main.engine, '_readTopLevelJsonFromY');
    const readsFor = (count) => {
        step(linked, () => {
            for (let index = 0; index < count; index += 1)
                linked.engine.recordChange(
                    ['masters', 0, 'kerning'],
                    `y${count}-${index}:b`,
                    undefined,
                    -50
                );
        });
        reads.mockClear();
        deliver(linked, main, FROM_LINKED);
        return reads.mock.calls.length;
    };
    expect(readsFor(1000)).toBe(readsFor(2));
});

describe('a glyph’s part of a step waits in main while a collaborator edits the other glyph', () => {
    const widths = (win) =>
        ['A', 'b'].map((name) => stored(win, 'M1', name).width);
    const setBoth = (win, width) =>
        commitDrawings(
            win,
            Object.fromEntries(
                ['A', 'b'].map((name) => [
                    name,
                    { ...stored(win, 'M1', name), width }
                ])
            ),
            'M1',
            'edit'
        );
    /** Main has the part for A, then their edit of A, then the part for b. */
    function meet({ main, linked, other }) {
        const packets = linked.out.splice(0);
        const isForA = ({ documentId }) => documentId === 'glyph:id-A';
        expect(new Set(packets.map(isForA)).size).toBe(2);
        receive(main, packets.filter(isForA), FROM_LINKED);
        edit(other, (d) => {
            d.width = 777;
        });
        deliver(other, main);
        receive(
            main,
            packets.filter((packet) => !isForA(packet)),
            FROM_LINKED
        );
    }

    test('undo keeps their value', () => {
        const all = openThree(100, 900);
        setBoth(all.linked, 600);
        meet(all);
        expect(widths(all.main)).toEqual([777, 600]);
        expectRefused(all.main);
    });

    test('redo keeps their value', () => {
        const all = openThree(100, 900);
        setBoth(all.linked, 600);
        for (const win of [all.main, all.other]) {
            const packets = [...all.linked.out];
            receive(win, packets, win === all.main ? FROM_LINKED : undefined);
        }
        all.linked.out.length = 0;
        expect(replay(all.linked)).not.toBeNull();
        meet(all);
        expect(widths(all.main)).toEqual([777, 500]);
        expectRefused(all.main, 'redo');
    });

    test('redo keeps it, when the change and its undo both wait', () => {
        const all = openThree(100, 900);
        setBoth(all.linked, 600);
        expect(replay(all.linked)).not.toBeNull();
        meet(all);
        expect(widths(all.main)).toEqual([777, 500]);
        expectRefused(all.main, 'redo');
    });

    test('undo keeps it, when an undo and its redo both wait', () => {
        const all = openThree(100, 900);
        setBoth(all.linked, 600);
        const packets = all.linked.out.splice(0);
        receive(all.main, packets, FROM_LINKED);
        receive(all.other, packets);
        expect(replay(all.linked)).not.toBeNull();
        expect(replay(all.linked, 'redo')).not.toBeNull();
        meet(all);
        expect(widths(all.main)).toEqual([777, 600]);
        expectRefused(all.main);
    });
});

/** One step of a script renames “A” to “AA” and moves its point q1. */
describe.each(['before', 'after'])(
    'a step that moves a point %s it renames the glyph',
    (order) => {
        const glyphOf = (win) =>
            document(win).glyphs.find(({ id }) => id === 'id-A');
        const state = (win) => {
            const { name, layers } = glyphOf(win);
            const nodesOfQ = contourQ(layers[0]).nodes;
            return [name, nodesOfQ.find(({ id }) => id === 'q1').x];
        };
        const setX = (win, x) => {
            const { name } = glyphOf(win);
            const target = drawingOf(win, 'M1', name);
            path(target, 'q').nodes[1].x = x;
        };
        function transact(win, change) {
            use(win);
            win.engine.beginTransaction('step', null, {
                compileChangeSource: 'keyboard-outline',
                compileEditType: null
            });
            change();
            win.engine.endTransaction();
        }
        const renameAndMove = (win) =>
            transact(win, () => {
                if (order === 'before') setX(win, 470);
                win.model.renameGlyphs(new Map([['A', 'AA']]));
                if (order === 'after') {
                    path(drawingOf(win, 'M1', 'AA'), 'q').nodes[1].x = 470;
                }
            });
        // Such a step belongs to the font’s undo.
        const replayFont = (win, action) => {
            use(win);
            return win.engine[action]();
        };

        test.each([
            ['loses', 100, 900, 900],
            ['wins', 900, 100, 470]
        ])(
            'and %s against a collaborator’s simultaneous move',
            (_what, linkedClient, otherClient, x) => {
                const { main, linked, other } = openThree(
                    linkedClient,
                    otherClient
                );
                transact(other, () => setX(other, 900));
                deliver(other, main);
                renameAndMove(linked);
                deliver(linked, main, FROM_LINKED);
                expect(state(main)).toEqual(['AA', x]);
                expect(replayFont(main, 'undo')).not.toBeNull();
                expect(state(main)).toEqual(['A', 900]);
                expect(replayFont(main, 'redo')).not.toBeNull();
                expect(state(main)).toEqual(['AA', x]);
                expect(main.problems).toEqual([]);
            }
        );

        test.each(['undo', 'redo'])(
            '%s that met a collaborator’s move is final',
            (action) => {
                const { main, linked, other } = openThree();
                renameAndMove(linked);
                receive(other, deliver(linked, main, FROM_LINKED));
                if (action === 'redo') {
                    replayFont(linked, 'undo');
                    receive(other, deliver(linked, main, FROM_LINKED));
                }
                transact(other, () => setX(other, 900));
                deliver(other, main);
                expect(replayFont(linked, action)).not.toBeNull();
                deliver(linked, main, FROM_LINKED);
                const before = document(main);
                const back = action === 'undo' ? 'redo' : 'undo';
                expect(replayFont(main, back)).toBeNull();
                expect(main.problems).toEqual([BLOCKED]);
                expect(document(main)).toEqual(before);
            }
        );
    }
);

test('an edit after a rename meets what a collaborator changed before it', () => {
    const { main, linked, other } = openThree(100, 900);
    edit(other, (d) => {
        path(d, 'q').nodes[1].x = 900;
    });
    deliver(other, main);
    use(linked);
    linked.model.renameGlyphs(new Map([['A', 'AA']]));
    const mine = stored(linked, 'M1', 'AA');
    contourQ(mine).nodes[1].x = 470;
    commitDrawings(linked, { AA: mine }, 'M1', 'edit');
    deliver(linked, main, FROM_LINKED);
    const x = () => contourQ(stored(main, 'M1', 'AA')).nodes[1].x;
    expect(x()).toBe(900);
    use(main);
    expect(main.engine.undo('AA', 'M1')).toBeNull();
    expect(main.problems).toEqual([BLOCKED]);
    expect(x()).toBe(900);
});

test('the engine says why an item can’t be undone by its id', () => {
    const { main } = openThree();
    const setWidth = (width) =>
        edit(main, (d) => {
            d.width = width;
        });
    setWidth(510);
    const [{ historyItemId }] = main.engine.getChangeLog();
    const why = (id = historyItemId) => main.engine.whyItemStays(id);
    expect(why()).toBeNull();
    setWidth(520);
    use(main);
    expect(main.engine.undoHistoryItem(historyItemId)).toBeNull();
    expect(why()).toBe('changed-since');
    expect(replay(main)).not.toBeNull();
    expect(why()).toBeNull();
    expect(main.engine.undoHistoryItem(historyItemId)).not.toBeNull();
    expect(why()).toBe('undone');
    expect(why('trimmed')).toBe('gone');
});

describe('an edit that lost to a collaborator’s', () => {
    const setWidth = (win, width) =>
        edit(win, (d) => {
            d.width = width;
        });
    /** The linked window’s edits lose; each is delivered to main. */
    const lose = ({ main, linked, other }) => {
        const theirs = [901, 902].map((width) => {
            setWidth(other, width);
            return deliver(other, main);
        });
        for (const width of [333, 334]) {
            setWidth(linked, width);
            deliver(linked, main, FROM_LINKED);
        }
        return theirs;
    };
    const anchorX = (win) => stored(win).anchors[0].x;

    test('is passed by: the edit before it is undone and redone', () => {
        const windows = openThree(100, 900);
        const { main, linked, other } = windows;
        edit(main, (d) => {
            d.anchors[0].x = 7;
        });
        const mine = main.out.splice(0);
        receive(linked, mine, FROM_MAIN);
        receive(other, mine);
        const lost = main.engine.getChangeLog().length;
        lose(windows);
        const ids = main.engine
            .getChangeLog()
            .slice(lost)
            .map(({ historyItemId }) => historyItemId);
        expect(stored(main).width).toBe(902);
        const announced = [];
        main.engine.onHistoryReplayProblem((problem) =>
            announced.push(problem)
        );

        use(main);
        const [{ historyItemId }] = main.engine.getChangeLog();
        const { reachableHistoryItemIds, nextUndoHistoryItemId } =
            getUndoReachabilityForContext(main.engine.getChangeLog(), {
                glyphName: 'A',
                layerId: 'M1'
            });
        expect([...reachableHistoryItemIds]).toEqual([historyItemId]);
        expect(nextUndoHistoryItemId).toBe(historyItemId);
        expect(main.engine.canUndo('A', 'M1')).toBe(true);
        expect(replay(main)).not.toBeNull();
        expect(anchorX(main)).toBe(100);
        expect(stored(main).width).toBe(902);
        // The user is told of both, once.
        expect(main.problems).toEqual([BLOCKED, BLOCKED]);
        expect(main.refusedItems).toEqual([...ids].reverse());
        expect(announced.map(({ isPassed }) => isPassed)).toEqual([true, true]);
        expect(replay(main, 'redo')).not.toBeNull();
        expect(replay(main)).not.toBeNull();
        expect(anchorX(main)).toBe(100);
        expect(main.problems).toHaveLength(2);

        // With nothing left to undo, that is said each time.
        expect(replay(main)).toBeNull();
        expect(replay(main)).toBeNull();
        expect(main.problems).toHaveLength(4);
        expect(announced.slice(2).some(({ isPassed }) => isPassed)).toBe(false);
    });

    test('undone by its id leaves older edits alone', () => {
        const windows = openThree(100, 900);
        const { main, linked, other } = windows;
        edit(main, (d) => {
            d.anchors[0].x = 7;
        });
        const mine = main.out.splice(0);
        receive(linked, mine, FROM_MAIN);
        receive(other, mine);
        const itemIds = () =>
            main.engine
                .getChangeLog()
                .map(({ historyItemId }) => historyItemId);
        const anchorItem = itemIds().at(-1);
        lose(windows);
        const lostItem = itemIds().at(-1);
        use(main);
        const before = document(main);
        expect(main.engine.undoHistoryItem(lostItem)).toBeNull();
        expect(document(main)).toEqual(before);
        expect(main.engine.undoHistoryItem(anchorItem)).not.toBeNull();
        expect(anchorX(main)).toBe(100);
        expect(main.engine.undoHistoryItem(anchorItem)).toBeNull();
        expect(anchorX(main)).toBe(100);
    });

    test('doesn’t uncover an older edit of the same value', () => {
        const windows = openThree(100, 900);
        const { main, linked, other } = windows;
        setWidth(main, 640);
        const mine = main.out.splice(0);
        receive(linked, mine, FROM_MAIN);
        receive(other, mine);
        lose(windows);
        const before = document(main);
        expect(replay(main)).toBeNull();
        expect(main.problems).toEqual([BLOCKED, BLOCKED, BLOCKED]);
        expect(document(main)).toEqual(before);
    });
});

describe('the work an undo or a packet takes', () => {
    const move = (win, delta) =>
        commitDrawing(win, (json) => {
            for (const point of contourQ(json).nodes) {
                point.x += delta;
                point.y += delta / 4;
            }
        });

    test('moved points are written together, and as they would be alone', () => {
        const { main, other } = openThree(100, 900);
        const start = stored(main);
        move(main, 10);
        move(main, 0.5);
        deliver(main, other);
        const moved = stored(main);
        const write = jest.spyOn(main.engine, '_setRoutedYPath');
        expect(replay(main)).not.toBeNull();
        expect(replay(main)).not.toBeNull();
        expect(stored(main)).toEqual(start);
        expect(replay(main, 'redo')).not.toBeNull();
        expect(replay(main, 'redo')).not.toBeNull();
        expect(stored(main)).toEqual(moved);
        expect(write).not.toHaveBeenCalled();
        deliver(main, other);
        expect(stored(other)).toEqual(moved);
    });

    test('undo of one coordinate leaves the other as it is', () => {
        const { main } = openThree();
        for (const key of ['x', 'y'])
            commitDrawing(main, (json) => {
                for (const point of contourQ(json).nodes) point[key] += 7;
            });
        expect(replay(main)).not.toBeNull();
        expect(node(main, 'q2')).toMatchObject({ x: 457, y: 50 });
        expect(replay(main)).not.toBeNull();
        expect(node(main, 'q2')).toMatchObject({ x: 450, y: 50 });
    });

    test('a background drawing is not looked up for every point', () => {
        const { main, other } = openThree();
        move(main, 10);
        deliver(main, other);
        edit(other, (d) => {
            d.anchors[0].x = 77;
        });
        deliver(other, main);
        const lookUp = jest.spyOn(main.engine, '_isBackgroundDrawing');
        expect(replay(main)).not.toBeNull();
        expect(lookUp).not.toHaveBeenCalled();
    });

    test('what collaborators touched is gone through once, not per packet', () => {
        const { main, linked, other } = openThree(900, 100);
        const touch = (x) => {
            edit(other, (d) => {
                d.anchors[0].x = x;
            });
            receive(linked, deliver(other, main));
        };
        for (let x = 0; x < 20; x += 1) touch(x);
        let reads = 0;
        for (const entry of main.engine._collaboratorTouches) {
            const { segments } = entry;
            Object.defineProperty(entry, 'segments', {
                get: () => {
                    reads += 1;
                    return segments;
                }
            });
        }
        const send = () => {
            edit(linked, (d) => {
                d.width += 1;
            });
            deliver(linked, main, FROM_LINKED);
        };
        for (let count = 0; count < 10; count += 1) send();
        expect(reads).toBeLessThanOrEqual(20);

        // A touch that comes later counts as well.
        edit(
            other,
            (d) => {
                path(d, 'q').nodes[1].x = 900;
            },
            'M2'
        );
        deliver(other, main);
        use(linked);
        const mine = stored(linked, 'M2');
        contourQ(mine).nodes[1].x = 1;
        commitDrawings(linked, { A: mine }, 'M2', 'edit');
        deliver(linked, main, FROM_LINKED);
        expect(contourQ(stored(main, 'M2')).nodes[1].x).toBe(1);
        use(main);
        expect(main.engine.undo('A', 'M2')).not.toBeNull();
        expect(contourQ(stored(main, 'M2')).nodes[1].x).toBe(900);
    });
});

/** A step moves a point in both glyphs, before and after it renames them. */
describe.each(
    Object.entries({
        chain: { b: 'c', A: 'b' },
        swap: { A: 'b', b: 'A' }
    })
)('a step that reuses a name in a %s', (_what, renames) => {
    const glyphs = (win) =>
        Object.fromEntries(
            document(win).glyphs.map((glyph) => [glyph.id, glyph])
        );
    const xOf = (win, id) =>
        glyphs(win)[id].layers[0].shapes[0].nodes.map(({ x }) => x);
    const setX = (win, name, at, x) => {
        const [drawing] = win.model.findGlyph(name).drawings;
        drawing.shapes[0].asPath().nodes[at].x = x;
    };
    const step = (win, change) => {
        use(win);
        win.engine.beginTransaction('step', null, {
            compileChangeSource: 'keyboard-outline',
            compileEditType: null
        });
        change();
        win.engine.endTransaction();
    };
    const run = (win, order) =>
        step(win, () => {
            const names = { A: 'A', b: 'b' };
            const move = (at, xs) => {
                setX(win, names.A, at, xs[0]);
                setX(win, names.b, at, xs[1]);
            };
            if (order !== 'after') move(1, [11, 12]);
            win.model.renameGlyphs(new Map(Object.entries(renames)));
            Object.assign(names, renames);
            if (order !== 'before') move(0, [21, 22]);
        });
    /** What the font shows, which undo updates by name. */
    const shown = (win) =>
        clone(win.engine.getFontJsonSnapshot()).glyphs.map(
            ({ id, name, layers }) => [
                id,
                name,
                layers[0].shapes[0].nodes.map(({ x }) => x)
            ]
        );
    const expectShown = (win) =>
        expect(shown(win).sort()).toEqual(
            Object.values(glyphs(win))
                .map(({ id, name }) => [id, name, xOf(win, id)])
                .sort()
        );

    describe.each(['before', 'after', 'both'])('edits %s', (order) => {
        test('alone', () => {
            const { main } = openThree();
            const start = glyphs(main);
            run(main, order);
            const end = glyphs(main);
            expect([end['id-A'].name, end['id-b'].name]).toEqual([
                renames.A,
                renames.b
            ]);
            for (let round = 0; round < 2; round += 1) {
                use(main);
                expect(main.engine.undo()).not.toBeNull();
                expect(glyphs(main)).toEqual(start);
                expectShown(main);
                expect(main.engine.redo()).not.toBeNull();
                expect(glyphs(main)).toEqual(end);
                expectShown(main);
            }
        });

        test.each(['main', 'linked'])(
            'relayed near a collaborator’s, undone in %s',
            (name) => {
                const windows = openThree();
                const { main, linked, other } = windows;
                const share = () => {
                    deliver(linked, main, FROM_LINKED);
                    const packets = main.out.splice(0);
                    receive(linked, packets, FROM_MAIN);
                };
                step(other, () => setX(other, 'A', 2, 900));
                deliver(other, main);
                run(linked, order);
                share();
                expectShown(main);
                const end = glyphs(main);
                const win = windows[name];
                for (let round = 0; round < 2; round += 1) {
                    use(win);
                    expect(win.engine.undo()).not.toBeNull();
                    share();
                    expect(glyphs(main)['id-A'].name).toBe('A');
                    expect(glyphs(main)['id-b'].name).toBe('b');
                    expect(xOf(main, 'id-A')).toEqual([0, 300, 900, 200, 0]);
                    expect(xOf(main, 'id-b')).toEqual([0, 10, 10]);
                    expectShown(main);
                    use(win);
                    expect(win.engine.redo()).not.toBeNull();
                    share();
                    expect(glyphs(main)).toEqual(end);
                    expectShown(main);
                }
            }
        );
    });
});

/** A glyph that was put away or deleted, and is back under the same id. */
describe('a glyph that came back', () => {
    const setWidth = (win, width) =>
        edit(win, (d) => {
            d.width = width;
        });
    const width = (win) => stored(win)?.width;
    const refresh = (win) => {
        use(win);
        win.model = Font.fromData(win.engine.getDocView());
    };
    function putAway(win) {
        use(win);
        expect(win.engine.unloadCleanGlyphDocuments([])).toContain('id-A');
        expect(stored(win)).toBeUndefined();
    }
    function fetch(win, from) {
        use(win);
        win.engine.applyDocumentCatchUp(
            'glyph:id-A',
            from.engine.encodeDocumentState('glyph:id-A')
        );
        refresh(win);
    }

    test.each(['main', 'linked'])(
        'an edit of the linked window is undone and redone in %s',
        (name) => {
            const windows = openThree();
            const { main, linked, other } = windows;
            putAway(main);
            putAway(linked);
            setWidth(other, 505);
            other.out.length = 0;
            fetch(main, other);
            fetch(linked, other);
            // Something near it that a collaborator changed while it is here.
            edit(other, (d) => {
                d.anchors[0].x = 7;
            });
            receive(linked, deliver(other, main));

            setWidth(linked, 508);
            deliver(linked, main, FROM_LINKED);
            correct(main, linked);
            expect(width(main)).toBe(508);
            const win = windows[name];
            expect(replay(win)).not.toBeNull();
            expect(width(win)).toBe(505);
            expect(replay(win, 'redo')).not.toBeNull();
            expect(width(win)).toBe(508);
            expect(win.problems).toEqual([]);
        }
    );

    test('main undoes and redoes its own edit', () => {
        const { main, other } = openThree();
        putAway(main);
        setWidth(other, 505);
        other.out.length = 0;
        fetch(main, other);
        edit(other, (d) => {
            path(d, 'q').nodes[1].x = 900;
        });
        deliver(other, main);
        commitDrawing(main, (json) => {
            json.width = 508;
            contourQ(json).nodes[2].x = 1;
        });
        expect(replay(main)).not.toBeNull();
        expect(width(main)).toBe(505);
        expect(node(main, 'q1').x).toBe(900);
        expect(replay(main, 'redo')).not.toBeNull();
        expect(width(main)).toBe(508);
        expect(main.problems).toEqual([]);
    });

    test.each(['main', 'linked'])(
        'an edit after the deletion was undone is undone and redone, by %s',
        (author) => {
            const windows = openThree();
            const { main, linked, other } = windows;
            use(main);
            main.model.removeGlyph('A');
            expect(stored(main)).toBeUndefined();
            main.engine.undo(undefined, undefined, undefined, 'font');
            refresh(main);
            expect(width(main)).toBe(500);
            const packets = main.out.splice(0);
            receive(linked, packets, FROM_MAIN);
            receive(other, packets);
            refresh(linked);
            refresh(other);
            edit(other, (d) => {
                d.anchors[0].x = 7;
            });
            receive(linked, deliver(other, main));

            setWidth(windows[author], 508);
            if (author === 'linked') deliver(linked, main, FROM_LINKED);
            expect(replay(main)).not.toBeNull();
            expect(width(main)).toBe(500);
            expect(replay(main, 'redo')).not.toBeNull();
            expect(width(main)).toBe(508);
            expect(main.problems).toEqual([]);
        }
    );

    test.each([
        ['width', (d) => (d.width = 508)],
        ['codepoint', (_d, win) => (win.model.findGlyph('A').codepoints = [66])]
    ])(
        'an edit of its %s is lost when a collaborator deleted it',
        (_what, change) => {
            const { main, linked, other } = openThree();
            use(other);
            other.model.removeGlyph('A');
            const deletion = deliver(other, main);
            edit(linked, (d) => change(d, linked));
            deliver(linked, main, FROM_LINKED);
            receive(linked, deletion);
            expect(
                main.engine
                    .getChangeLog()
                    .every(({ replayLimit }) => replayLimit === 'lost')
            ).toBe(true);
        }
    );

    test.each([
        ['nobody else edited', 100, () => {}],
        [
            'a collaborator edited',
            7,
            ({ main, linked, other }) => {
                edit(other, (d) => {
                    d.anchors[0].x = 7;
                });
                receive(linked, deliver(other, main));
            }
        ]
    ])(
        'main undoes its deletion that a linked window’s edit lost to: %s',
        (_who, anchorX, before) => {
            const windows = openThree();
            const { main, linked } = windows;
            before(windows);
            use(main);
            main.model.removeGlyph('A');
            const deletion = main.out.splice(0);
            setWidth(linked, 508);
            deliver(linked, main, FROM_LINKED);
            receive(linked, deletion, FROM_MAIN);
            correct(main, linked);
            const items = Object.fromEntries(
                main.engine
                    .getChangeLog()
                    .map((entry) => [
                        entry.replayLimit === 'lost' ? 'lost' : 'deletion',
                        entry.historyItemId
                    ])
            );
            expect(Object.keys(items).sort()).toEqual(['deletion', 'lost']);
            expect(main.engine.whyItemStays(items.deletion)).toBeNull();
            expect(main.engine.whyItemStays(items.lost)).toBeNull();
            expect(main.engine.undo()).not.toBeNull();
            expect(width(main)).toBe(500);
            expect(stored(main).anchors[0].x).toBe(anchorX);
            deliver(main, linked, FROM_MAIN);
            expect(width(linked)).toBe(500);
        }
    );

    test('a linked window doesn’t undo while the glyph is put away', () => {
        const { main, linked } = openThree();
        setWidth(linked, 508);
        deliver(linked, main, FROM_LINKED);
        use(linked);
        // Its own edit keeps the glyph loaded; losing it takes force.
        expect(linked.engine.unloadCleanGlyphDocuments([])).not.toContain(
            'id-A'
        );
        jest.spyOn(
            linked.engine,
            '_glyphHasRetainedLocalState'
        ).mockReturnValue(false);
        putAway(linked);
        expect(replay(linked)).toBeNull();
        expect(linked.problems).toEqual(['blocked:document-not-loaded']);
        fetch(linked, main);
        expect(replay(linked)).not.toBeNull();
        expect(width(linked)).toBe(500);
        deliver(linked, main, FROM_LINKED);
        expect(width(main)).toBe(500);
    });
});

/**
 * Main has put glyph b away when a step for A and b comes from the linked
 * window. The part for A has lost; the one for b waits until b is loaded.
 */
describe('undo in main of a step of which one part waits', () => {
    const previousRole = window.windowRole;
    let sync;
    let windows;
    let stateOfB;

    const send = (type, fields) => {
        sync._handleMessage({
            type,
            sessionId: 'waits',
            windowId: 'linked',
            ...fields
        });
        sync._flushPendingYjsUpdates();
    };
    const partFor = (glyphId) =>
        windows.step.find(({ documentId }) => documentId === glyphId);
    const receiveStep = (packets) =>
        send('yjs-update', {
            serial: 1,
            updates: packets.map(({ update, shared, documentId }) => ({
                update,
                documentId,
                collaborationMessage: clone(shared)
            }))
        });
    const loadB = () => {
        windows.main.engine.applyDocumentCatchUp('glyph:id-b', stateOfB);
        sync.drainDeltasHeldUntilLoaded();
        sync._flushPendingYjsUpdates();
    };
    const widths = () =>
        ['A', 'b'].map((name) => stored(windows.main, 'M1', name)?.width);
    const anchorX = (win = windows.main) => stored(win).anchors[0].x;
    /** What the History list and the undo command take for the next undo. */
    const nextUndo = ({ engine } = windows.main) =>
        getUndoReachabilityForContext(engine.getChangeLog(), {
            glyphName: 'A',
            layerId: 'M1',
            isAwaited: engine.awaitsHistoryItem
        }).nextUndoHistoryItemId;
    const expectToWait = () => {
        expectRefused(windows.main, 'undo', 'blocked:document-not-loaded');
        expect(windows.main.refusedItems).toEqual([nextUndo()]);
        expect(nextUndo()).toMatch(/^linked:/);
        windows.main.problems.length = 0;
    };
    const expectOlderEditUndone = (win = windows.main) => {
        expect(nextUndo(win)).not.toMatch(/^linked:/);
        expect(anchorX(win)).toBe(7);
        expect(replay(win)).not.toBeNull();
        expect(anchorX(win)).toBe(100);
    };

    /** Main puts b away; the linked window makes the step. */
    const startStep = () => {
        const { main, linked } = windows;
        stateOfB = main.engine.encodeDocumentState('glyph:id-b');
        use(main);
        expect(main.engine.unloadCleanGlyphDocuments(['id-A'])).toEqual([
            'id-b'
        ]);
        commitDrawings(
            linked,
            Object.fromEntries(
                ['A', 'b'].map((name) => [
                    name,
                    { ...stored(linked, 'M1', name), width: 600 }
                ])
            ),
            'M1',
            'edit'
        );
        windows.step = linked.out.splice(0);
        use(main);
        sync = new WindowSync(main.engine, 'waits');
    };

    beforeEach(() => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        window.windowRole = {
            sessionId: 'waits',
            isMainWindow: () => true,
            isLinkedWindow: () => false,
            getRoleLabel: () => 'main'
        };
        windows = openThree(100, 900);
        const { main, linked, other } = windows;
        edit(main, (d) => {
            d.anchors[0].x = 7;
        });
        const mine = main.out.splice(0);
        receive(linked, mine, FROM_MAIN);
        receive(other, mine);
        edit(other, (d) => {
            d.width = 777;
        });
        deliver(other, main);
        startStep();
    });
    afterEach(() => {
        sync.destroy();
        window.windowRole = previousRole;
    });

    const expectStepUndone = () => {
        expect(widths()).toEqual([777, 600]);
        expect(replay(windows.main)).not.toBeNull();
        expect(widths()).toEqual([777, 500]);
        expect(windows.main.problems).toEqual([]);
        expectOlderEditUndone();
    };

    // So a part that isn’t held never comes.
    test('all parts of a step are sent in one message', async () => {
        const { linked } = windows;
        const sender = new WindowSync(linked.engine, 'waits');
        const sent = [];
        sender._peers.add('main');
        sender._send = (message) => sent.push(message);
        commitDrawings(
            linked,
            Object.fromEntries(
                ['A', 'b'].map((name) => [
                    name,
                    { ...stored(linked, 'M1', name), width: 610 }
                ])
            ),
            'M1',
            'edit'
        );
        await Promise.resolve();
        sender.destroy();
        const [first, ...rest] = sent.filter(
            ({ type }) => type === 'yjs-update'
        );
        expect(rest).toEqual([]);
        expect(first.updates.map(({ documentId }) => documentId)).toEqual(
            expect.arrayContaining(['glyph:id-A', 'glyph:id-b'])
        );
    });

    test('waits for the other part, and undoes that', () => {
        receiveStep(windows.step);
        expect(widths()).toEqual([777, undefined]);
        expectToWait();
        loadB();
        expectStepUndone();
    });

    test('waits as well when no part lost, and undoes both', () => {
        sync.destroy();
        windows = openThree();
        startStep();
        receiveStep(windows.step);
        expect(widths()).toEqual([600, undefined]);
        expectToWait();
        expect(widths()).toEqual([600, undefined]);
        loadB();
        expect(widths()).toEqual([600, 600]);
        expect(replay(windows.main)).not.toBeNull();
        expect(widths()).toEqual([500, 500]);
        expect(windows.main.problems).toEqual([]);
        expect(replay(windows.main, 'redo')).not.toBeNull();
        expect(widths()).toEqual([600, 600]);
    });

    test('goes on when the window closes after it sent the step', () => {
        receiveStep(windows.step);
        send('window-closing');
        expectToWait();
        loadB();
        expectStepUndone();
    });

    test.each([
        ['got lost', () => {}],
        ['was never sent, as the window closed', () => send('window-closing')]
    ])('doesn’t wait for a part that %s', (_what, then) => {
        receiveStep([partFor('glyph:id-A')]);
        then();
        expectOlderEditUndone();
    });

    test('stops waiting when the document of the part breaks', () => {
        receiveStep(windows.step);
        expectToWait();
        windows.main.engine.markDocumentBroken(
            'glyph:id-b',
            new Error('lost an update')
        );
        expectOlderEditUndone();
    });

    test('doesn’t wait for a part that was refused', () => {
        loadB();
        const { engine } = windows.main;
        const apply = engine.applyRemoteUpdate.bind(engine);
        jest.spyOn(engine, 'applyRemoteUpdate').mockImplementation(
            (update, entries, messages, documentId, options) => {
                if (documentId === 'glyph:id-b')
                    throw new Error('can’t be read');
                return apply(update, entries, messages, documentId, options);
            }
        );
        receiveStep(windows.step);
        expect(engine.isDocumentIdBroken('glyph:id-b')).toBe(true);
        expectOlderEditUndone();
    });

    test('doesn’t wait after another window took the history over', () => {
        receiveStep(windows.step);
        expectToWait();
        const { main } = windows;
        const next = openWindow('next', main.engine.encodeDocumentSet());
        next.engine.importChangeLog(
            clone(namespaceHistoryItems(main.engine.getChangeLog(), 'main'))
        );
        expectOlderEditUndone(next);
    });
});

describe('an edit that makes or deletes a drawing and changes it', () => {
    const glyph = (win) => win.model.findGlyph('A');
    const fill = (drawing) => {
        drawing.location = { wght: 650 };
        drawing.width = 460;
        const contour = drawing.addPath(true);
        for (const at of [1, 3, 8]) contour.appendNode(at, 2 * at);
        contour.nodes[1].x = 77;
        drawing.addAnchor(5, 6, 'gone');
        drawing.addAnchor(7, 8, 'new');
        drawing.removeAnchor(0);
        drawing.addComponent('b');
    };
    const EDITS = {
        'makes a drawing and fills it': (win) =>
            fill(glyph(win).addDrawing(450, { type: 'FreeFloating' })),
        'changes a drawing and deletes it': (win) => {
            path(drawingOf(win), 'q').nodes[1].x = 900;
            drawingOf(win).width = 333;
            glyph(win).removeDrawing(0);
        },
        'makes a drawing and deletes another': (win) => {
            fill(glyph(win).addDrawing(450, { type: 'FreeFloating' }));
            glyph(win).removeDrawing(0);
        }
    };
    const ids = (win) =>
        document(win)
            .glyphs.find(({ name }) => name === 'A')
            .layers.map(({ id }) => id);

    /** A collaborator’s change of the glyph itself is near all of it. */
    function openWithCategory() {
        const windows = openThree();
        const { main, linked, other } = windows;
        edit(other, () => {
            glyph(other).category = 'Mark';
        });
        const update = deliver(other, main);
        receive(linked, update);
        return windows;
    }

    describe.each(Object.keys(EDITS))('%s', (name) => {
        test.each([
            ['main', 'linked'],
            ['linked', 'main']
        ])('of %s: %s undoes it, and it can be redone', (owner, undoer) => {
            const windows = openWithCategory();
            const [own, its] = [windows[owner], windows[undoer]];
            const [fromOwn, fromIts] =
                owner === 'main'
                    ? [FROM_MAIN, FROM_LINKED]
                    : [FROM_LINKED, FROM_MAIN];
            const before = document(own);
            use(own);
            edit(own, () => EDITS[name](own));
            const edited = document(own);
            expect(edited).not.toEqual(before);
            deliver(own, its, fromOwn);
            for (let round = 0; round < 2; round += 1) {
                use(its);
                expect(its.engine.undo()).not.toBeNull();
                expect(document(its)).toEqual(before);
                deliver(its, own, fromIts);
                expect(document(own)).toEqual(before);
                use(own);
                expect(own.engine.redo()).not.toBeNull();
                expect(document(own)).toEqual(edited);
                deliver(own, its, fromOwn);
                expect(document(its)).toEqual(edited);
            }
            expect([...own.problems, ...its.problems]).toEqual([]);
        });
    });

    test.each([
        ['width', (drawing) => (drawing.width = 999)],
        ['contour', (drawing) => drawing.addPath(true).appendNode(50, 50)],
        ['point', (drawing) => (drawing.paths[0].nodes[0].x = 555)]
    ])(
        'redo is refused where the undo took a collaborator’s %s',
        (_name, change) => {
            const { main, linked, other } = openWithCategory();
            edit(main, () => EDITS['makes a drawing and fills it'](main));
            const made = deliver(main, linked, FROM_MAIN);
            receive(other, made);
            const id = ids(main).find((at) => !['M1', 'M2'].includes(at));
            edit(other, () => change(glyph(other).findDrawingById(id)));
            deliver(other, main);
            use(linked);
            expect(linked.engine.undo()).not.toBeNull();
            deliver(linked, main, FROM_LINKED);
            expect(ids(main)).not.toContain(id);
            use(main);
            expect(main.engine.redo()).toBeNull();
            expect(main.problems).toEqual([BLOCKED]);
        }
    );

    test('main’s undo brings back what a collaborator changed at the same time', () => {
        const { main, linked, other } = openWithCategory();
        edit(other, () => (path(drawingOf(other), 'p').nodes[0].x = -40));
        edit(linked, () => EDITS['changes a drawing and deletes it'](linked));
        deliver(other, main);
        const before = document(main);
        const sent = deliver(linked, main, FROM_LINKED);
        expect(ids(main)).not.toContain('M1');
        receive(linked, []);
        correct(main, linked);
        use(main);
        expect(main.engine.undo()).not.toBeNull();
        expect(document(main)).toEqual(before);
        expect(main.engine.redo()).not.toBeNull();
        expect(ids(main)).not.toContain('M1');
        expect(sent).toHaveLength(1);
    });

    test.each([
        ['main', 'linked'],
        ['linked', 'main']
    ])(
        'a glyph %s made and filled: %s undoes it, and it can be redone',
        (owner, undoer) => {
            const windows = openWithCategory();
            const [own, its] = [windows[owner], windows[undoer]];
            const [fromOwn, fromIts] =
                owner === 'main'
                    ? [FROM_MAIN, FROM_LINKED]
                    : [FROM_LINKED, FROM_MAIN];
            // As if the list of a collaborator’s changes was shortened.
            for (const { engine } of [own, its])
                engine._droppedCollaboratorTouchMaxSeq = -1;
            const names = (win) => document(win).glyphs.map(({ name }) => name);
            edit(own, () => {
                const added = own.model.addGlyph('new');
                fill(
                    added.addDrawing(450, {
                        type: 'DefaultForMaster',
                        master: 'M1'
                    })
                );
                added.category = 'Mark';
            });
            const edited = document(own);
            deliver(own, its, fromOwn);
            use(its);
            expect(its.engine.undo()).not.toBeNull();
            deliver(its, own, fromIts);
            expect(names(own)).toEqual(['b', 'A']);
            use(own);
            expect(own.engine.redo()).not.toBeNull();
            expect(document(own)).toEqual(edited);
            expect([...own.problems, ...its.problems]).toEqual([]);
        }
    );
});
