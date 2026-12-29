// Whether a font is unsaved follows from its change version and the version
// its last save held (font-document-state.ts). The routes by which a real
// font gets there are in unsaved-state-routes.test.js.
const { FontDocumentState } = require('../js/font-document-state');

/** One committed change, as the engine reports it. */
const change = (glyph, compileChangeSource = null) => [
    { path: `glyphs.${glyph}:layers.M1.width`, compileChangeSource }
];
const edit = (state, glyph) => state.noteChange(change(glyph));
const named = (state) => state.changes.summary(false).glyphs;

let state;
let cloud;
beforeEach(() => {
    cloud = false;
    state = new FontDocumentState(() => cloud);
});

test('a new font is saved, an edited one is not', () => {
    expect(state.isUnsaved).toBe(false);
    edit(state, 'A');
    expect(state.isUnsaved).toBe(true);
});

test('a save holds the edits made before it, and no later one', async () => {
    edit(state, 'A');
    await state.runSave(async (ticket) => {
        expect(ticket.wasUnsaved).toBe(true);
        expect(ticket.changes.summary(true).glyphs).toEqual(['A']);
        edit(state, 'B');
        return true;
    });
    expect(state.isUnsaved).toBe(true);
    expect(named(state)).toEqual(['B']);
    await state.runSave(async () => true);
    expect(state.isUnsaved).toBe(false);
    expect(state.changes.isEmpty).toBe(true);
});

test.each([
    ['fails', () => Promise.reject(new Error('disk full'))],
    ['writes nothing', () => Promise.resolve(false)]
])('a save that %s gives its changes back', async (_how, end) => {
    edit(state, 'A');
    await state
        .runSave(() => {
            edit(state, 'B');
            return end();
        })
        .catch((error) => expect(error.message).toBe('disk full'));
    expect(state.isUnsaved).toBe(true);
    expect(named(state)).toEqual(['A', 'B']);
});

describe('a font whose source is gone', () => {
    test('is unsaved without an edit, until all of it is saved', async () => {
        state.loseSource();
        expect(state.isUnsaved).toBe(true);
        edit(state, 'A');
        await state.runSave(async ({ changes }) => {
            expect(changes.summary(true).glyphs).toBeNull();
            return true;
        });
        expect(state.isUnsaved).toBe(false);
    });

    // Only a cloud font loses its source, and it is never saved in place.
    test.each([true, false])(
        'is saved by a Save As that was running: %s',
        async (saves) => {
            edit(state, 'A');
            await state.runSave(async () => {
                state.loseSource();
                return saves;
            });
            expect(state.isUnsaved).toBe(!saves);
        }
    );
});

test('a full save asked for one target is not asked of the next', async () => {
    edit(state, 'A');
    const plans = [];
    const save = (saves) => async (ticket) => {
        plans.push(ticket.changes.plan('ufo', ticket.wasUnsaved).full);
        return saves;
    };
    await state.runSave(save(false), { isFull: true });
    await state.runSave(save(true));
    expect(plans).toEqual([true, false]);
});

test('a change nobody can name is in the next save, beside named ones', async () => {
    edit(state, 'A');
    state.noteChange();
    edit(state, 'B');
    await state.runSave(async ({ changes }) => {
        expect(changes.plan('ufo', true).full).toBe(true);
        return true;
    });
    expect(state.changes.isEmpty).toBe(true);
});

test('a reload of the whole font saves it, later edits don’t count', () => {
    edit(state, 'A');
    state.noteChange(change('B', 'external-source-reload'));
    state.matchSource();
    expect(state.isUnsaved).toBe(false);
    expect(state.changes.isEmpty).toBe(true);
    edit(state, 'A');
    expect(state.isUnsaved).toBe(true);
});

test('a save that ends after a reload has written an older font', async () => {
    edit(state, 'A');
    await state.runSave(async () => {
        state.noteChange();
        state.matchSource();
        return true;
    });
    expect(state.isUnsaved).toBe(true);
});

test('a cloud font has no file to differ from', () => {
    cloud = true;
    edit(state, 'A');
    expect(state.isUnsaved).toBe(false);
    cloud = false;
    expect(state.isUnsaved).toBe(true);
});

describe('glyphs reloaded from their files', () => {
    const reload = (...glyphs) =>
        state.reloadGlyphs(glyphs, () => {
            for (const glyph of glyphs)
                state.noteChange(change(glyph, 'external-source-reload'));
            return true;
        });

    test('leave a saved font saved, and what else is noted for its save', () => {
        state.changes.recordEntries([{ path: 'format_specific.tabs' }]);
        expect(reload('A')).toBe(true);
        expect(state.isUnsaved).toBe(false);
        expect(state.changes.summary(false).fontLevel).toBe(true);
    });

    test('leave a font saved when they were its only edits', () => {
        edit(state, 'A');
        edit(state, 'B');
        reload('C');
        reload('A');
        expect(state.isUnsaved).toBe(true);
        expect(named(state)).toEqual(['B']);
        reload('B');
        expect(state.isUnsaved).toBe(false);
    });

    test('do nothing when the reload is refused', () => {
        edit(state, 'A');
        expect(state.reloadGlyphs(['A'], () => false)).toBe(false);
        expect(state.isUnsaved).toBe(true);
        expect(named(state)).toEqual(['A']);
    });

    test('leave a font unsaved when nothing recorded says why it was', () => {
        state.noteChange();
        reload('A');
        expect(state.isUnsaved).toBe(true);
    });

    test('leave a font without a source unsaved', () => {
        state.loseSource();
        edit(state, 'A');
        reload('A');
        expect(state.isUnsaved).toBe(true);
    });

    test('leave a font unsaved while a save that may fail holds other edits', async () => {
        edit(state, 'A');
        await state
            .runSave(async () => {
                edit(state, 'B');
                reload('B');
                throw new Error('disk full');
            })
            .catch(() => {});
        expect(state.isUnsaved).toBe(true);
        // The save may have written the B it began with before it failed.
        expect(named(state)).toEqual(['A', 'B']);
    });

    test('leave a font unsaved whose other glyphs the reload changed, too', () => {
        state.reloadGlyphs(['A'], () => {
            state.noteChange([...change('A'), ...change('Adieresis')]);
            return true;
        });
        expect(state.isUnsaved).toBe(true);
        expect(named(state)).toEqual(['Adieresis']);
    });

    test('leave a font saved when only tab looks are noted beside them', () => {
        state.changes.recordEntries([
            {
                path: 'format_specific.tabs',
                compileChangeSource: 'editor-tabs-passive'
            }
        ]);
        edit(state, 'A');
        reload('A');
        expect(state.isUnsaved).toBe(false);
        // The next save still writes them.
        expect(state.changes.plan('ufo', false).fontLevel).toBe(true);
    });
});

/**
 * Random sequences against a plain model: what the font holds, and what its
 * source holds. The state must never call them equal while they differ, and a
 * save must write every difference, whatever happened before.
 */
describe('random sequences', () => {
    const GLYPHS = ['A', 'B', 'C', 'D'];

    function randomOf(seed) {
        let x = seed * 2654435761 + 1;
        return (n) => {
            x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
            return ((x ^ (x >>> 13)) >>> 0) % n;
        };
    }

    async function run(seed) {
        const state = new FontDocumentState(() => false);
        const random = randomOf(seed);
        const chance = (percent) => random(100) < percent;
        const pick = (list) => list[random(list.length)];
        const log = [];
        let value = 0;
        const font = Object.fromEntries(GLYPHS.map((name) => [name, 0]));
        let source = { ...font };
        const history = [];

        const differing = () =>
            GLYPHS.filter((name) => !source || source[name] !== font[name]);
        const check = () => {
            const names = differing();
            if (!state.isUnsaved && names.length > 0)
                throw new Error(
                    `Seed ${seed}: reads saved, but ${names} differ after:\n${log.join('\n')}`
                );
        };
        const set = (name, next) => {
            history.push([name, font[name]]);
            font[name] = next;
        };
        const reloadFrom = (name) => {
            if (font[name] === source[name]) return;
            set(name, source[name]);
            state.noteChange(change(name, 'external-source-reload'));
        };

        const steps = {
            edit() {
                const name = pick(GLYPHS);
                set(name, ++value);
                // The canvas marks its glyph before the engine commits it.
                if (chance(30)) state.noteChange([name]);
                state.noteChange(change(name));
                return name;
            },
            editNobodyNames() {
                const name = pick(GLYPHS);
                font[name] = ++value;
                state.noteChange();
                return name;
            },
            undo() {
                if (history.length === 0) return 'nothing';
                const [name, before] = history.pop();
                font[name] = before;
                // The undo of a reload carries the reload’s source.
                state.noteChange(change(name, 'external-source-reload'));
                return name;
            },
            noteTabs() {
                state.changes.recordEntries([
                    {
                        path: 'format_specific.tabs',
                        compileChangeSource: 'editor-tabs-passive'
                    }
                ]);
            },
            glyphChangesOnDisk() {
                if (!source) return 'no source';
                const name = pick(GLYPHS);
                source[name] = ++value;
                if (state.changes.isGlyphDirty(name) && chance(50)) {
                    state.noteChange([name]);
                    return `${name}, kept own`;
                }
                state.reloadGlyphs([name], () => {
                    reloadFrom(name);
                    return true;
                });
                return `${name}, reloaded`;
            },
            fontChangesOnDisk() {
                if (!source) return 'no source';
                for (const name of GLYPHS)
                    if (chance(50)) source[name] = ++value;
                if (state.isUnsaved && chance(50)) {
                    state.noteChange();
                    return 'kept own';
                }
                GLYPHS.forEach(reloadFrom);
                state.matchSource();
                return 'reloaded';
            }
        };
        const step = (extra = {}) => {
            const all = { ...steps, ...extra };
            const name = pick(Object.keys(all));
            const index = log.push(name) - 1;
            log[index] = `${name}: ${all[name]() ?? ''}`;
            check();
        };
        const loseSource = () => {
            source = null;
            state.loseSource();
        };

        async function save(isSaveAs) {
            const fails = chance(30);
            const meanwhile = chance(50) ? random(4) : 0;
            const kind = isSaveAs ? 'Save As' : 'save';
            log.push(`${kind} begins`);
            // A file is written whole; a folder as the ticket’s plan says.
            const isFolder = chance(70);
            const target = isSaveAs || !source ? {} : source;
            const ending = await state
                .runSave(
                    async (ticket) => {
                        const plan = ticket.changes.plan(
                            'ufo',
                            ticket.wasUnsaved
                        );
                        const content = { ...font };
                        for (let i = 0; i < meanwhile; i++)
                            step(isSaveAs && source ? { loseSource } : {});
                        const names =
                            isFolder && !plan.full ? plan.glyphs : GLYPHS;
                        for (const name of names) {
                            if (fails && chance(50))
                                throw new Error('disk full');
                            target[name] = content[name];
                        }
                        if (fails) throw new Error('disk full');
                        source = target;
                        return true;
                    },
                    { isFull: isSaveAs && isFolder }
                )
                .then(
                    () => 'done',
                    (error) => {
                        if (error.message !== 'disk full') throw error;
                        return 'failed';
                    }
                );
            log.push(`${kind} ${ending}, ${meanwhile} steps meanwhile`);
            check();
            if (ending === 'done' && meanwhile === 0) {
                expect(differing()).toEqual([]);
                expect(state.isUnsaved).toBe(false);
            }
        }

        for (let i = 0; i < 40; i++) {
            if (chance(25)) await save(chance(30));
            else if (source && chance(3)) {
                loseSource();
                log.push('source lost');
                check();
            } else step();
        }
    }

    test('never read as saved while font and source differ', async () => {
        for (let seed = 1; seed <= 2000; seed++) await run(seed);
    });
});
