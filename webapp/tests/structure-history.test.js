// What the watch for lost structural edits remembers: every structure as it
// was, kept as its difference from the one it was written over.
const { StructureHistory } = require('../js/structural-edit-watch.ts');
const { makeSeededRandom } = require('./helpers/seeded-random');

const DOC = 'glyph:a';

/** Structures of one drawing, each written over an earlier one. */
function writeMany(random, count) {
    const pick = (list) => list[Math.floor(random() * list.length)];
    const id = () =>
        Array.from({ length: 36 }, () => pick('0123456789abcdef')).join('');
    const written = [];
    for (let clock = 0; clock < count; clock += 1) {
        const base = written.length && random() > 0.05 ? pick(written) : null;
        const nodes = base ? [...base.nodes] : Array.from({ length: 30 }, id);
        const at = Math.floor(random() * (nodes.length + 1));
        const kind = pick(['add', 'remove', 'replace', 'none', 'reverse']);
        if (kind === 'add') nodes.splice(at, 0, `${id()}“🅰\ud83c`);
        if (kind === 'remove') nodes.splice(at, 1 + at);
        if (kind === 'replace') nodes[at] = id();
        if (kind === 'reverse') nodes.reverse();
        const structure = pick([
            JSON.stringify({ v: 2, g: clock, nodes }),
            JSON.stringify({ v: 2, g: clock, nodes }),
            JSON.stringify({ nodes }),
            nodes.join(''),
            ''
        ]);
        written.push({ item: [7, clock], base, nodes, structure });
    }
    return written;
}

const remember = (history, { item, base, structure }) =>
    history.remember(DOC, item, structure, base?.item ?? null);

test('every structure comes back as it was', () => {
    for (let seed = 1; seed <= 40; seed += 1) {
        const history = new StructureHistory();
        const written = writeMany(makeSeededRandom(seed), 120);
        written.forEach((entry) => remember(history, entry));
        for (const { item, structure } of written)
            expect(history.get(DOC, item)).toBe(structure);
        expect(history.get('glyph:b', [7, 0])).toBeUndefined();
        expect(history.get(DOC, null)).toBeUndefined();
    }
});

test('the oldest go first, and those kept still come back', () => {
    const history = new StructureHistory();
    const start = 'x'.repeat(100000);
    const entries = Array.from({ length: 1200 }, (_, clock) => ({
        item: [1, clock],
        base: clock ? { item: [1, clock - 1] } : null,
        structure: `{"v":2,"g":${clock},"s":"${start}${clock}"}`
    }));
    entries.forEach((entry) => remember(history, entry));
    const kept = entries.filter(({ item }) => history.has(DOC, item));
    expect(kept.length).toBeGreaterThan(600);
    expect(kept.length).toBeLessThan(entries.length);
    expect(entries.slice(-kept.length)).toEqual(kept);
    for (const { item, structure } of kept)
        expect(history.get(DOC, item)).toBe(structure);
});

test('small edits of a drawing take little memory', () => {
    const history = new StructureHistory();
    const nodes = Array.from(
        { length: 100 },
        (_, n) => `node-${n}-${'x'.repeat(30)}`
    );
    let whole = 0;
    for (let clock = 0; clock < 200; clock += 1) {
        nodes.splice((clock * 37) % 100, 0, `new-${clock}-${'y'.repeat(30)}`);
        const structure = JSON.stringify({ v: 2, g: clock, nodes });
        whole += structure.length;
        history.remember(DOC, [1, clock], structure, [1, clock - 1]);
    }
    expect(history._characters).toBeLessThan(whole / 8);
});
