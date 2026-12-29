// Whether a font is unsaved follows from its change version and the version
// its last save held (font-document-state.ts). The routes by which a real
// font gets there are in unsaved-state-routes.test.js.
const { FontDocumentState } = require('../js/font-document-state');

const width = (glyph) => ({ path: `glyphs.${glyph}:layers.M1.width` });

/** One committed change, as the engine reports it. */
function edit(state, glyph) {
    state.noteChange();
    state.changes.recordEntries([width(glyph)]);
}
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

    test('is not saved by a save to the lost source', async () => {
        edit(state, 'A');
        await state.runSave(async () => {
            state.loseSource();
            return true;
        });
        expect(state.isUnsaved).toBe(true);
    });
});

test('a reload of the whole font saves it, later edits don’t count', () => {
    edit(state, 'A');
    state.noteChange();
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
            state.noteChange();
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
        expect(named(state)).toEqual(['A']);
    });
});
