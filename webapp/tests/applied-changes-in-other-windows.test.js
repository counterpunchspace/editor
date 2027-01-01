/**
 * A script’s or the Assistant’s step reaches other windows as one packet per
 * document, in any order, while those windows have edits of their own. And a
 * window that has loaded only part of a cloud font can’t see the other glyphs.
 */
import { applyCloudOwnedData } from '../js/filesystem-plugins/cloud-glyph-catalog';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import {
    LAYOUTS,
    applyStaged,
    clone,
    open,
    runScript,
    sendTo,
    stage,
    stored
} from './helpers/applied-changes';

const newGlyph = (name, id, width) => ({
    id,
    name,
    category: 'Base',
    codepoints: [],
    exported: true,
    layers: [
        {
            id: `${id}-m1`,
            width,
            master: { type: 'DefaultForMaster', master: 'm1' },
            shapes: [],
            anchors: [],
            guides: []
        }
    ]
});
const makeFont = (names) => ({
    upm: 1000,
    version: [1, 0],
    names: { family_name: { dflt: 'T' } },
    axes: [],
    instances: [],
    masters: [
        {
            id: 'm1',
            name: { dflt: 'm1' },
            location: {},
            kerning: { 'A:B': -5, 'D:E': -6 }
        }
    ],
    first_kern_groups: {},
    second_kern_groups: {},
    features: { classes: {}, prefixes: {}, features: [] },
    glyphs: [...names].map((name, index) =>
        newGlyph(name, `g${name}`, 100 + index)
    )
});
/** The font a window shows once the packets of a step are in. */
const shownIn = (engine) => {
    engine.settleNames();
    return clone(engine._docView());
};
const seen = (font) =>
    font.glyphs.map(
        ({ name, id, layers }) => `${name}=${id}/${layers?.[0]?.width}`
    );

/** Each changes one or two glyphs, given by their places. */
const STEPS = {
    swap: ({ glyphs }, a, b) => {
        [glyphs[a].name, glyphs[b].name] = [glyphs[b].name, glyphs[a].name];
    },
    rename: ({ glyphs }, a, b, by) => {
        glyphs[a].name += by;
    },
    chain: ({ glyphs }, a, b, by) => {
        glyphs[a].name = glyphs[b].name;
        glyphs[b].name += by;
    },
    remake: ({ glyphs }, a, b, by) => {
        glyphs[a] = newGlyph(glyphs[a].name, `remade-${by}`, 900);
    },
    takeName: (font, a, b) => {
        font.glyphs[b].name = font.glyphs[a].name;
        font.glyphs.splice(a, 1);
    },
    add: ({ glyphs }, a, b, by) => {
        glyphs.splice(a, 0, newGlyph(`New${by}`, `new-${by}`, 800));
    },
    remove: ({ glyphs }, a) => {
        glyphs.splice(a, 1);
    },
    reorder: ({ glyphs }) => {
        glyphs.reverse();
    },
    widen: ({ glyphs }, a) => {
        glyphs[a].layers[0].width += 50;
    }
};
const WITH_NAMES = ['swap', 'rename', 'chain', 'remake', 'takeName'];

describe.each(Object.entries(LAYOUTS))('%s', (_, layout) => {
    test.each([
        ['linked window', false],
        ['linked window', true],
        ['collaborator', false],
        ['collaborator', true]
    ])(
        'a %s that changes other glyphs ends up the same, packets shuffled: %s',
        (who, isShuffled) => {
            let seed = 20270102;
            const random = (below) => {
                seed = (seed * 48271) % 2147483647;
                return seed % below;
            };
            const pick = (list) => list.splice(random(list.length), 1)[0];
            for (let round = 0; round < 120; round += 1) {
                const first = open(makeFont('ABCDEF'), layout);
                const second = new PatchSyncEngine('second');
                second.applyDocumentSetState(first.encodeDocumentSet());
                const packets = new Map([
                    [first, []],
                    [second, []]
                ]);
                for (const [engine, queue] of packets)
                    sendTo(engine, (...packet) => queue.push(packet), who);
                const deliver = (from, to) => {
                    const waiting = packets.get(from).splice(0);
                    while (waiting.length) {
                        // Those of one document stay in order.
                        const [, , , id] =
                            waiting[isShuffled ? random(waiting.length) : 0];
                        const at = waiting.findIndex((p) => p[3] === id);
                        const [packet] = waiting.splice(at, 1);
                        to.applyRemoteUpdate(...packet);
                    }
                };
                const ids = [...'ABCDEF'].map((name) => `g${name}`);
                const said = [`round ${round}`];
                const edit = (engine, kinds, by) => {
                    const font = clone(engine._docView());
                    const kind = kinds[random(kinds.length)];
                    const [a, b] = [pick(ids), pick(ids)].map((id) =>
                        font.glyphs.findIndex((glyph) => glyph.id === id)
                    );
                    said.push(`${by}: ${kind} ${a} ${b}`);
                    STEPS[kind](font, a, b, by);
                    runScript(engine, font);
                };
                edit(first, WITH_NAMES, 'x');
                // One person’s windows are not used at the same moment.
                if (who === 'linked window') deliver(first, second);
                edit(second, Object.keys(STEPS), 'y');
                deliver(first, second);
                deliver(second, first);
                if (!random(3)) {
                    said.push('x: undo');
                    first.undo();
                    deliver(first, second);
                }
                const wanted = [said, seen(clone(stored(first)))];
                for (const font of [
                    shownIn(first),
                    shownIn(second),
                    stored(second)
                ])
                    expect([said, seen(font)]).toEqual(wanted);
                first.destroy();
                second.destroy();
            }
        },
        60000
    );

    test.each([false, true])(
        'many swaps are shown once, not pair by pair, order first: %s',
        (isOrderFirst) => {
            const first = open(makeFont([]), layout);
            const many = makeFont([]);
            many.glyphs = Array.from({ length: 300 }, (_v, index) =>
                newGlyph(`n${index}`, `g${index}`, 100 + index)
            );
            first.initFromJson(many);
            const second = new PatchSyncEngine('second');
            second.applyDocumentSetState(first.encodeDocumentSet());
            const packets = [];
            sendTo(first, (...packet) => packets.push(packet));
            const showAll = jest.spyOn(second, '_showNamesAsStored');
            for (let step = 0; step < 3; step += 1) {
                const font = clone(first._docView());
                for (let index = 0; index < 100; index += 2)
                    STEPS.swap(font, index, index + 1);
                runScript(first, font);
                const sent = packets.splice(0);
                if (isOrderFirst)
                    sent.sort(
                        (a, b) =>
                            Number(b[3] === 'font-core') -
                            Number(a[3] === 'font-core')
                    );
                showAll.mockClear();
                for (const packet of sent) second.applyRemoteUpdate(...packet);
                expect(seen(shownIn(second))).toEqual(seen(stored(first)));
                expect(showAll.mock.calls.length).toBeLessThan(3);
            }
            first.destroy();
            second.destroy();
        }
    );

    describe('a window that got a swap in parts', () => {
        const arrived = (to) => {
            const first = open(makeFont('ABCDEF'), layout);
            const second = new PatchSyncEngine('second');
            second.applyDocumentSetState(first.encodeDocumentSet());
            sendTo(first, (...p) => second.applyRemoteUpdate(...p), to);
            const before = seen(clone(second._docView()));
            const font = clone(first._docView());
            // Three names in a circle, and a glyph made under a freed one.
            const [a, b, c, d] = font.glyphs;
            [a.name, b.name, c.name, d.name] = ['B', 'C', 'A', 'D.old'];
            font.glyphs.push(newGlyph('D', 'gD2', 400));
            runScript(first, font);
            return { first, second, before, after: seen(stored(first)) };
        };
        const shownNow = (engine) => seen(clone(engine._docView()));

        test('shows it by itself, and tells its views', async () => {
            const { first, second, after } = arrived('collaborator');
            const views = jest.fn();
            second.onGlyphModelRebuilt(views);
            await new Promise((resolve) => setTimeout(resolve, 200));
            expect(shownNow(second)).toEqual(after);
            second.settleNames();
            expect(views.mock.calls.length).toBeLessThan(3);
            first.destroy();
            second.destroy();
        });

        test('undoes and redoes it at once', () => {
            const { first, second, before, after } = arrived('linked window');
            second.undo();
            expect(shownNow(second)).toEqual(before);
            second.redo();
            expect(shownNow(second)).toEqual(after);
            first.destroy();
            second.destroy();
        });

        test('waits for the end of an open edit', () => {
            const { first, second, after } = arrived('collaborator');
            second.beginTransaction('Edit', null, {
                compileChangeSource: 'python',
                compileEditType: null
            });
            second.settleNames();
            second.endTransaction();
            second.settleNames();
            expect(shownNow(second)).toEqual(after);
            first.destroy();
            second.destroy();
        });

        test('shows it after a reconnect, too, in any order', () => {
            const first = open(makeFont('ABCDEF'), layout);
            const before = first.encodeDocumentSet();
            const font = clone(first._docView());
            const [x, y, z] = font.glyphs;
            [x.name, y.name, z.name] = ['B', 'C', 'A'];
            runScript(first, font);
            const now = first.encodeDocumentSet();
            for (const shards of [now, [...now].reverse()]) {
                const second = new PatchSyncEngine('second');
                second.applyDocumentSetState(before);
                for (const { documentId, bytes } of shards)
                    second.applyDocumentCatchUp(documentId, bytes);
                expect(seen(shownIn(second))).toEqual(seen(stored(first)));
                second.destroy();
            }
            first.destroy();
        });

        test('tries again when an open edit could not be written first', () => {
            const { first, second, after } = arrived('collaborator');
            const isWrong = () => shownNow(second).join() !== after.join();
            second._glyphNameById.set('gA', 'A');
            second._glyphIdByName.set('A', 'gA');
            const error = jest
                .spyOn(console, 'error')
                .mockImplementation(() => {});
            const refuse = jest.fn(() => {
                throw new Error('not now');
            });
            const release = second.onBeforeGlyphModelRebuild(refuse);
            second.settleNames();
            expect(refuse).toHaveBeenCalledTimes(1);
            expect(error).toHaveBeenCalled();
            release();
            error.mockRestore();
            second.settleNames();
            expect(isWrong()).toBe(false);
            expect(second._glyphIdByName.get('B')).toBe('gA');
            first.destroy();
            second.destroy();
        });

        test('leaves no timer behind when it is closed', () => {
            const { first, second } = arrived('collaborator');
            const showAll = jest.spyOn(second, '_showNamesAsStored');
            second.destroy();
            second.settleNames();
            expect(showAll).not.toHaveBeenCalled();
            first.destroy();
        });
    });

    describe('two steps whose packets come in any order', () => {
        let seed;
        const random = (below) => {
            seed = (seed * 48271) % 2147483647;
            return seed % below;
        };
        beforeEach(() => void (seed = 20270103));
        const twoSteps = (engine, afterEach = () => {}) =>
            [0, 1].map((by) => {
                const font = clone(engine._docView());
                const kinds = Object.keys(STEPS);
                const kind = kinds[random(kinds.length)];
                const a = random(font.glyphs.length);
                const others = font.glyphs.length - 1;
                const b = (a + 1 + random(others)) % font.glyphs.length;
                STEPS[kind](font, a, b, by);
                runScript(engine, font);
                afterEach();
                return `${kind} ${a} ${b}`;
            });

        test('are shown as stored after a reconnect', () => {
            for (let round = 0; round < 100; round += 1) {
                const room = open(makeFont('ABCDEF'), layout);
                const project = () =>
                    room.syncCloudOwnedProjection(
                        applyCloudOwnedData(room.getFontJsonSnapshot())
                    );
                project();
                const before = room.encodeDocumentSet();
                const said = [round, ...twoSteps(room, project)];
                const second = new PatchSyncEngine('second');
                second.applyDocumentSetState(before);
                const shards = [...room.encodeDocumentSet()];
                while (shards.length) {
                    const at = random(shards.length);
                    const [{ documentId, bytes }] = shards.splice(at, 1);
                    second.applyDocumentCatchUp(documentId, bytes);
                    if (round % 2) second.settleNames();
                }
                expect([said, seen(shownIn(second))]).toEqual([
                    said,
                    seen(stored(room))
                ]);
                room.destroy();
                second.destroy();
            }
        }, 60000);

        // What is shown meanwhile must not become the order of the font.
        test.each(['after', 'during'])(
            'don’t spoil the order of a glyph added right %s them',
            (when) => {
                for (let round = 0; round < 150; round += 1) {
                    const first = open(makeFont('ABCDEF'), layout);
                    const second = new PatchSyncEngine('second');
                    second.applyDocumentSetState(first.encodeDocumentSet());
                    const packets = [];
                    sendTo(first, (...p) => packets.push(p), 'collaborator');
                    sendTo(
                        second,
                        (...p) => first.applyRemoteUpdate(...p),
                        'collaborator'
                    );
                    const said = [round, ...twoSteps(first)];
                    const wanted = [...seen(stored(first)), 'Q=gQ/5'];
                    if (when === 'during')
                        second.beginTransaction('Script', null, {
                            compileChangeSource: 'python',
                            compileEditType: null
                        });
                    while (packets.length) {
                        const [, , , id] = packets[random(packets.length)];
                        const at = packets.findIndex((p) => p[3] === id);
                        second.applyRemoteUpdate(...packets.splice(at, 1)[0]);
                    }
                    const font = clone(second._docView());
                    font.glyphs.push(newGlyph('Q', 'gQ', 5));
                    runScript(second, font);
                    if (when === 'during') second.endTransaction();
                    for (const shown of [stored(first), shownIn(second)])
                        expect([said, seen(shown)]).toEqual([said, wanted]);
                    first.destroy();
                    second.destroy();
                }
            },
            60000
        );
    });

    test('glyphs added after a rename don’t each settle the whole font', () => {
        const first = open(makeFont('ABCDEFGH'), layout);
        const second = new PatchSyncEngine('second');
        second.applyDocumentSetState(first.encodeDocumentSet());
        sendTo(first, (...packet) => second.applyRemoteUpdate(...packet));
        const change = (edit) => {
            const font = clone(first._docView());
            edit(font);
            runScript(first, font);
        };
        change(({ glyphs }) => void (glyphs[2].name = 'C.x'));
        const showAll = jest.spyOn(second, '_showNamesAsStored');
        for (let index = 0; index < 20; index += 1)
            change(({ glyphs }) =>
                glyphs.push(newGlyph(`n${index}`, `gn${index}`, 300 + index))
            );
        expect(showAll.mock.calls.length).toBeLessThan(3);
        expect(seen(shownIn(second))).toEqual(seen(stored(first)));
        first.destroy();
        second.destroy();
    });

    test('a glyph added earlier is waited for when it is renamed', () => {
        const first = open(makeFont('ABCDEFGH'), layout);
        const second = new PatchSyncEngine('second');
        second.applyDocumentSetState(first.encodeDocumentSet());
        const packets = [];
        sendTo(first, (...packet) => packets.push(packet));
        const change = (edit) => {
            const font = clone(first._docView());
            edit(font);
            runScript(first, font);
            return packets.splice(0);
        };
        for (const packet of change(({ glyphs }) =>
            glyphs.push(newGlyph('N', 'gN', 300))
        ))
            second.applyRemoteUpdate(...packet);
        const [core, ...others] = change((font) => STEPS.swap(font, 1, 8)).sort(
            (a, b) =>
                Number(b[3] === 'font-core') - Number(a[3] === 'font-core')
        );
        expect(core[3]).toBe('font-core');
        for (const packet of [core, ...others])
            second.applyRemoteUpdate(...packet);
        expect(seen(shownIn(second))).toEqual(seen(stored(first)));
        first.destroy();
        second.destroy();
    });

    test('a rename of a glyph that isn’t loaded doesn’t keep others from settling', () => {
        const room = open(makeFont('ABCDEFGH'), layout);
        room.syncCloudOwnedProjection(
            applyCloudOwnedData(room.getFontJsonSnapshot())
        );
        const loaded = ['gB', 'gE', 'gG'];
        const permutations = (list) =>
            list.length < 2
                ? [list]
                : list.flatMap((item, index) =>
                      permutations(list.toSpliced(index, 1)).map((rest) => [
                          item,
                          ...rest
                      ])
                  );
        const before = room.encodeDocumentSet();
        const packets = [];
        sendTo(room, (...packet) => packets.push(packet), 'collaborator');
        const edit = (change) => {
            const font = clone(room._docView());
            change(font);
            runScript(room, font);
            return packets
                .splice(0)
                .filter(
                    ([, , , id]) =>
                        !id.startsWith('glyph:') ||
                        loaded.includes(id.slice('glyph:'.length))
                );
        };
        const rename = edit(({ glyphs }) => void (glyphs[3].name = 'D.x'));
        const swap = edit((font) => STEPS.swap(font, 1, 4));
        const ofLoaded = (font) =>
            seen(font).filter((glyph) =>
                loaded.some((id) => glyph.includes(`=${id}/`))
            );
        for (const order of permutations(swap)) {
            const part = new PatchSyncEngine('part');
            part.applyDocumentSetState(before);
            part.beginSparseWorkingSet(loaded);
            part.unloadCleanGlyphDocuments(loaded, { ignorePeers: true });
            for (const packet of [...rename, ...order])
                part.applyRemoteUpdate(...packet);
            expect(ofLoaded(shownIn(part))).toEqual(ofLoaded(stored(room)));
            part.destroy();
        }
        room.destroy();
    });

    describe.each(['script', 'Apply'])(
        '%s in a partly loaded font',
        (route) => {
            const openPart = () => {
                const room = open(makeFont('ABCDEFGH'), layout);
                room.syncCloudOwnedProjection(
                    applyCloudOwnedData(room.getFontJsonSnapshot())
                );
                const part = new PatchSyncEngine('part');
                part.applyDocumentSetState(room.encodeDocumentSet());
                const loaded = ['gB', 'gE', 'gG'];
                part.beginSparseWorkingSet(loaded);
                part.unloadCleanGlyphDocuments(loaded, { ignorePeers: true });
                sendTo(
                    part,
                    (...packet) => room.applyRemoteUpdate(...packet),
                    'collaborator'
                );
                return { room, part };
            };
            const change = (engine, edit) => {
                const font = clone(engine._docView());
                edit(font);
                if (route === 'script') runScript(engine, font);
                else applyStaged(engine, stage(engine, font));
            };
            const glyphOf = (font, name) =>
                font.glyphs.find((glyph) => glyph.name === name);

            test.each([
                [
                    'rename to',
                    (font) => void (glyphOf(font, 'B').name = 'C'),
                    'glyph named “C”'
                ],
                [
                    'add',
                    (font) => void font.glyphs.push(newGlyph('C', 'gNew', 7)),
                    'glyph named “C”'
                ]
            ])(
                'refuses to %s the name of a glyph that isn’t loaded',
                (_w, edit, text) => {
                    const { room, part } = openPart();
                    const before = seen(stored(room));
                    expect(() => change(part, edit)).toThrow(text);
                    expect(seen(stored(room))).toEqual(before);
                    expect(seen(clone(room._docView()))).toEqual(before);
                    room.destroy();
                    part.destroy();
                }
            );

            test('a copy with the id of a glyph that isn’t loaded is its own', () => {
                const { room, part } = openPart();
                const before = seen(stored(room));
                change(part, (font) =>
                    font.glyphs.push(newGlyph('N', 'gC', 7))
                );
                const after = seen(stored(room));
                expect(after).toHaveLength(before.length + 1);
                expect(after).toEqual(expect.arrayContaining(before));
                part.undo();
                expect(seen(stored(room))).toEqual(before);
                room.destroy();
                part.destroy();
            });

            test('glyphs that aren’t loaded stay, in their places', () => {
                const { room, part } = openPart();
                const before = seen(stored(room));
                change(part, (font) => {
                    glyphOf(font, 'B').name = 'B.x';
                    font.glyphs = font.glyphs.filter(
                        ({ name }) => name !== 'E'
                    );
                    font.masters[0].kerning['D:E'] = 9;
                });
                expect(seen(stored(room))).toEqual(
                    before
                        .filter((glyph) => !glyph.startsWith('E='))
                        .map((glyph) => glyph.replace('B=', 'B.x='))
                );
                expect(stored(room).masters[0].kerning['D:E']).toBe(9);
                part.undo();
                expect(seen(stored(room))).toEqual(before);
                room.destroy();
                part.destroy();
            });
        }
    );
});
