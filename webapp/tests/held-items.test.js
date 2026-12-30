/**
 * What a script holds while it waits (a point, a drawing, a dictionary of a
 * station) stays the same item when a collaborator’s change shifts its place
 * in a list, and says so when it is gone (CT-107).
 */
const {
    closeWindows,
    clone,
    deliver,
    edit,
    openPair,
    path,
    stored,
    use
} = require('./helpers/structural-edits');
const { startScript } = require('./helpers/python-script');
const { itemMoves, noteItemMoves } = require('../js/held-items');
const { getRustDocHandle } = require('../js/rust-doc-store');

afterEach(() => {
    closeWindows();
    delete window.fontManager;
});

/** A collaborator’s edit of the font as a whole. */
function editFont(win, change) {
    use(win);
    win.engine.beginTransaction('edit', null, {
        compileChangeSource: 'font-info',
        compileEditType: null
    });
    change(win.model, win.engine);
    win.engine.endTransaction();
}
/** Replaces one of the font’s lists, as the editor’s dialogs do. */
const setList = (win, list, change) =>
    editFont(win, (_font, engine) => {
        const oldValue = clone(engine.captureYDocFontJson()[list]);
        engine.applySyntheticChangeSet(
            list,
            [
                {
                    op: 'set',
                    path: [list],
                    oldValue,
                    newValue: change(clone(oldValue))
                }
            ],
            { compileChangeSource: 'font-info', compileEditType: null }
        );
    });
const drawing = (font, glyph = 'A') => font.findGlyph(glyph).drawings[0];
const contour = (win, id) => stored(win).shapes.find((s) => s.id === id);
const same = ([a, b]) => {
    deliver(a, b);
    const json = clone(b.engine.captureYDocFontJson());
    expect(clone(a.engine.captureYDocFontJson())).toEqual(json);
    expect(clone(a.engine.getDocView())).toEqual(json);
    return json;
};

describe('goes where its item goes', () => {
    test('a point, when points and contours come before it', () => {
        const [a, b] = openPair(true);
        const script = startScript(a);
        const held = script.run((font) => {
            const { nodes } = path(drawing(font), 'q');
            return { point: nodes[2], id: nodes[2].id };
        });
        edit(b, (d) => path(d, 'q').insertNode(0, 1, 2, 'Line'));
        deliver(b, a);
        edit(b, (d) => d.moveShapes([1], 'back'));
        deliver(b, a);
        script.run(() => {
            expect(held.point.id).toBe(held.id);
            held.point.x = 777;
        });
        script.end();
        same([a, b]);
        expect(
            contour(b, 'q').nodes.filter(({ x }) => x === 777)
        ).toMatchObject([{ id: held.id }]);
    });

    test('the contours and points of a loop that waits between them', () => {
        const [a, b] = openPair(true);
        const script = startScript(a);
        const points = script.run((font) => [
            ...path(drawing(font), 'q').nodes
        ]);
        const ids = points.map(({ id }) => id);
        for (const [at, point] of points.entries()) {
            script.run(() => {
                point.y = 1000 + at;
            });
            edit(b, (d) => path(d, 'q').insertNode(0, 1, 2, 'Line'));
            deliver(b, a);
        }
        script.end();
        same([a, b]);
        expect(
            contour(b, 'q')
                .nodes.filter(({ y }) => y >= 1000)
                .map(({ id, y }) => [id, y])
        ).toEqual(ids.map((id, at) => [id, 1000 + at]));
    });

    test('a glyph and its drawing, when glyphs before it come and go', () => {
        const [a, b] = openPair(true);
        const script = startScript(a);
        const held = script.run((font) => ({
            glyph: font.findGlyph('A'),
            drawing: drawing(font)
        }));
        editFont(b, (font) => font.deleteGlyphs(['b']));
        deliver(b, a);
        script.run((font) => {
            expect(held.glyph.name).toBe('A');
            expect(font.glyphs.map(({ name }) => name)).toEqual(['A']);
            held.drawing.width = 612;
            held.glyph.drawings[1].width = 613;
        });
        script.end();
        const { glyphs } = same([a, b]);
        expect(
            glyphs.map(({ name, layers }) => [
                name,
                ...layers.map(({ width }) => width)
            ])
        ).toEqual([['A', 612, 613]]);
    });

    test('a glyph that is renamed', () => {
        const [a, b] = openPair(true);
        const script = startScript(a);
        const held = script.run(drawing);
        editFont(b, (font) => font.renameGlyphs([['A', 'Alpha']]));
        deliver(b, a);
        script.run(() => {
            held.width = 612;
        });
        script.end();
        const { glyphs } = same([a, b]);
        expect(
            glyphs.find(({ name }) => name === 'Alpha').layers[0].width
        ).toBe(612);
    });

    test('a station and its kerning', () => {
        const [a, b] = openPair(true);
        const script = startScript(a);
        const held = script.run((font) => ({
            station: font.stations[1],
            kerning: font.stations[1].kerning
        }));
        setList(b, 'masters', ([first, second]) => [second, first]);
        deliver(b, a);
        script.run(() => {
            expect(held.station.id).toBe('M2');
            held.kerning['A:b'] = -44;
        });
        script.end();
        const { masters } = same([a, b]);
        expect(
            masters.map(({ id, kerning }) => [id, clone(kerning ?? {})])
        ).toEqual([
            ['M2', { 'A:b': -44 }],
            ['M1', {}]
        ]);
    });
});

describe('that is gone', () => {
    const gone = (what) =>
        `${what} was deleted while the script waited, so the script can’t read or change it any more.`;

    test.each([
        [
            'a point',
            (font) => path(drawing(font), 'q').nodes[1],
            (b) => edit(b, (d) => path(d, 'q').removeNode(1)),
            'A point of glyph “A”'
        ],
        [
            'a point of a contour',
            (font) => path(drawing(font), 'p').nodes[1],
            (b) => edit(b, (d) => d.removeShape(0)),
            'A contour of glyph “A”'
        ],
        [
            'an anchor',
            (font) => drawing(font).anchors[0],
            (b) => edit(b, (d) => d.removeAnchor(0)),
            'The anchor “top” of glyph “A”'
        ],
        [
            'a point of a glyph',
            (font) => drawing(font, 'b').shapes[0].asPath().nodes[0],
            (b) => editFont(b, (font) => font.deleteGlyphs(['b'])),
            'The glyph “b”'
        ]
    ])(
        '%s is an error, and nothing else is written',
        (_what, get, remove, name) => {
            const [a, b] = openPair(true);
            const script = startScript(a);
            const held = script.run(get);
            remove(b);
            deliver(b, a);
            script.run(() => {
                expect(() => {
                    held.x = 999;
                }).toThrow(gone(name));
                expect(() => held.x).toThrow(gone(name));
            });
            script.end();
            expect(a.out).toEqual([]);
            same([a, b]);
        }
    );
});

test('nothing changes for what is held when no item moves', () => {
    const [a, b] = openPair(true);
    const script = startScript(a);
    const [glyphs, first] = script.run((font) => [font.glyphs, font.glyphs[0]]);
    edit(b, (d) => {
        d.width = 501;
    });
    deliver(b, a);
    script.run((font) => {
        expect(font.glyphs).toBe(glyphs);
        expect(font.glyphs[0]).toBe(first);
    });
    script.end();
});

test('the steps to follow don’t pile up', () => {
    const [a] = openPair(true);
    use(a);
    const [, old, used] = path(drawing(a.model), 'p').nodes;
    const handle = getRustDocHandle(a.engine.getDocView());
    const { id } = used;
    for (let i = 0; i < 15000; i += 1) {
        noteItemMoves(handle, {
            places: new Map(),
            glyphs: new Map(),
            stationIds: []
        });
        if (i % 2000 === 0) expect(used.id).toBe(id);
    }
    expect(itemMoves.stepsByDoc.get(handle).length).toBeLessThanOrEqual(10000);
    expect(used.id).toBe(id);
    expect(() => old.id).toThrow('Get it from the font again.');
});
