/**
 * Random editing by two or three people with edits left open: scripts that
 * wait (one or two at a time, holding objects), and transactions of the
 * editor. Whatever arrives meanwhile, and in whichever way, nobody’s value is
 * lost or taken for somebody else’s, and undo takes back one’s own alone
 * (CT-107). `OPEN_EDIT_SEEDS=from-to` runs other seeds.
 */
const {
    EDITS,
    closeWindows,
    clone,
    deliver,
    drawingOf,
    edit,
    openPair,
    openWindow,
    path,
    receive,
    use
} = require('./helpers/structural-edits');
const { buildHistoryStackItems } = require('../js/change-log');
const { startScript, useFont } = require('./helpers/python-script');

const [from, to] = (process.env.OPEN_EDIT_SEEDS ?? '1-60')
    .split('-')
    .map(Number);
const seeds = Array.from({ length: to - from + 1 }, (_, i) => from + i);

afterEach(() => {
    closeWindows();
    delete window.fontManager;
});

function random(seed) {
    let state = seed * 2654435761;
    const next = () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return {
        below: (count) => Math.floor(next() * count),
        chance: (share) => next() < share
    };
}

const document = (win) => clone(win.engine.captureYDocFontJson());

/** What person `who` alone changes: a point, an anchor, a width, a code. */
const FIELDS = [
    (who) => ({
        get: (font) =>
            path(font.findGlyph('A').drawings[0], 'p').nodes.find(
                ({ id }) => id === `p${who}`
            ),
        key: 'x'
    }),
    (who) => ({
        get: (font) =>
            path(font.findGlyph('A').drawings[1], 'q').nodes.find(
                ({ id }) => id === `q${who}`
            ),
        key: 'y'
    }),
    (who) => ({
        get: (font) =>
            [
                font.findGlyph('b').drawings[0],
                font.findGlyph('b').drawings[1],
                font.findGlyph('A').drawings[0]
            ][who],
        key: 'width'
    })
];

/**
 * `isStructural` adds edits of the structure. With `isShared`, people change
 * each other’s fields and cancel edits: then each window notes in `seen`
 * which values each field had, and `authors` who made them.
 */
function play(seed, { isStructural = false, isShared = false }) {
    const { below, chance } = random(seed);
    const count = 2 + below(2);
    const first = openWindow('W0', null, 100);
    const people = [first];
    const state = first.engine.encodeDocumentSet();
    while (people.length < count)
        people.push(
            openWindow(
                `W${people.length}`,
                state,
                100 + people.length * (chance(0.5) ? 100 : -30)
            )
        );
    people.forEach(useFont);
    // The room: one order for everybody, each as far as they have read it.
    const room = [];
    const read = new Map(people.map((win) => [win, 0]));
    const send = (win) =>
        room.push(...win.out.splice(0).map((packet) => ({ win, packet })));
    const documentIds = first.engine
        .encodeDocumentSet()
        .map(({ documentId }) => documentId);
    const take = (win, upTo) => {
        const at = read.get(win);
        read.set(win, upTo);
        const news = room.slice(at, upTo).filter((item) => item.win !== win);
        if (!news.length) return;
        if (isStructural && upTo === room.length && chance(0.3)) {
            // All at once, as after a reconnect. It says no more than which
            // glyphs changed, so undo in them would be refused.
            const copy = openWindow('room', state);
            receive(
                copy,
                room.map(({ packet }) => packet)
            );
            use(win);
            for (const id of documentIds)
                win.engine.applyDocumentCatchUp(
                    id,
                    copy.engine.encodeDocumentState(id)
                );
        } else
            receive(
                win,
                news.map(({ packet }) => packet)
            );
    };
    const start = document(first);
    const expected = people.map(() => new Map());
    const items = people.map(() => 0);
    let value = 1000;

    const authors = new Map();
    const look = (win) => {
        win.seen ??= new Map();
        for (const [name, now] of allValues(win)) {
            const values = win.seen.get(name) ?? [];
            if (values.at(-1) !== now) values.push(now);
            win.seen.set(name, values);
        }
    };
    const change = (font, who, held, index = below(FIELDS.length)) => {
        const owner = isShared ? below(3) : who;
        const at = isShared ? `${index} ${owner}` : index;
        const field = FIELDS[index](owner);
        // Half the time by the object it got before it waited.
        const target = (chance(0.5) && held.get(at)) || field.get(font);
        held.set(at, target);
        value += 1;
        target[field.key] = value;
        authors.set(value, who);
        expected[who].set(at, value);
    };
    const structure = (win) =>
        edit(win, (d) => {
            const kind = below(4);
            if (kind === 0) path(d, 'p').insertNode(0, 5, 6, 'Line');
            else if (kind === 1) path(d, 'q').insertNode(0, 7, 8, 'Line');
            else if (kind === 2) d.moveShapes([0], 'forward');
            else d.addAnchor(value, 1, `x${value}`);
        });

    for (let step = 0; step < 60; step += 1) {
        const who = below(count);
        const win = people[who];
        win.scripts ??= [];
        const [script] = win.scripts;
        const action = below(10);
        if (action < 2 && win.scripts.length < 2 && !win.isEditing) {
            win.scripts.push(startScript(win));
            win.scripts.at(-1).held = new Map();
            win.hasWritten ??= false;
        } else if (action < 6) {
            if (script) {
                const one = win.scripts[below(win.scripts.length)];
                one.run((font) => change(font, who, one.held));
                win.hasWritten = true;
            } else if (win.isEditing) {
                use(win);
                change(win.model, who, new Map(), win.field);
                win.hasWritten = true;
            } else if (isStructural && chance(0.5)) structure(win);
            else {
                use(win);
                win.engine.beginTransaction('edit', null, {
                    compileChangeSource: 'keyboard-outline',
                    compileEditType: null
                });
                win.isEditing = true;
                // The editor edits one glyph at a time.
                win.field = below(FIELDS.length);
                win.hasWritten = false;
            }
        } else if (action < 8) {
            const at = read.get(win);
            if (at < room.length) take(win, at + 1 + below(room.length - at));
        } else close(win, who);
        send(win);
        if (isShared) look(win);
    }
    function close(win, who) {
        const isLast = win.isEditing || win.scripts?.length === 1;
        if (win.isEditing) {
            use(win);
            if (isShared && chance(0.4)) {
                look(win);
                onlyOwnGoes(win, who, authors, () =>
                    win.engine.abortTransaction({
                        restoreModel: true,
                        glyphNames: ['A', 'b']
                    })
                );
                expect(clone(win.engine.getDocView())).toEqual(document(win));
            } else win.engine.endTransaction();
            win.isEditing = false;
        } else if (win.scripts?.length)
            win.scripts.splice(below(win.scripts.length), 1)[0].end();
        if (!isLast) return;
        if (win.hasWritten) items[who] += 1;
        win.hasWritten = false;
    }
    const settle = () => {
        people.forEach(send);
        for (const win of people) take(win, room.length);
        if (isShared) people.forEach(look);
        // Nobody answers what they took.
        for (const win of people) expect(win.out).toEqual([]);
    };
    for (const [who, win] of people.entries()) {
        while (win.isEditing || win.scripts?.length) close(win, who);
        send(win);
    }
    settle();
    return { people, start, expected, items, settle, authors };
}

/** What each person’s fields are in a window. */
const valuesIn = (win, who) => {
    use(win);
    return FIELDS.map((field) => {
        const { get, key } = field(who);
        return get(win.model)[key];
    });
};
function allValues(win) {
    return FIELDS.flatMap((_field, at) =>
        [0, 1, 2].map((owner) => [`${at} ${owner}`, valuesIn(win, owner)[at]])
    );
}
/** `takeBack` changes no value but `who`’s, and to none from before another’s. */
function onlyOwnGoes(win, who, authors, takeBack) {
    const before = new Map(allValues(win));
    takeBack();
    for (const [name, now] of allValues(win)) {
        const was = before.get(name);
        if (now === was) continue;
        const values = win.seen.get(name);
        const since = values.slice(values.lastIndexOf(now) + 1);
        expect([name, was, now, since.map((v) => authors.get(v))]).toEqual([
            name,
            was,
            now,
            since.map(() => who)
        ]);
        values.push(now);
    }
}
function agree(people) {
    const json = document(people[0]);
    for (const win of people) {
        expect(document(win)).toEqual(json);
        expect(clone(win.engine.getDocView())).toEqual(json);
    }
    return json;
}
function holdsEveryValue(people, expected) {
    for (const [who, own] of expected.entries())
        for (const win of people)
            for (const [at, value] of own)
                expect([who, at, valuesIn(win, who)[at]]).toEqual([
                    who,
                    at,
                    value
                ]);
}

test.each(seeds)('seed %i: values, and undo of one’s own', (seed) => {
    const { people, start, expected, items, settle } = play(seed, {
        isStructural: false
    });
    agree(people);
    holdsEveryValue(people, expected);
    for (const [who, win] of people.entries()) {
        const own = win.engine
            .getChangeLog()
            .filter(({ historyAction }) => historyAction === 'change');
        expect(
            new Set(own.map(({ historyItemId }) => historyItemId)).size
        ).toBe(items[who]);
        use(win);
        for (;;) {
            const item = buildHistoryStackItems(win.engine.getChangeLog())
                .filter(({ isActive }) => isActive)
                .at(-1);
            if (!item) break;
            expect(
                win.engine._replayHistoryAction(
                    'undo',
                    ...[undefined, null, null, null],
                    item.id
                )
            ).not.toBeNull();
        }
        expect(win.problems).toEqual([]);
        settle();
        expected[who].clear();
        agree(people);
        holdsEveryValue(people, expected);
    }
    expect(agree(people)).toEqual(start);
});

test.each(seeds)('seed %i: values, with structural edits between', (seed) => {
    const { people, expected } = play(seed, { isStructural: true });
    agree(people);
    holdsEveryValue(people, expected);
});

test.each(seeds)('seed %i: people who change the same values', (seed) => {
    const { people, settle, authors } = play(seed, { isShared: true });
    agree(people);
    for (const [who, win] of people.entries()) {
        const items = buildHistoryStackItems(win.engine.getChangeLog());
        for (const { id } of items.reverse()) {
            use(win);
            const before = document(win);
            let result = null;
            onlyOwnGoes(win, who, authors, () => {
                result = win.engine._replayHistoryAction(
                    'undo',
                    ...[undefined, null, null, null],
                    id
                );
            });
            if (!result) expect(document(win)).toEqual(before);
        }
        settle();
        agree(people);
    }
});

// The stations’ drawings share the ids of their points.
test.each(seeds)(
    'seed %i: a script that edits two stations of a glyph',
    (seed) => {
        const { below, chance } = random(seed);
        const [a, b] = openPair(chance(0.5));
        const start = document(a);
        const script = startScript(a);
        // Two edits of one point, which meet more often than by chance.
        const pair = ['moveOtherPoint', 'deleteOtherNode'];
        for (let count = 2 + below(5); count > 0; count -= 1) {
            const names = chance(0.4) ? pair : Object.keys(EDITS);
            const { apply } = EDITS[names[below(names.length)]];
            const station = chance(0.5) ? 'M1' : 'M2';
            script.run(() => {
                // What an edit needs can be gone by now.
                try {
                    apply(drawingOf(a, station));
                } catch {}
            });
            if (!chance(0.25)) continue;
            edit(b, (d) => {
                d.width += 1;
            });
            deliver(b, a);
        }
        const written = clone(a.engine.getDocView());
        const { width } = drawingOf(a);
        script.end();
        expect(document(a)).toEqual(written);
        const expectAll = (json) => {
            deliver(a, b);
            for (const win of [a, b]) expect(document(win)).toEqual(json);
            expect(clone(a.engine.getDocView())).toEqual(json);
        };
        expectAll(written);
        use(a);
        expect(a.engine.undo()).not.toBeNull();
        start.glyphs.find(({ name }) => name === 'A').layers[0].width = width;
        expectAll(start);
        use(a);
        expect(a.engine.redo()).not.toBeNull();
        expectAll(written);
    }
);
