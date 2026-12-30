/**
 * “Combine” puts a lost structural edit back beside the one that replaced it
 * (CT-95): for every two edits, both are kept, in both stations, or it isn’t
 * offered.
 */
const {
    EDITS,
    closeWindows,
    deliver,
    drawingOf,
    fontJson,
    openPair,
    path,
    receive,
    stored,
    use
} = require('./helpers/structural-edits');
const {
    combineEdits,
    writeCombinedEdits
} = require('../js/structural-edit-combine');
const { Font } = require('../js/babelfont-model');
const {
    buildCascadingRecompositionOperations
} = require('../js/change-bridge-init');
const { fillOf } = require('./helpers/outline-fill');

const STATIONS = ['M1', 'M2'];

let reports;
const onLost = ({ detail }) => reports.push(detail);
beforeEach(() => {
    reports = [];
    window.addEventListener('structural-edit-lost', onLost);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    window.removeEventListener('structural-edit-lost', onLost);
    closeWindows();
    delete window.fontManager;
    jest.restoreAllMocks();
});

/** One commit in both stations, as the canvas makes it. */
function editBoth(win, change, stations = STATIONS) {
    use(win);
    win.engine.beginTransaction('edit', null, {
        compileChangeSource: 'keyboard-outline',
        compileEditType: null
    });
    for (const station of stations) change(drawingOf(win, station));
    win.engine.endTransaction();
}

function exchange(a, b) {
    const [fromA, fromB] = [a.out.splice(0), b.out.splice(0)];
    receive(b, fromA);
    receive(a, fromB);
}

/** What the loser of `reports` can write; null when it isn’t offered. */
function offer(win) {
    use(win);
    const lost = reports.filter(({ windowId }) => windowId === win.name);
    return lost.length ? combineEdits(lost) : null;
}

function combine(win) {
    const { drawings } = offer(win);
    use(win);
    window.fontManager = { currentFont: { fontModel: win.model } };
    writeCombinedEdits(win.model.findGlyph('A'), drawings);
}

const shapesOf = (win) =>
    STATIONS.map((station) => stored(win, station).shapes);
const withoutIds = (value) =>
    JSON.parse(
        JSON.stringify(value, (key, item) => (key === 'id' ? undefined : item))
    );
const inAnyOrder = (shapes) =>
    withoutIds(shapes)
        .map((shape) => JSON.stringify(shape))
        .sort();
/** Ids of the second station come from a copy, so partners share a place. */
const kindsOf = (shapes) =>
    shapes.map(({ nodes, reference }) =>
        nodes ? nodes.map(({ nodetype }) => nodetype) : reference
    );

const NAMES = Object.keys(EDITS).filter((name) => EDITS[name].structural);
/** Those that touch one contour, change the order of shapes, or turn a
 * contour while the other adds one. The same edit made twice isn’t lost. */
const NOT_OFFERED = new Set([
    'splitCurve smooth',
    'splitCurve reverse',
    'smooth reverse',
    'insertNode deleteNode',
    'insertNode deleteOtherNode',
    'insertNode startNode',
    'insertNode deleteContour',
    'deleteNode deleteOtherNode',
    'deleteNode startNode',
    'deleteNode deleteContour',
    'deleteOtherNode startNode',
    'deleteOtherNode deleteContour',
    'startNode reverse',
    'startNode deleteContour',
    'startNode addContour',
    'startNode addComponent',
    'reverse addContour',
    'reverse addComponent'
]);
const isOffered = (first, second) =>
    first !== second &&
    first !== 'reorder' &&
    second !== 'reorder' &&
    !NOT_OFFERED.has(`${first} ${second}`);

describe.each([
    ['the first edit wins', true],
    ['the second edit wins', false]
])('every two edits, %s', (_title, firstWins) => {
    const pairs = NAMES.flatMap((first, index) =>
        NAMES.slice(index).map((second) => [first, second])
    );
    test.each(pairs)('%s and %s', (first, second) => {
        const [a, b] = openPair(firstWins);
        editBoth(a, EDITS[first].apply);
        editBoth(b, EDITS[second].apply);
        exchange(a, b);
        const loser = firstWins ? b : a;
        const other = firstWins ? a : b;
        const found = offer(loser);
        expect(offer(other)).toBeNull();
        expect(!!found?.drawings).toBe(isOffered(first, second));
        if (!isOffered(first, second)) return;

        const before = shapesOf(loser);
        combine(loser);
        const combined = shapesOf(loser);
        for (const station of STATIONS) {
            expect(EDITS[first].present(stored(loser, station))).toBe(true);
            expect(EDITS[second].present(stored(loser, station))).toBe(true);
        }
        expect(kindsOf(combined[0])).toEqual(kindsOf(combined[1]));
        deliver(loser, other);
        expect(shapesOf(other)).toEqual(combined);
        expect(loser.model.findGlyph('A').toJSON()).toEqual(
            loser.engine
                .captureYDocFontJson()
                .glyphs.find(({ name }) => name === 'A')
        );

        // Each station has what one edit after the other gives it, point for
        // point, and so the same areas are filled.
        const [c, d] = openPair(firstWins);
        editBoth(c, EDITS[firstWins ? first : second].apply);
        deliver(c, d);
        editBoth(d, EDITS[firstWins ? second : first].apply);
        for (const [index, shapes] of shapesOf(d).entries()) {
            expect(inAnyOrder(combined[index])).toEqual(inAnyOrder(shapes));
            expect(fillOf(combined[index])).toEqual(fillOf(shapes));
        }

        // Its author can take it back and bring it back.
        use(loser);
        expect(loser.engine.undo('A', 'M2')).not.toBeNull();
        expect(withoutIds(shapesOf(loser))).toEqual(withoutIds(before));
        expect(loser.engine.redo('A', 'M2')).not.toBeNull();
        expect(shapesOf(loser)).toEqual(combined);
        deliver(loser, other);
        expect(shapesOf(other)).toEqual(combined);
        expect(reports).toHaveLength(STATIONS.length);
    });
});

describe('where the order of shapes matters', () => {
    const CUTS = { 'fip001-boolean': 'subtraction' };
    const cutting = (id) => {
        const font = fontJson();
        for (const { shapes } of font.glyphs[1].layers)
            shapes.find((shape) => shape.id === id).format_specific = CUTS;
        return font;
    };
    const addCutter = (drawing) => {
        EDITS.addContour.apply(drawing);
        drawing.shapes.at(-1).asPath().boolean = { isSubtraction: true };
    };
    const collide = (font, first, second) => {
        reports = [];
        const [a, b] = openPair(false, font);
        editBoth(a, first);
        editBoth(b, second);
        exchange(a, b);
        return a;
    };

    test.each([
        ['splitCurve', 'insertNode', true],
        ['reverse', 'startNode', false],
        ['splitCurve', 'addContour', false],
        ['deleteContour', 'smooth', false]
    ])('a contour cuts others, %s and %s', (first, second, offered) => {
        const a = collide(
            cutting('q'),
            EDITS[first].apply,
            EDITS[second].apply
        );
        expect(!!offer(a).drawings).toBe(offered);
        if (!offered) return;
        combine(a);
        const [c] = openPair(false, cutting('q'));
        editBoth(c, EDITS[second].apply);
        editBoth(c, EDITS[first].apply);
        expect(shapesOf(a).map(fillOf)).toEqual(shapesOf(c).map(fillOf));
    });

    test('one of the edits adds a contour that cuts', () => {
        const a = collide(fontJson(), addCutter, EDITS.splitCurve.apply);
        expect(offer(a).drawings).toBeNull();
    });

    test('hints name points by their place', () => {
        const font = fontJson();
        font.glyphs[1].layers[1].format_specific = {
            'com.schriftgestalt.Glyphs.layerHints': [{ type: 'Corner' }]
        };
        const { splitCurve, addContour, insertNode } = EDITS;
        const add = collide(font, addContour.apply, splitCurve.apply);
        expect(offer(add).drawings).toBeNull();
        const insert = collide(font, insertNode.apply, splitCurve.apply);
        expect(offer(insert).drawings).not.toBeNull();
    });
});

/**
 * ‘A’ keeps sidebearings of 50, ‘C’ takes its own from ‘A’, and ‘D’ is an
 * automatic composite of ‘A’.
 */
test('sidebearing keys and composites follow', () => {
    const font = fontJson();
    const add = (name, codepoint, shapes) => {
        const glyph = JSON.parse(JSON.stringify(font.glyphs[1]));
        Object.assign(glyph, {
            name,
            id: `id-${name}`,
            codepoints: [codepoint]
        });
        for (const drawing of glyph.layers)
            Object.assign(drawing, {
                anchors: [],
                shapes: JSON.parse(JSON.stringify(shapes))
            });
        font.glyphs.push(glyph);
    };
    add('C', 67, [
        {
            closed: true,
            nodes: [
                [0, 0],
                [90, 0],
                [90, 90]
            ].map(([x, y]) => ({ x, y, nodetype: 'Line' }))
        }
    ]);
    add('D', 68, [
        {
            reference: 'A',
            transform: font.glyphs[1].layers[0].shapes[2].transform,
            format_specific: { 'com.schriftgestalt.Glyphs.alignment': 1 }
        }
    ]);
    const model = Font.fromData(font);
    delete window.patchSyncEngine;
    delete window.changeBridge;
    window.currentFontModel = model;
    for (const [name, key] of [
        ['A', '=50'],
        ['C', '=A']
    ])
        Object.assign(model.findGlyph(name), {
            leftMetricsKey: key,
            rightMetricsKey: key
        });
    model.recomputeMetricsKeys(new Set(['A', 'C']));
    const keyed = JSON.parse(JSON.stringify(model.toJSON()));

    window.fontManager = {
        get currentFont() {
            return {
                fontModel: window.currentFontModel,
                markDirty: () => {},
                syncJsonFromModel: () => {}
            };
        }
    };
    const open = (firstWins) => {
        const pair = openPair(firstWins, keyed);
        for (const { engine } of pair)
            engine.setTransactionFinalizer((operations) =>
                buildCascadingRecompositionOperations(engine, operations)
            );
        return pair;
    };
    const fontOf = ({ engine }) =>
        engine.captureYDocFontJson().glyphs.map(({ name, layers }) => ({
            name,
            layers: layers.map(({ width, shapes }) => ({
                width,
                shapes: inAnyOrder(shapes)
            }))
        }));
    const right = EDITS.addContour.apply;
    const cut = EDITS.deleteNode.apply;
    const widthOf = (win, name) =>
        fontOf(win).find((glyph) => glyph.name === name).layers[1].width;

    for (const firstWins of [true, false])
        for (const [ours, theirs] of [
            [right, cut],
            [cut, right]
        ]) {
            reports = [];
            const [a, b] = open(firstWins);
            const before = ['A', 'C', 'D'].map((name) => widthOf(a, name));
            const [loser, other] = firstWins ? [b, a] : [a, b];
            editBoth(loser, ours);
            editBoth(other, theirs);
            exchange(a, b);
            const { drawings } = offer(loser);
            writeCombinedEdits(loser.model.findGlyph('A'), drawings);
            deliver(loser, other);

            const [c] = open(firstWins);
            editBoth(c, theirs);
            editBoth(c, ours);
            expect(fontOf(loser)).toEqual(fontOf(c));
            expect(fontOf(other)).toEqual(fontOf(c));
            const after = ['A', 'C', 'D'].map((name) => widthOf(loser, name));
            expect(after[0]).toBe(before[0] + 300);
            expect(after[2]).toBe(after[0]);
            // The model has what the document has.
            expect(widthOf(loser, 'A')).toBe(drawingOf(loser, 'M2').width);
        }
});
