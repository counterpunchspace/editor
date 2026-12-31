/**
 * Random edits of the same pen points by a user with two windows and a
 * collaborator, delivered late: everybody ends with the same points, each of
 * them once, and no undo or redo changes what the collaborator set last, as
 * its window knows it (CT-117).
 *
 * Limit: a point that two windows bring back, before either knows of the
 * other’s undo or redo, is there twice. And points of a node that were at one
 * place at the same time can be mistaken for each other, so runs with such a
 * place don’t count them.
 *
 * PEN_POINT_SEEDS=2000 runs more sequences, PEN_POINT_FIRST=17 starts at one.
 */
const {
    FROM_COLLABORATOR,
    FROM_LINKED,
    FROM_MAIN,
    closeWindows,
    commitDrawing,
    correct,
    openWindow,
    receive,
    stored,
    use
} = require('./helpers/structural-edits');

const SEEDS = Number(process.env.PEN_POINT_SEEDS ?? 60);
const FIRST = Number(process.env.PEN_POINT_FIRST ?? 1);
const STEPS = 40;

const contourQ = (json) => json.shapes.find(({ id }) => id === 'q');
const holderOf = {
    'a pen stroke': (json) => contourQ(json),
    'a node': (json) => contourQ(json).nodes[1]
};
const KEYS = {
    'a pen stroke': 'com.counterpunch.pen',
    'a node': 'com.schriftgestalt.Glyphs.userData'
};

function randomFrom(seed) {
    let state = (seed * 2654435761) >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
}

function run(kind, seed) {
    const random = randomFrom(seed);
    const pick = (list) => list[Math.floor(random() * list.length)];
    const clientId = () => 1 + Math.floor(random() * 2 ** 31);
    const read = (json) =>
        holderOf[kind](json).format_specific?.[KEYS[kind]]?.penPoints ?? [];
    const points = (win) => read(stored(win));
    let marks = 0;
    // `mark` tells a point of a node, which has no id, from the others.
    const newPoint = (t, width) => {
        marks += 1;
        const mark = `m${marks}`;
        return kind === 'a node'
            ? { mark, t, width }
            : { id: mark, mark, t, width };
    };
    const main = openWindow('main', null, clientId());
    commitDrawing(main, (json) => {
        holderOf[kind](json).format_specific = {
            [KEYS[kind]]: {
                penPoints: [
                    newPoint(0.2, 10),
                    newPoint(0.5, 20),
                    newPoint(0.8, 30)
                    // Everybody is busy with one point in every other run.
                ].slice(0, seed % 2 ? 3 : 1)
            }
        };
    });
    main.out.length = 0;
    const state = main.engine.encodeDocumentSet();
    const linked = openWindow('linked', state, clientId());
    const other = openWindow('other', state, clientId());
    const log = [];
    /** Packets on their way: to each window, in order. */
    const toMain = [];
    const toLinked = [];
    const toOther = [];

    const known = new Map([main, linked, other].map((win) => [win, new Map()]));
    const values = (win) =>
        new Map(
            points(win).flatMap(({ mark, id: _id, ...point }) => [
                [mark, 'is there'],
                ...['t', 'width', 'angle'].map((name) => [
                    `${mark} ${name}`,
                    point[name]
                ])
            ])
        );
    let isPlaceShared = false;
    /** Notes who set what since the last call. */
    function note(win, isTheirs) {
        const was = known.get(win);
        const now = values(win);
        const places = points(win).map(({ t }) => t);
        if (new Set(places).size < places.length) isPlaceShared = true;
        for (const [name, value] of now)
            if (was.get(name)?.value !== value)
                was.set(name, { value, isTheirs });
        for (const name of was.keys()) if (!now.has(name)) was.delete(name);
    }
    for (const win of known.keys()) note(win, false);

    function collect() {
        for (const packet of main.out.splice(0)) {
            toOther.push([packet, FROM_COLLABORATOR]);
            toLinked.push([packet, FROM_MAIN]);
        }
        if (main.corrections.length)
            toLinked.push([null, main.corrections.splice(0)]);
        for (const packet of linked.out.splice(0))
            toMain.push([packet, FROM_LINKED]);
        for (const packet of other.out.splice(0))
            toMain.push([packet, FROM_COLLABORATOR]);
    }
    function deliver(queue, win, count) {
        for (const [packet, options] of queue.splice(0, count)) {
            if (!packet) {
                correct({ corrections: options }, win);
                continue;
            }
            const isTheirs = options === FROM_COLLABORATOR;
            receive(win, [packet], options);
            note(win, isTheirs);
            if (!isTheirs) {
                // What the user’s other window set is the user’s own.
                const source = known.get(win === main ? linked : main);
                for (const [name, entry] of known.get(win)) {
                    const same = source.get(name);
                    if (same && same.value === entry.value && !same.isTheirs)
                        entry.isTheirs = false;
                }
            }
            if (win === main && options === FROM_LINKED)
                toOther.push([packet, FROM_COLLABORATOR]);
            if (win === main && isTheirs) toLinked.push([packet, options]);
            collect();
        }
    }
    const step = () => Math.round(random() * 20) / 20;
    const EDITS = {
        slide: (list) => (pick(list).t = step()),
        width: (list) => (pick(list).width = 5 * Math.ceil(random() * 6)),
        angle: (list) => (pick(list).angle = 15 * Math.ceil(random() * 4)),
        both: (list) => Object.assign(pick(list), { t: step(), width: 7 }),
        clear: (list) => delete pick(list).width,
        add: (list) =>
            list.splice(
                Math.floor(random() * (list.length + 1)),
                0,
                newPoint(step(), 40)
            ),
        remove: (list) =>
            list.length > 1 &&
            list.splice(Math.floor(random() * list.length), 1)
    };
    let undone = 0;
    /** By point, the windows that brought it back. */
    const broughtBack = new Map();
    function replay(win, action) {
        use(win);
        const before = values(win);
        const theirs = [...known.get(win)].filter(
            ([, { isTheirs }]) => isTheirs
        );
        const done = win.engine[action]('A', 'M1');
        if (!done) return;
        undone += 1;
        const now = values(win);
        for (const name of now.keys())
            if (!name.includes(' ') && !before.has(name))
                broughtBack.set(
                    name,
                    (broughtBack.get(name) ?? new Set()).add(win)
                );
        const left = theirs.filter(
            ([name]) => !name.includes(' ') || now.has(name.split(' ')[0])
        );
        expect([
            seed,
            log.length,
            left.map(([name]) => [name, now.get(name)])
        ]).toEqual([
            seed,
            log.length,
            left.map(([name, { value }]) => [name, value])
        ]);
        note(win, false);
    }

    for (let at = 0; at < STEPS; at += 1) {
        const win = pick([main, linked, other]);
        const what = pick([
            ...Object.keys(EDITS),
            'slide',
            'undo',
            'undo',
            'redo',
            'deliver',
            'deliver',
            'deliver'
        ]);
        log.push(`${win.name} ${what}`);
        if (process.env.PEN_POINT_LOG) {
            const list = JSON.stringify(points(win));
            process.stderr.write(`${log.length} ${log.at(-1)} ${list}\n`);
        }
        if (what === 'undo' || what === 'redo') replay(win, what);
        else if (what === 'deliver')
            deliver(
                ...(win === main
                    ? [toMain, main]
                    : win === linked
                      ? [toLinked, linked]
                      : [toOther, other]),
                1 + Math.floor(random() * 4)
            );
        else {
            commitDrawing(win, (json) => {
                const list = read(json);
                if (list.length) EDITS[what](list);
            });
            note(win, false);
        }
        collect();
    }
    while (toMain.length + toLinked.length + toOther.length) {
        deliver(toMain, main, toMain.length);
        deliver(toLinked, linked, toLinked.length);
        deliver(toOther, other, toOther.length);
        collect();
    }
    const last = points(main);
    expect([seed, points(linked)]).toEqual([seed, last]);
    expect([seed, points(other)]).toEqual([seed, last]);
    const names = last
        .map(({ mark }) => mark)
        .filter((mark) => !(broughtBack.get(mark)?.size > 1));
    if (kind === 'a pen stroke' || !isPlaceShared)
        expect([seed, new Set(names).size]).toEqual([seed, names.length]);
    return undone;
}

beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    closeWindows();
    jest.restoreAllMocks();
});

test.each(Object.keys(KEYS))(
    'nobody’s pen point is doubled or changed by an undo: %s',
    (kind) => {
        const failures = [];
        let undone = 0;
        for (let seed = FIRST; seed < FIRST + SEEDS; seed += 1) {
            try {
                undone += run(kind, seed);
            } catch (error) {
                failures.push(`${seed}: ${error.message}`);
            }
            closeWindows();
        }
        expect(failures).toEqual([]);
        expect(undone).toBeGreaterThan(SEEDS);
    },
    600000
);
