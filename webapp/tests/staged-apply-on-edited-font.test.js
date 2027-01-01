/**
 * The Assistant works on a copy while the owner goes on with the font. Apply
 * adds the Assistant’s changes to what the font is by then: the owner’s edits
 * stay, except the values both changed, and those only once the owner agreed.
 * One undo brings back the owner’s font, not the copy the work started from.
 */
import { isDeepEqual } from '../js/babelfont-model';
import { Font } from '../js/babelfont-model';
import { getRustDocHandle } from '../js/rust-doc-store';
import {
    LAYOUTS,
    applyStaged,
    canonical,
    clone,
    distinctChangesOf,
    firstDifference,
    follower,
    modelOf,
    notStored,
    open,
    restartIds,
    runScript,
    stage,
    stored
} from './helpers/applied-changes';
import { makeFontWithEverything } from './helpers/font-with-everything';

const byId = (list, id) => list.find((item) => item.id === id);
const glyphOf = (font, name) => font.glyphs.find((g) => g.name === name);
const newGlyph = (id, name, width, codepoint) => ({
    id,
    name,
    category: 'Base',
    codepoints: [codepoint],
    exported: true,
    layers: ['m1', 'm2'].map((station) => ({
        id: `${id}-${station}`,
        width,
        master: { type: 'DefaultForMaster', master: station },
        shapes: [],
        anchors: [],
        guides: []
    }))
});

/** Work staged on the font, then `owner` edits it, then Apply. */
function applyAfter(layout, work, owner, allowOverwrite = false) {
    const engine = open(makeFontWithEverything(), layout);
    const peer = follower(engine);
    const next = clone(engine._docView());
    work(next);
    const diff = stage(engine, next);
    const live = clone(engine._docView());
    owner(live);
    runScript(engine, live);
    const ownersFont = stored(engine);
    const refused = applyStaged(engine, diff);
    if (!refused.applied)
        expect(firstDifference(modelOf(engine), ownersFont)).toBeNull();
    const result =
        refused.applied || !allowOverwrite
            ? refused
            : applyStaged(engine, diff, true);
    const font = stored(engine);
    const problems = [
        firstDifference(modelOf(engine), font),
        firstDifference(modelOf(peer), font)
    ];
    if (firstDifference(font, ownersFont)) {
        engine.undo();
        problems.push(
            firstDifference(stored(engine), ownersFont),
            firstDifference(modelOf(engine), ownersFont)
        );
        engine.redo();
        problems.push(firstDifference(stored(engine), font));
    }
    engine.destroy();
    peer.destroy();
    return {
        result,
        conflicts: refused.conflicts.map(({ path }) => path),
        font,
        ownersFont,
        problems: problems.filter((problem) => problem !== null)
    };
}

/** Edits an owner makes; each with the lists it changes. */
const OWNER_EDITS = {
    'a new first station': (font) => {
        font.masters.unshift({
            ...clone(font.masters[0]),
            id: 'm0',
            location: { wght: 50, wdth: 100 },
            kerning: { 'A:V': -33 }
        });
    },
    'kerning and metrics of a station': (font) => {
        font.masters[0].kerning['V:V'] = 7;
        font.masters[0].metrics.XHeight = 500;
    },
    'a new first feature': (font) => {
        font.features.features.unshift(['aalt', { code: 'feature all;' }]);
    },
    'a glyph’s new name': (font) => {
        glyphOf(font, 'A').name = 'A.owner';
    },
    'a new glyph': (font) => {
        font.glyphs.splice(1, 0, newGlyph('glyph-own', 'Own', 640, 79));
    },
    'another instance': (font) => {
        font.instances.unshift({ ...clone(font.instances[0]), id: 'i0' });
    }
};

afterEach(() => expect(notStored).toEqual([]));

describe.each(Object.keys(LAYOUTS))('%s', (layoutName) => {
    const layout = LAYOUTS[layoutName];

    test('every change of a font merges with the owner’s other edits', () => {
        const sample = open(makeFontWithEverything(), null);
        const changes = distinctChangesOf(sample._docView());
        sample.destroy();
        const owners = Object.entries(OWNER_EDITS);
        const failures = [];
        changes.forEach(({ what, change }, index) => {
            const [ownerWhat, owner] = owners[index % owners.length];
            restartIds();
            const { font, conflicts, problems } = applyAfter(
                layout,
                change,
                owner,
                true
            );
            // A change of a whole list meets the owner’s item in it: what
            // that gives has its own tests.
            const isOfList =
                /^(remove|insert|reorder|empty|delete)/.test(what) &&
                /^(masters|instances|glyphs|features(\.features)?)$/.test(
                    what.split(' ').pop()
                );
            if (!conflicts.length && !isOfList) {
                const expected = clone(makeFontWithEverything());
                restartIds();
                owner(expected);
                change(expected);
                const found = firstDifference(font, canonical(expected));
                if (found) problems.push(found);
            }
            if (conflicts.length) problems.push(`conflict ${conflicts}`);
            if (problems.length)
                failures.push([`${what} / ${ownerWhat}`, ...problems]);
        });
        expect(failures).toEqual([]);
    }, 120000);

    test('kerning of an existing station arrives', () => {
        const { font, problems } = applyAfter(
            layout,
            (font) => {
                font.masters[0].kerning['A:V'] = -33;
                font.masters[0].kerning['V:V'] = 12;
                delete font.masters[1].kerning_rtl['V:A'];
            },
            (font) => void (font.masters[0].kerning['V:A'] = -71)
        );
        expect(problems).toEqual([]);
        expect(font.masters[0].kerning).toMatchObject({
            'A:V': -33,
            'V:V': 12,
            'V:A': -71
        });
        expect(font.masters[1].kerning_rtl).toEqual({ 'A:V': -12 });
    });

    test('a whole table of kerning arrives, and goes again with undo', () => {
        const pairs = (value) =>
            Object.fromEntries(
                Array.from({ length: 20000 }, (_, index) => [
                    `g${index % 200}:h${Math.floor(index / 200)}`,
                    value(index)
                ])
            );
        const { conflicts, font, ownersFont, problems } = applyAfter(
            layout,
            (font) =>
                void (font.masters[0].kerning = pairs((index) => index + 1)),
            (font) => void (font.masters[1].kerning['V:A'] = -71)
        );
        expect(conflicts).toEqual([]);
        expect(Object.keys(font.masters[0].kerning)).toHaveLength(20000);
        expect(font.masters[1].kerning['V:A']).toBe(-71);
        expect(ownersFont.masters[0].kerning['A:V']).toBe(-80);
        expect(problems).toEqual([]);
    });

    test('an overwritten outline is the Assistant’s, and undo gives back the owner’s', () => {
        const nodes = (font) =>
            byId(glyphOf(font, 'A').layers, 'A-m1').shapes[0].nodes;
        const { result, conflicts, font, ownersFont, problems } = applyAfter(
            layout,
            (font) => void (nodes(font)[1].x = 111),
            (font) => void (nodes(font)[3].x = 333),
            true
        );
        expect(conflicts).toEqual(['glyphs.A.layers.A-m1.shapes']);
        expect(result.applied).toBe(true);
        expect(nodes(font).map(({ x }) => x)).toEqual([0, 111, 200, 300]);
        expect(nodes(ownersFont).map(({ x }) => x)).toEqual([0, 100, 200, 333]);
        expect(problems).toEqual([]);
    });

    test('an overwritten value goes back to the owner’s with undo', () => {
        const width = (font) => byId(glyphOf(font, 'A').layers, 'A-m1');
        const { conflicts, font, ownersFont, problems } = applyAfter(
            layout,
            (font) => void (width(font).width = 600),
            (font) => void (width(font).width = 550),
            true
        );
        expect(conflicts).toEqual(['glyphs.A.layers.A-m1.width']);
        expect(width(font).width).toBe(600);
        expect(width(ownersFont).width).toBe(550);
        expect(problems).toEqual([]);
    });

    test('a station the owner added stays, with its kerning', () => {
        const { conflicts, font, problems } = applyAfter(
            layout,
            (font) => void (font.masters[0].metrics.Ascender = 777),
            OWNER_EDITS['a new first station']
        );
        expect(conflicts).toEqual([]);
        expect(font.masters.map(({ id }) => id)).toEqual(['m0', 'm1', 'm2']);
        expect(font.masters[0].kerning).toEqual({ 'A:V': -33 });
        expect(font.masters[1].metrics.Ascender).toBe(777);
        expect(problems).toEqual([]);
    });

    test('a new station with its drawings is no conflict', () => {
        const { conflicts, font, problems } = applyAfter(
            layout,
            (font) => {
                font.masters.push({
                    ...clone(font.masters[0]),
                    id: 'm3',
                    kerning: { 'A:V': -5 }
                });
                for (const glyph of font.glyphs)
                    glyph.layers.push({
                        ...clone(glyph.layers[0]),
                        id: `${glyph.name}-m3`,
                        master: { type: 'DefaultForMaster', master: 'm3' }
                    });
            },
            (font) => void (glyphOf(font, 'V').layers[0].width = 555)
        );
        expect(conflicts).toEqual([]);
        expect(byId(font.masters, 'm3').kerning).toEqual({ 'A:V': -5 });
        expect(
            font.glyphs.every((g) => g.layers.at(-1).id.endsWith('-m3'))
        ).toBe(true);
        expect(glyphOf(font, 'V').layers[0].width).toBe(555);
        expect(problems).toEqual([]);
    });

    test('feature code goes to its feature, wherever that is by now', () => {
        const { conflicts, font, problems } = applyAfter(
            layout,
            (font) => void (font.features.features[2][1].code = 'sub A by A;'),
            OWNER_EDITS['a new first feature']
        );
        expect(conflicts).toEqual([]);
        expect(
            font.features.features.map(([tag, { code }]) => [tag, code])
        ).toEqual([
            ['aalt', 'feature all;'],
            ['liga', 'sub A by V;'],
            ['ss01', 'sub V by A;'],
            ['ss01', 'sub A by A;']
        ]);
        expect(problems).toEqual([]);
    });

    test('both add members to a kerning group', () => {
        const { conflicts, font, problems } = applyAfter(
            layout,
            (font) => void font.first_kern_groups.Round.push('a.alt'),
            (font) => void font.first_kern_groups.Round.push('Own')
        );
        expect(conflicts).toEqual([]);
        expect(font.first_kern_groups.Round).toEqual([
            'A',
            'Own',
            'V',
            'a.alt'
        ]);
        expect(problems).toEqual([]);
    });

    test('both add a glyph of the same name: the Assistant’s drawing in the owner’s glyph', () => {
        const { conflicts, font, problems } = applyAfter(
            layout,
            (font) => void font.glyphs.push(newGlyph('glyph-T', 'C', 700, 67)),
            (font) => void font.glyphs.push(newGlyph('glyph-L', 'C', 650, 67)),
            true
        );
        expect(conflicts).toEqual(['glyphs.C']);
        expect(font.glyphs.filter(({ name }) => name === 'C')).toHaveLength(1);
        expect(glyphOf(font, 'C')).toMatchObject({
            id: 'glyph-L',
            layers: [{ width: 700 }, { width: 700 }]
        });
        expect(problems).toEqual([]);
    });

    test('a glyph the owner deleted stays deleted, and that is reported', () => {
        const { conflicts, font, problems } = applyAfter(
            layout,
            (font) => void (glyphOf(font, 'A').layers[0].width = 600),
            (font) => void font.glyphs.shift(),
            true
        );
        expect(conflicts).toEqual(['glyphs.A.layers.A-m1.width']);
        expect(glyphOf(font, 'A')).toBeUndefined();
        expect(problems).toEqual([]);
    });

    test('the font finds its glyphs under their new names', () => {
        const engine = open(makeFontWithEverything(), layout);
        const model = new Font(engine._docView());
        const { fontManager } = window;
        window.fontManager = {
            ...fontManager,
            currentFont: { fontModel: model }
        };
        const found = () =>
            ['A', 'A.new', 'V'].map((name) => model.findGlyph(name)?.name);
        try {
            expect(found()).toEqual(['A', undefined, 'V']);
            const next = clone(engine._docView());
            next.glyphs.splice(1, 1);
            next.glyphs[0].name = 'A.new';
            applyStaged(engine, stage(engine, next));
            expect(found()).toEqual([undefined, 'A.new', undefined]);
            engine.undo();
            expect(found()).toEqual(['A', undefined, 'V']);
        } finally {
            window.fontManager = fontManager;
            engine.destroy();
        }
    });

    test('a deletion finds the glyph under the owner’s name for it', () => {
        const { conflicts, font, problems } = applyAfter(
            layout,
            (font) => void font.glyphs.shift(),
            (font) => {
                glyphOf(font, 'A').name = 'Z';
                glyphOf(font, 'V').name = 'A';
            },
            true
        );
        expect(conflicts).toEqual(['glyphs.A']);
        expect(font.glyphs.map(({ id, name }) => [id, name])).toEqual([
            ['glyph-V', 'A'],
            ['glyph-a.alt', 'a.alt']
        ]);
        expect(problems).toEqual([]);
    });

    describe('renamed glyphs', () => {
        const rename = (names) => (font) => {
            const model = new Font(clone(font));
            model._trackChanges = false;
            model.renameGlyphs(new Map(Object.entries(names)));
            const next = clone(model._doc());
            for (const key of Object.keys(font)) delete font[key];
            Object.assign(font, next);
        };
        const names = (font) =>
            font.glyphs.map(({ id, name, layers }) => [
                id,
                name,
                layers.length
            ]);

        test.each([
            ['one', { A: 'A.new' }, ['A.new', 'V', 'a.alt']],
            ['two that swap names', { A: 'V', V: 'A' }, ['V', 'A', 'a.alt']],
            ['a chain', { A: 'V', V: 'W' }, ['V', 'W', 'a.alt']]
        ])('%s, with everything that refers to it', (_, map, expected) => {
            for (const isScript of [false, true]) {
                const engine = open(makeFontWithEverything(), layout);
                const peer = follower(engine);
                const before = stored(engine);
                const next = clone(engine._docView());
                rename(map)(next);
                glyphOf(next, expected[0]).layers[0].width = 612;
                if (isScript) runScript(engine, next);
                else
                    expect(
                        applyStaged(engine, stage(engine, next))
                    ).toMatchObject({ applied: true, conflicts: [] });
                const wanted = canonical(next);
                expect(names(stored(engine))).toEqual([
                    ['glyph-A', expected[0], 4],
                    ['glyph-V', expected[1], 2],
                    ['glyph-a.alt', expected[2], 2]
                ]);
                for (const font of [
                    stored(engine),
                    modelOf(engine),
                    modelOf(peer)
                ])
                    expect(firstDifference(font, wanted)).toBeNull();
                engine.undo();
                expect(firstDifference(stored(engine), before)).toBeNull();
                expect(firstDifference(modelOf(engine), before)).toBeNull();
                engine.redo();
                expect(firstDifference(stored(engine), wanted)).toBeNull();
                engine.destroy();
                peer.destroy();
            }
        });

        test('what the owner made with the old name follows', () => {
            const { conflicts, font, problems } = applyAfter(
                layout,
                rename({ A: 'A.new' }),
                (font) => {
                    const glyph = newGlyph('glyph-own', 'Own', 640, 79);
                    glyph.layers[0].shapes = [{ id: 'own-c', reference: 'A' }];
                    font.glyphs.push(glyph);
                    font.masters[0].kerning['A:Own'] = -9;
                    font.second_kern_groups.Mine = ['A'];
                }
            );
            expect(conflicts).toEqual([]);
            expect(glyphOf(font, 'Own').layers[0].shapes[0].reference).toBe(
                'A.new'
            );
            expect(font.masters[0].kerning['A.new:Own']).toBe(-9);
            expect(font.masters[0].kerning['A:Own']).toBeUndefined();
            expect(font.second_kern_groups.Mine).toEqual(['A.new']);
            expect(problems).toEqual([]);
        });

        test('keeps what the owner changed in the glyph', () => {
            const { conflicts, font, problems } = applyAfter(
                layout,
                rename({ A: 'A.new' }),
                (font) => void (glyphOf(font, 'A').layers[1].width = 555)
            );
            expect(conflicts).toEqual([]);
            expect(glyphOf(font, 'A.new').layers[1].width).toBe(555);
            expect(problems).toEqual([]);
        });

        test('a name that became free in the same script', () => {
            const engine = open(makeFontWithEverything(), layout);
            const next = clone(engine._docView());
            next.glyphs.splice(1, 1);
            glyphOf(next, 'A').name = 'V';
            glyphOf(next, 'a.alt').layers.forEach((d) => (d.shapes = []));
            runScript(engine, next);
            expect(names(stored(engine))).toEqual([
                ['glyph-A', 'V', 4],
                ['glyph-a.alt', 'a.alt', 2]
            ]);
            expect(firstDifference(modelOf(engine), stored(engine))).toBeNull();
            engine.undo();
            expect(names(stored(engine)).map(([, name]) => name)).toEqual([
                'A',
                'V',
                'a.alt'
            ]);
            engine.destroy();
        });

        test('a glyph deleted and made again goes on in its document', () => {
            const engine = open(makeFontWithEverything(), layout);
            const before = stored(engine);
            const next = clone(engine._docView());
            next.glyphs[1] = newGlyph('glyph-again', 'V', 321, 86);
            runScript(engine, next);
            expect(glyphOf(stored(engine), 'V')).toMatchObject({
                id: 'glyph-V',
                layers: [{ width: 321 }, { width: 321 }]
            });
            expect(firstDifference(modelOf(engine), stored(engine))).toBeNull();
            engine.undo();
            expect(firstDifference(stored(engine), before)).toBeNull();
            engine.destroy();
        });
    });

    test('an Apply that can’t be recorded leaves the owner’s font as it was', () => {
        const engine = open(makeFontWithEverything(), layout);
        const next = clone(engine._docView());
        next.glyphs[0].layers[0].width = 600;
        next.masters[0].kerning['A:V'] = -1;
        const diff = stage(engine, next);
        engine._docView().glyphs[0].layers[0].width = 550;
        const before = modelOf(engine);
        const bridge = {
            applySyntheticChangeSet: () => {
                throw new Error('read-only');
            }
        };
        const { applyFontDiffToLiveFont } = jest.requireActual(
            '../js/font-diff/font-diff-apply'
        );
        expect(() =>
            applyFontDiffToLiveFont(diff, {
                label: 'Apply',
                liveHandle: getRustDocHandle(engine._docView()),
                bridge,
                allowOverwriteConflicts: true
            })
        ).toThrow('read-only');
        expect(firstDifference(modelOf(engine), before)).toBeNull();
        engine.destroy();
    });

    /** Glyphs that came, went, moved and changed names in one step. */
    describe('glyphs that take each other’s names', () => {
        const step = (names) => (font) => {
            const { glyphs } = font;
            font.glyphs = names.map((entry, index) => {
                const [name, was] = entry.split('=');
                return was
                    ? { ...clone(glyphOf({ glyphs }, was)), name }
                    : newGlyph(
                          `glyph-new-${index}`,
                          name,
                          300 + index,
                          1000 + index
                      );
            });
        };
        const large = () => {
            const font = makeFontWithEverything();
            font.glyphs = ['A', 'B', 'C', 'D', 'E'].map((name, index) =>
                newGlyph(`g${name}`, name, 100 + index, 65 + index)
            );
            for (const station of font.masters) {
                station.kerning = {};
                station.kerning_rtl = {};
            }
            font.first_kern_groups = font.second_kern_groups = {};
            return font;
        };
        const seen = (font) =>
            font.glyphs.map(({ name, layers }) => [name, layers[0]?.width]);

        test.each([
            ['a new glyph under a freed name', 'H=A B=B C=C D=D E=E A'],
            ['a new glyph inside a chain', 'B=A C=B A D=D E=E'],
            ['a new glyph in a swap of three', 'B=A A C=C D=B E=E'],
            ['a renamed glyph under a deleted name', 'E=C A=A B=B D=D'],
            ['a swap beside a deletion and a move', 'B=B D=A A=D E=E'],
            ['a glyph made again at the end', 'A=A C=C D=D E=E B'],
            ['a glyph made again and another renamed', 'F=A B C=C D=D E=E'],
            ['a renamed glyph under a remade one’s name', 'B=A A C=C D=D E=E'],
            ['all new', 'A B C D E'],
            ['the other way round', 'E=E D=D C=C B=B A=A']
        ])('%s', (_, names) => {
            const next = step(names.split(' '));
            for (const route of ['script', 'Apply']) {
                const engine = open(large(), layout);
                const peer = follower(engine);
                const before = seen(stored(engine));
                const font = clone(engine._docView());
                next(font);
                const wanted = seen(font);
                if (route === 'script') runScript(engine, font);
                else
                    expect(
                        applyStaged(engine, stage(engine, font))
                    ).toMatchObject({
                        applied: true,
                        conflicts: []
                    });
                const all = () =>
                    [
                        stored(engine),
                        modelOf(engine),
                        modelOf(peer),
                        stored(peer)
                    ].map(seen);
                const ids = (font) => font.glyphs.map(({ id }) => id);
                expect([route, ...all()]).toEqual([
                    route,
                    wanted,
                    wanted,
                    wanted,
                    wanted
                ]);
                expect(ids(modelOf(engine))).toEqual(ids(stored(engine)));
                expect(new Set(ids(stored(engine))).size).toBe(wanted.length);
                engine.undo();
                expect([route, ...all()]).toEqual([
                    route,
                    before,
                    before,
                    before,
                    before
                ]);
                engine.redo();
                expect([route, ...all()]).toEqual([
                    route,
                    wanted,
                    wanted,
                    wanted,
                    wanted
                ]);
                engine.destroy();
                peer.destroy();
            }
        });

        test.each([
            ['script', runScript],
            [
                'Apply',
                (engine, font) => applyStaged(engine, stage(engine, font))
            ]
        ])('a %s that swaps the names and places of two', (_name, run) => {
            const engine = open(large(), layout);
            const font = clone(engine._docView());
            step(['A=B', 'B=A', 'C=C', 'D=D', 'E=E'])(font);
            run(engine, font);
            expect(seen(stored(engine))).toEqual(seen(font));
            expect(seen(modelOf(engine))).toEqual(seen(font));
            engine.destroy();
        });

        test('any mix of them', () => {
            let seed = 20270101;
            const random = (below) => {
                seed = (seed * 48271) % 2147483647;
                return seed % below;
            };
            let shuffleSeed = 7;
            const shuffle = (below) => {
                shuffleSeed = (shuffleSeed * 48271) % 2147483647;
                return shuffleSeed % below;
            };
            const pick = (list) => list.splice(random(list.length), 1)[0];
            for (let round = 0; round < 60; round += 1) {
                const engine = open(large(), layout);
                const peers = [
                    follower(engine),
                    follower(engine, { random: shuffle }),
                    follower(engine, { random: shuffle, to: 'collaborator' })
                ];
                const history = [seen(stored(engine))];
                const steps = [];
                for (let edit = 0; edit < 2; edit += 1) {
                    const names = [...'ABCDEFGH'];
                    const old = history[edit].map(([name]) => name);
                    const count = 1 + random(7);
                    const entries = Array.from({ length: count }, () =>
                        old.length && random(3)
                            ? `${pick(names)}=${pick(old)}`
                            : pick(names)
                    );
                    steps.push(entries.join(' '));
                    const font = clone(engine._docView());
                    step(entries)(font);
                    // Ids of their own in each edit.
                    for (const glyph of font.glyphs)
                        glyph.id = glyph.id.replace(/new-/, `new${edit}-`);
                    if (random(2)) runScript(engine, font);
                    else applyStaged(engine, stage(engine, font));
                    history.push(seen(font));
                    const at = `round ${round}: ${steps.join(' | ')}`;
                    for (const reader of [
                        stored(engine),
                        modelOf(engine),
                        ...peers.map(modelOf)
                    ])
                        expect([at, seen(reader)]).toEqual([
                            at,
                            history[edit + 1]
                        ]);
                }
                // An edit that changes nothing leaves nothing to undo.
                const isNoEdit = history.some(
                    (names, index) =>
                        index && isDeepEqual(names, history[index - 1])
                );
                const at = `round ${round}: ${steps.join(' | ')}`;
                for (const [action, index] of [
                    ['undo', 1],
                    ['undo', 0],
                    ['redo', 1],
                    ['redo', 2]
                ].filter(() => !isNoEdit)) {
                    engine[action]();
                    for (const reader of [
                        stored(engine),
                        modelOf(engine),
                        ...peers.map(modelOf)
                    ])
                        expect([at, action, index, seen(reader)]).toEqual([
                            at,
                            action,
                            index,
                            history[index]
                        ]);
                }
                engine.destroy();
                for (const peer of peers) peer.destroy();
            }
        }, 180000);

        test('a copy made with the id of its original is a glyph of its own', () => {
            const engine = open(large(), layout);
            const font = clone(engine._docView());
            font.glyphs.push({ ...clone(font.glyphs[3]), name: 'D.alt' });
            runScript(engine, font);
            expect(seen(stored(engine))).toEqual(seen(font));
            expect(seen(modelOf(engine))).toEqual(seen(font));
            engine.destroy();
        });

        test('two steps in one edit', () => {
            const engine = open(large(), layout);
            const before = seen(stored(engine));
            engine.beginTransaction('Two scripts', null, {
                compileChangeSource: 'python',
                compileEditType: null
            });
            const edit = (change) => {
                const font = clone(engine._docView());
                change(font);
                runScript(engine, font);
            };
            edit((font) => {
                glyphOf(font, 'A').name = 'Y';
                glyphOf(font, 'B').name = 'B.gone';
                font.glyphs.push(newGlyph('g-brief', 'Brief', 10, 2000));
                font.note = 'for a moment';
                font.masters[0].kerning = { 'C:D': 5 };
            });
            edit((font) => {
                glyphOf(font, 'Y').name = 'Z';
                glyphOf(font, 'Brief').name = 'Lasting';
                font.glyphs = font.glyphs.filter(
                    ({ name }) => name !== 'B.gone'
                );
                font.note = 'n';
                font.masters[0].kerning = {};
            });
            engine.endTransaction();
            const wanted = [
                ['Z', 100],
                ['C', 102],
                ['D', 103],
                ['E', 104],
                ['Lasting', 10]
            ];
            expect(seen(modelOf(engine))).toEqual(wanted);
            expect(seen(stored(engine))).toEqual(wanted);
            engine.undo();
            expect(seen(stored(engine))).toEqual(before);
            expect(seen(modelOf(engine))).toEqual(before);
            engine.destroy();
        });
    });
});
