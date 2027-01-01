/**
 * One step that removes or adds anchors or guides and then changes one of
 * them: the place of each is the model’s, not the one the documents still have.
 */
const {
    clone,
    closeWindows,
    edit,
    openWindow,
    stored
} = require('./helpers/structural-edits');

afterEach(closeWindows);

const guide = (x) => ({ x, y: 2, angle: 5 });
const EDITS = {
    'an anchor after one was removed and one added': (drawing) => {
        drawing.removeAnchor(0);
        drawing.addAnchor(1, 2, 'new');
        drawing.anchors[0].y = 8;
    },
    'an anchor after one was added and one removed': (drawing) => {
        drawing.addAnchor(1, 2, 'new');
        drawing.removeAnchor(0);
        drawing.anchors[0].y = 8;
    },
    'several anchors': (drawing) => {
        drawing.anchors[0].x = 77;
        drawing.addAnchor(1, 2, 'new');
        drawing.addAnchor(3, 4, 'other');
        drawing.removeAnchor(1);
        drawing.anchors[1].x = 8;
        drawing.anchors[0].name = 'renamed';
        drawing.removeAnchor(0);
        drawing.anchors[0].y = 9;
    },
    'guides': (drawing) => {
        drawing.addGuide(guide(1));
        drawing.addGuide(guide(3));
        drawing.removeGuide(0);
        drawing.guides[0].pos = guide(5);
        drawing.addGuide(guide(7));
        drawing.guides[1].name = 'new';
    },
    'a new drawing’s': (drawing) => {
        const added = drawing
            .parent()
            .addDrawing(300, { type: 'FreeFloating' });
        added.addAnchor(1, 2, 'new');
        added.addAnchor(3, 4, 'other');
        added.removeAnchor(0);
        added.anchors[0].y = 8;
    }
};
const wholeGlyph = (win) =>
    clone(win.engine.captureYDocFontJson()).glyphs.find(
        ({ name }) => name === 'A'
    );

test.each(Object.keys(EDITS))('%s: stored, undone and redone', (name) => {
    const win = openWindow('main');
    // So that the stored lists aren’t empty.
    edit(win, (drawing) => {
        drawing.addAnchor(9, 9, 'second');
        drawing.addGuide(guide(0));
    });
    const before = wholeGlyph(win);
    let wanted;
    edit(win, (drawing) => {
        EDITS[name](drawing);
        wanted = clone(drawing.toJSON());
    });
    const { anchors, guides } = stored(win);
    expect({ anchors, guides }).toEqual({
        anchors: wanted.anchors,
        guides: wanted.guides
    });
    const after = wholeGlyph(win);
    expect(after).not.toEqual(before);
    expect(win.engine.undo()).not.toBeNull();
    expect(wholeGlyph(win)).toEqual(before);
    expect(win.engine.redo()).not.toBeNull();
    expect(wholeGlyph(win)).toEqual(after);
});

test('a station’s guides', () => {
    const win = openWindow('main');
    const station = () => win.model.stations[1];
    const guides = () =>
        clone(win.engine.captureYDocFontJson()).masters[1].guides;
    edit(win, () => station().addGuide(guide(0)));
    edit(win, () => {
        station().addGuide(guide(1));
        station().removeGuide(0);
        station().guides[0].name = 'new';
    });
    expect(guides()).toMatchObject([{ name: 'new', pos: { x: 1 } }]);
});
