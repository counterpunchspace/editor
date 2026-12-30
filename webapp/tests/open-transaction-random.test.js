/**
 * Random editing by two or three people with edits left open: scripts that
 * wait (one or two at a time, holding objects), and transactions of the
 * editor. Whatever arrives meanwhile, and in whichever way, nobody’s value is
 * lost or taken for somebody else’s, and undo takes back one’s own alone
 * (CT-107). `OPEN_EDIT_SEEDS=from-to` runs other seeds.
 */
const {
    closeWindows,
    clone,
    edit,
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

function play(seed, { isStructural }) {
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

    const change = (font, who, held, at = below(FIELDS.length)) => {
        const field = FIELDS[at](who);
        // Half the time by the object it got before it waited.
        const target = (chance(0.5) && held.get(at)) || field.get(font);
        held.set(at, target);
        value += 1;
        target[field.key] = value;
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
    }
    function close(win, who) {
        const isLast = win.isEditing || win.scripts?.length === 1;
        if (win.isEditing) {
            use(win);
            win.engine.endTransaction();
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
        // Nobody answers what they took.
        for (const win of people) expect(win.out).toEqual([]);
    };
    for (const [who, win] of people.entries()) {
        while (win.isEditing || win.scripts?.length) close(win, who);
        send(win);
    }
    settle();
    return { people, start, expected, items, settle };
}

/** What each person’s fields are in a window. */
const valuesIn = (win, who) => {
    use(win);
    return FIELDS.map((field) => {
        const { get, key } = field(who);
        return get(win.model)[key];
    });
};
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
