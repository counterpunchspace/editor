/**
 * “Combine” when something else changed since the edit was lost, or in the
 * very edit that replaced it: what it can’t put back as its author saw it, it
 * doesn’t offer (CT-95).
 */
const {
    EDITS,
    FROM_LINKED,
    clone,
    closeWindows,
    deliver,
    drawingOf,
    fontJson,
    openPair,
    openWindow,
    path,
    receive,
    stored,
    use
} = require('./helpers/structural-edits');
const {
    combineEdits,
    writeCombinedEdits
} = require('../js/structural-edit-combine');

const STATIONS = ['M1', 'M2'];
const { addContour, deleteContour, insertNode, smooth, splitCurve } = EDITS;

let reports;
const onLost = ({ detail }) => reports.push(detail);
beforeEach(() => {
    reports = [];
    window.addEventListener('structural-edit-lost', onLost);
});
afterEach(() => {
    window.removeEventListener('structural-edit-lost', onLost);
    closeWindows();
    delete window.fontManager;
});

function act(win) {
    use(win);
    window.fontManager = {
        currentFont: {
            fontModel: win.model,
            markDirty: () => {},
            syncJsonFromModel: () => {}
        }
    };
}
function change(win, run) {
    act(win);
    win.engine.beginTransaction('edit', null, {
        compileChangeSource: 'keyboard-outline',
        compileEditType: null
    });
    run(win.model);
    win.engine.endTransaction();
}
const inStations = (win, run, stations = STATIONS) =>
    change(win, () => {
        for (const id of stations) run(drawingOf(win, id));
    });
const shift = (id, by) => (d) => {
    for (const node of path(d, id).nodes) node.x += by;
};
function exchange(a, b) {
    const [fromA, fromB] = [a.out.splice(0), b.out.splice(0)];
    receive(b, fromA);
    receive(a, fromB);
}
/** `mine` is lost to `theirs`. */
function lose(mine, theirs, font) {
    const [a, b] = openPair(false, font);
    inStations(a, mine);
    inStations(b, theirs);
    exchange(a, b);
    expect(reports).toHaveLength(2);
    return [a, b];
}
const offer = (win) => {
    act(win);
    return combineEdits(reports).drawings;
};
function combine(win) {
    writeCombinedEdits(win.model.findGlyph('A'), offer(win));
}

describe('a contour the lost edit changed is moved', () => {
    test.each([
        ['insertNode', insertNode.apply],
        ['deleteContour', deleteContour.apply]
    ])('later, %s', (_name, mine) => {
        const [a, b] = lose(mine, smooth.apply);
        expect(offer(a)).not.toBeNull();
        inStations(b, shift('q', 100));
        deliver(b, a);
        expect(offer(a)).toBeNull();
    });

    test.each([
        ['insertNode', insertNode.apply],
        ['deleteContour', deleteContour.apply]
    ])('by the winning edit itself, %s', (_name, mine) => {
        const [a] = lose(mine, (d) => {
            smooth.apply(d);
            shift('q', 100)(d);
        });
        expect(offer(a)).toBeNull();
    });

    test.each([
        ['insertNode', insertNode.apply],
        ['deleteContour', deleteContour.apply]
    ])('after the edit and before the winning one, %s', (_name, mine) => {
        const [a, b] = openPair(false);
        inStations(a, mine);
        inStations(b, shift('q', 100));
        // The author of the lost edit hadn’t seen this when making it.
        receive(a, b.out.splice(0));
        expect(reports).toEqual([]);
        inStations(b, smooth.apply);
        exchange(a, b);
        expect(reports).toHaveLength(2);
        expect(offer(a)).toBeNull();
    });

    test('in one station only', () => {
        const [a, b] = lose(insertNode.apply, smooth.apply);
        inStations(b, (d) => (path(d, 'q').nodes[1].y = -30), ['M2']);
        deliver(b, a);
        expect(offer(a)).toBeNull();
    });

    test('or its shape data changes', () => {
        const [a, b] = lose(insertNode.apply, smooth.apply);
        inStations(b, (d) => {
            path(d, 'q').boolean = { isSubtraction: true };
        });
        deliver(b, a);
        expect(offer(a)).toBeNull();
    });
});

describe('its author may go on moving it', () => {
    test('before the edit is lost', () => {
        const [a, b] = openPair(false);
        inStations(a, insertNode.apply);
        inStations(a, shift('q', 10));
        inStations(b, smooth.apply);
        exchange(a, b);
        combine(a);
        expect(insertNode.present(stored(a))).toBe(false);
        expect(stored(a).shapes[1].nodes.map(({ x }) => x)).toEqual([
            410, 460, 470, 460, 410
        ]);
    });

    test('also from where somebody else had put it', () => {
        const [a, b] = openPair(false);
        inStations(a, insertNode.apply);
        inStations(b, shift('q', 100));
        receive(a, b.out.splice(0));
        inStations(a, shift('q', 10));
        inStations(b, smooth.apply);
        exchange(a, b);
        expect(reports).toHaveLength(2);
        expect(offer(a)).not.toBeNull();
    });
});

test('an earlier move of another contour doesn’t matter', () => {
    const [a, b] = openPair(false);
    inStations(a, insertNode.apply);
    inStations(b, shift('p', 100));
    receive(a, b.out.splice(0));
    inStations(b, smooth.apply);
    exchange(a, b);
    expect(offer(a)).not.toBeNull();
});

test('other contours may move', () => {
    const [a, b] = lose(insertNode.apply, (d) => {
        smooth.apply(d);
        shift('p', 30)(d);
    });
    inStations(b, shift('p', 20));
    deliver(b, a);
    combine(a);
    const { shapes } = stored(a);
    expect(shapes[0].nodes[0].x).toBe(50);
    expect(insertNode.present({ shapes })).toBe(true);
});

test('a sidebearing moves the whole drawing, and may', () => {
    const [a, b] = lose(insertNode.apply, smooth.apply);
    inStations(b, (d) => d.setDirectSidebearing('left', 100));
    deliver(b, a);
    combine(a);
    const { offset, shapes } = stored(a);
    expect(offset).toBe(100);
    expect(drawingOf(a).lsb).toBe(100);
    expect(shapes[1].nodes.map(({ x }) => x)).toEqual([
        400, 450, 460, 450, 400
    ]);
});

describe('a component the lost edit added', () => {
    const withC = () => {
        const font = fontJson();
        font.glyphs.push({
            ...clone(font.glyphs[0]),
            name: 'c',
            id: 'id-c',
            codepoints: [99]
        });
        return font;
    };
    const addC = (d) => d.addComponent('c');

    test('can be put back while its glyph is there', () => {
        const [a] = lose(addC, smooth.apply, withC());
        combine(a);
        expect(stored(a).shapes.at(-1).reference).toBe('c');
    });

    test.each([
        ['deleted', (model) => model.removeGlyph('c')],
        ['renamed', (model) => model.renameGlyphs(new Map([['c', 'cc']]))],
        [
            'made of this one',
            (model) => model.findGlyph('c').drawings[0].addComponent('A')
        ]
    ])('refers to a glyph that was %s', (_name, run) => {
        const [a, b] = lose(addC, smooth.apply, withC());
        change(b, run);
        deliver(b, a);
        expect(offer(a)).toBeNull();
    });
});

test('what its author drew again by hand isn’t added twice', () => {
    const [a] = lose(addContour.apply, smooth.apply);
    inStations(a, addContour.apply);
    expect(offer(a)).toBeNull();
});

describe('the drawing or the glyph is deleted', () => {
    test('a station', () => {
        const [a, b] = lose(insertNode.apply, smooth.apply);
        change(b, (model) => model.findGlyph('A').removeDrawing(1));
        deliver(b, a);
        expect(offer(a)).toBeNull();
        act(a);
        expect(insertNode.present(stored(a))).toBe(false);
    });

    test('the glyph', () => {
        const [a, b] = lose(insertNode.apply, smooth.apply);
        change(b, (model) => model.removeGlyph('A'));
        deliver(b, a);
        expect(offer(a)).toBeNull();
    });
});

test('in a linked window, too, only what its user saw', () => {
    const main = openWindow('main', null, 100);
    const state = main.engine.encodeDocumentSet();
    const linked = openWindow('linked', state, 150);
    const other = openWindow('other', state, 900);
    inStations(linked, insertNode.apply);
    deliver(linked, main, FROM_LINKED);
    inStations(other, smooth.apply);
    const packets = other.out.splice(0);
    receive(linked, packets);
    expect(offer(linked)).not.toBeNull();
    inStations(other, shift('q', 100));
    receive(linked, other.out.splice(0));
    expect(offer(linked)).toBeNull();
});

test('main doesn’t know what the user of a closed linked window saw', () => {
    const main = openWindow('main', null, 100);
    const state = main.engine.encodeDocumentSet();
    const linked = openWindow('linked', state, 150);
    const other = openWindow('other', state, 900);
    inStations(linked, insertNode.apply);
    deliver(linked, main, FROM_LINKED);
    inStations(other, smooth.apply);
    deliver(other, main);
    expect(reports).toHaveLength(2);
    expect(offer(main)).toBeNull();
});

test('two edits made offline meet when both are online', () => {
    const [a, b] = openPair(false);
    inStations(a, shift('q', 10));
    inStations(a, insertNode.apply);
    inStations(b, shift('p', 10));
    inStations(b, splitCurve.apply);
    exchange(a, b);
    combine(a);
    deliver(a, b);
    for (const id of STATIONS) {
        const drawing = stored(b, id);
        expect(drawing).toEqual(stored(a, id));
        expect(insertNode.present(drawing)).toBe(true);
        expect(splitCurve.present(drawing)).toBe(true);
        expect(drawing.shapes[1].nodes[0].x).toBe(410);
    }
});

test('somebody has built on it in a station where it stands', () => {
    const [a, b] = openPair(false);
    const other = openWindow('X', a.engine.encodeDocumentSet(), 5000);
    inStations(a, addContour.apply);
    inStations(other, insertNode.apply, ['M1']);
    receive(b, a.out);
    inStations(b, smooth.apply, ['M2']);
    a.out.length = 0;
    deliver(other, a);
    expect(reports).toHaveLength(1);
    expect(offer(a)).not.toBeNull();
    deliver(b, a);
    expect(reports).toHaveLength(1);
    expect(offer(a)).toBeNull();
});

test('an earlier edit of the glyph was lost in another station', () => {
    const [a, b] = openPair(false);
    inStations(a, addContour.apply, ['M1']);
    inStations(a, addContour.apply, ['M2']);
    inStations(b, insertNode.apply);
    exchange(a, b);
    expect(reports.map(({ drawingId }) => drawingId)).toEqual(STATIONS);
    expect(offer(a)).not.toBeNull();
    // Of the second alone, the stations would differ.
    reports.shift();
    expect(offer(a)).toBeNull();
});
