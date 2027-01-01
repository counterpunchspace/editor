/**
 * Making and deleting glyphs and drawings of opened sources, undone in the
 * user’s other window beside a collaborator’s edit. What the entries say
 * leaves out or writes otherwise some values that the documents hold
 * (component transforms, guide angles, names of drawings, categories): that
 * is nobody’s edit, so nothing is refused.
 */
const fs = require('fs');
const path = require('path');
const { open_font_file } = require('../wasm-dist/babelfont_fontc_web');
const {
    FROM_LINKED,
    FROM_MAIN,
    clone,
    closeWindows,
    correct,
    deliver,
    openWindow,
    receive,
    use
} = require('./helpers/structural-edits');

beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => {
    closeWindows();
    jest.restoreAllMocks();
});

/** A source’s glyphs `names`, with all they are composed of. */
function openSource(file, names) {
    const font = JSON.parse(
        open_font_file(
            file,
            fs.readFileSync(path.join(__dirname, '../examples', file), 'utf8')
        )
    );
    const kept = new Set(names);
    for (const name of kept)
        for (const { layers } of font.glyphs.filter((g) => g.name === name))
            for (const { shapes } of layers)
                for (const { reference } of shapes ?? [])
                    if (reference) kept.add(reference);
    font.glyphs = font.glyphs.filter(({ name }) => kept.has(name));
    return font;
}
/** The stored glyphs; a guide’s angle is rounded, and 0 or not there. */
function glyphs(win) {
    const all = clone(win.engine.captureYDocFontJson()).glyphs;
    for (const { layers } of all) {
        layers.sort((a, b) => (a.id < b.id ? -1 : 1));
        for (const { guides } of layers)
            for (const { pos } of guides ?? [])
                pos.angle = Math.fround(pos.angle ?? 0);
    }
    return all.sort((a, b) => (a.name < b.name ? -1 : 1));
}
/** The helper’s own needs its test font. */
function edit(win, change) {
    use(win);
    win.engine.beginTransaction('edit', null, {
        compileChangeSource: 'keyboard-outline',
        compileEditType: null
    });
    change();
    win.engine.endTransaction();
}
const glyphOf = (win, name) => win.model.findGlyph(name);
const EDITS = {
    'deletes the glyph': (win, name) => win.model.removeGlyph(name),
    'changes and deletes the glyph': (win, name) => {
        glyphOf(win, name).drawings[0].width += 7;
        win.model.removeGlyph(name);
    },
    'deletes a drawing it changed': (win, name) => {
        const glyph = glyphOf(win, name);
        const last = glyph.drawings.length - 1;
        glyph.drawings[last].width += 3;
        if (glyph.drawings[last].anchors[0])
            glyph.drawings[last].anchors[0].x += 4;
        glyph.removeDrawing(last);
    },
    'duplicates the glyph': (win, name) => {
        const copy = win.model.duplicateGlyph(
            glyphOf(win, name),
            `${name}.copy`
        );
        copy.drawings[0].width += 9;
    }
};
const SOURCES = [
    ['metricskeys.glyphs', 'adieresis'],
    ['metricskeys.glyphs', 'n'],
    ['NestedComponents.glyphs', 'adieresis'],
    // Glyphs’ own category, “Number”.
    ['FustatMini.glyphs', 'zero'],
    // Guides, some at an angle.
    ['FustatMini.glyphs', 'A'],
    ['FustatMini.glyphs', 'X']
];

describe.each(SOURCES)('%s, %s', (file, name) => {
    let font;
    beforeAll(() => {
        font = openSource(file, [name]);
    });
    describe.each([
        ['main', 'linked'],
        ['linked', 'main']
    ])('%s edits, %s undoes', (owner, undoer) => {
        test.each(Object.keys(EDITS))('%s', (change) => {
            const main = openWindow('main', null, null, font);
            const state = main.engine.encodeDocumentSet();
            const linked = openWindow('linked', state, null, font);
            const other = openWindow('other', state, null, font);
            edit(other, () => {
                glyphOf(other, name).production_name = 'other';
            });
            receive(linked, deliver(other, main));
            const [own, its] =
                owner === 'main' ? [main, linked] : [linked, main];
            const [fromOwn, fromIts] =
                owner === 'main'
                    ? [FROM_MAIN, FROM_LINKED]
                    : [FROM_LINKED, FROM_MAIN];
            const before = glyphs(own);
            edit(own, () => EDITS[change](own, name));
            const edited = glyphs(own);
            expect(edited).not.toEqual(before);
            deliver(own, its, fromOwn);
            expect(main.corrections).toEqual([]);
            correct(main, linked);
            use(its);
            expect(its.engine.undo()).not.toBeNull();
            expect(glyphs(its)).toEqual(before);
            deliver(its, own, fromIts);
            use(own);
            expect([own.engine.redo() !== null, own.problems]).toEqual([
                true,
                []
            ]);
            expect(glyphs(own)).toEqual(edited);
            expect(undoer).not.toBe(owner);
        });
    });
});
