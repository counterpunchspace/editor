/**
 * An edit that is still open while other people’s changes come in (a Python
 * script that waits): what it has is committed first, then their change
 * applies, and it goes on. Nothing of either is lost, and it stays one step
 * in the history (CT-107).
 */
const {
    FROM_LINKED,
    FROM_MAIN,
    GLYPH,
    closeWindows,
    clone,
    commitDrawing,
    compacted,
    deliver,
    drawingOf,
    edit,
    fontJson,
    openPair,
    openWindow,
    path,
    receive,
    stored,
    use
} = require('./helpers/structural-edits');
const { startScript, useFont } = require('./helpers/python-script');
const {
    commitPythonExecutionSyntheticChanges
} = require('../js/python-post-execution');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { getRustDocBackend } = require('../js/rust-doc-store');

afterEach(() => {
    closeWindows();
    jest.restoreAllMocks();
    delete window.fontManager;
    delete window.cloudPlugin;
});

const node = (win, contour, id) =>
    stored(win)
        .shapes.find((shape) => shape.id === contour)
        .nodes.find((entry) => entry.id === id);
const document = (win) => clone(win.engine.captureYDocFontJson());
const model = (win) => clone(win.engine.getDocView());
const historyItems = (win) => [
    ...new Set(
        win.engine
            .getChangeLog()
            .filter(({ historyAction }) => historyAction === 'change')
            .map(({ historyItemId }) => historyItemId)
    )
];

/** Every way another person’s or window’s change gets into this window. */
const WAYS = {
    'a live update': deliver,
    'the user’s linked window': (b, a) => deliver(b, a, FROM_LINKED),
    'the user’s main window': (b, a) => deliver(b, a, FROM_MAIN),
    'a catch-up': (b, a) =>
        a.engine.applyDocumentCatchUp(
            GLYPH,
            b.engine.encodeDocumentState(GLYPH)
        ),
    'a checkpoint': (b, a) =>
        a.engine.applyDocumentCheckpoint(
            GLYPH,
            b.engine.encodeDocumentState(GLYPH)
        ),
    'a compacted document': (b, a) =>
        a.engine.applyDocumentCheckpoint(
            GLYPH,
            compacted(b.engine.encodeDocumentState(GLYPH))
        ),
    'a set of documents': (b, a) =>
        a.engine.applyDocumentSetState(b.engine.encodeDocumentSet()),
    'a snapshot in batches': (b, a) => {
        for (const shard of b.engine.encodeDocumentSet())
            a.engine.applySnapshotBytes([shard]);
        a.engine.materializeSnapshotFont();
    }
};

/** Moves of the script (a, on “p”) and of a collaborator (b, on “q”). */
const mine = (font, x) => {
    path(font.findGlyph('A').drawings[0], 'p').nodes[1].x = x;
};
const theirs = (b, x) =>
    edit(b, (d) => {
        path(d, 'q').nodes[1].x = x;
    });

describe('a script that waits', () => {
    test('keeps its edits when a collaborator’s arrive, as one step', () => {
        const [a, b] = openPair(true);
        const start = document(a);
        const script = startScript(a);
        script.run((font) => mine(font, 311));
        theirs(b, 471);
        deliver(b, a);
        expect(node(a, 'p', 'p1').x).toBe(311);
        expect(a.engine.inTransaction).toBe(true);
        script.run((font) => {
            expect(path(font.findGlyph('A').drawings[0], 'p').nodes[1].x).toBe(
                311
            );
            expect(path(font.findGlyph('A').drawings[0], 'q').nodes[1].x).toBe(
                471
            );
            font.findGlyph('A').drawings[0].width = 640;
        });
        theirs(b, 472);
        deliver(b, a);
        script.end();
        deliver(a, b);
        expect(model(a)).toEqual(document(a));
        expect(document(b)).toEqual(document(a));
        expect(stored(b).width).toBe(640);
        expect(historyItems(a)).toHaveLength(1);

        a.engine.undo('A', 'M1');
        const undone = clone(start);
        undone.glyphs
            .find(({ name }) => name === 'A')
            .layers[0].shapes.find(({ id }) => id === 'q').nodes[1].x = 472;
        expect(document(a)).toEqual(undone);
        expect(a.engine.redo('A', 'M1')).not.toBeNull();
        expect(document(a)).toEqual(document(b));
        expect(a.problems).toEqual([]);
    });

    test.each(Object.entries(WAYS))(
        'keeps its edits through %s',
        (_way, bring) => {
            const [a, b] = openPair(true);
            const script = startScript(a);
            script.run((font) => mine(font, 311));
            theirs(b, 471);
            use(a);
            bring(b, a);
            b.out.length = 0;
            expect(model(a)).toEqual(document(a));
            expect(node(a, 'p', 'p1').x).toBe(311);
            expect(node(a, 'q', 'q1').x).toBe(471);
            expect(a.engine.inTransaction).toBe(true);
            script.run((font) => {
                font.findGlyph('A').drawings[0].width = 640;
            });
            script.end();
            const own = a.engine
                .getChangeLog()
                .filter(({ oldValue }) => oldValue !== undefined);
            expect(own.map(({ path: at }) => at)).toEqual([
                'glyphs.A:layers.M1:nodePositionsById.p1',
                'glyphs.A:layers.M1:width'
            ]);
            expect(new Set(own.map((e) => e.historyItemId)).size).toBe(1);
            deliver(a, b);
            expect(document(b)).toEqual(document(a));
            expect(model(a)).toEqual(document(a));
        }
    );

    test('moves a point in one drawing and deletes it in another', () => {
        const [a, b] = openPair(true);
        const script = startScript(a);
        script.run(() => {
            path(drawingOf(a, 'M1'), 'q').removeNode(1);
            path(drawingOf(a, 'M2'), 'q').nodes[1].x = 477;
        });
        script.end();
        deliver(a, b);
        for (const win of [a, b]) {
            const nodes = ['M1', 'M2'].map(
                (station) =>
                    stored(win, station).shapes.find(({ id }) => id === 'q')
                        .nodes
            );
            expect(nodes[0].map(({ id }) => id)).not.toContain('q1');
            expect(nodes[1][1]).toMatchObject({ id: 'q1', x: 477 });
        }
        expect(model(a)).toEqual(document(a));
    });

    test('a snapshot in batches is no change it saw', () => {
        // Both change the structure, and the collaborator’s wins.
        const results = ['a live update', 'a snapshot in batches'].map(
            (way) => {
                const [a, b] = openPair(false);
                const script = startScript(a);
                script.run((font) =>
                    font.findGlyph('A').drawings[0].removeShape(1)
                );
                edit(b, (d) => path(d, 'p').removeNode(1));
                use(a);
                WAYS[way](b, a);
                script.end();
                return document(a);
            }
        );
        expect(results[1]).toEqual(results[0]);
        const { shapes } = results[0].glyphs.find(({ name }) => name === 'A')
            .layers[0];
        expect(
            shapes
                .find(({ id }) => id === 'p')
                .nodes.some(({ id }) => id === 'p1')
        ).toBe(false);
    });

    test('never records a collaborator’s change as its own', () => {
        const [a, b] = openPair(true);
        const { x, y } = node(a, 'p', 'p1');
        const script = startScript(a);
        script.run((font) => mine(font, 311));
        theirs(b, 471);
        commitDrawing(b, (json) => {
            json.width = 555;
        });
        deliver(b, a);
        script.end();
        const [entry, ...more] = a.engine
            .getChangeLog()
            .filter(({ historyAction }) => historyAction === 'change');
        expect(more).toEqual([]);
        // The one value the script changed, and nothing of the drawing else.
        expect(entry).toMatchObject({
            path: 'glyphs.A:layers.M1:nodePositionsById.p1',
            oldValue: `${x} ${y}`,
            newValue: `311 ${y}`
        });
    });

    test.each([
        ['adds a glyph', (font) => font.addGlyph('1')],
        ['deletes a glyph', (font) => font.deleteGlyphs(['b'])],
        [
            'adds an axis',
            (_font, engine) =>
                engine.applySyntheticChangeSet(
                    'axis',
                    [
                        {
                            op: 'set',
                            path: ['axes'],
                            oldValue: [],
                            newValue: [
                                { tag: 'wght', min: 1, default: 2, max: 3 }
                            ]
                        }
                    ],
                    { compileChangeSource: 'font-info', compileEditType: null }
                )
        ],
        [
            'changes a station',
            (font) => {
                font.stations[1].name = { dflt: 'Black' };
            }
        ],
        [
            'writes a feature',
            (font) => {
                font.features.classes = { x: { code: 'A' } };
            }
        ]
    ])('records its own edit alone when a collaborator %s', (_what, change) => {
        const [a, b] = openPair(true);
        const script = startScript(a);
        script.run((font) => mine(font, 311));
        use(b);
        b.engine.beginTransaction('edit', null, {
            compileChangeSource: 'font-info',
            compileEditType: null
        });
        change(b.model, b.engine);
        b.engine.endTransaction();
        expect(b.out.length).toBeGreaterThan(0);
        deliver(b, a);
        script.run((font) => mine(font, 312));
        script.end();
        expect([
            ...new Set(
                a.engine
                    .getChangeLog()
                    .filter(({ historyAction }) => historyAction === 'change')
                    .map(({ path: at }) => at)
            )
        ]).toEqual(['glyphs.A:layers.M1:nodePositionsById.p1']);
        deliver(a, b);
        expect(document(a)).toEqual(document(b));
        expect(model(a)).toEqual(document(a));
        expect(node(a, 'p', 'p1').x).toBe(312);
    });

    test('writes no value it didn’t change', () => {
        const [a, b] = openPair(true);
        const script = startScript(a);
        script.run((font) => mine(font, 311));
        theirs(b, 471);
        deliver(b, a);
        // The collaborator moves the script’s point; the script goes on
        // elsewhere.
        deliver(a, b);
        edit(b, (d) => {
            path(d, 'p').nodes[1].x = 312;
        });
        deliver(b, a);
        script.run((font) => {
            font.findGlyph('A').drawings[0].width = 640;
        });
        script.end();
        deliver(a, b);
        for (const win of [a, b]) {
            expect(node(win, 'p', 'p1').x).toBe(312);
            expect(stored(win).width).toBe(640);
        }
    });

    test('that ends without another change commits nothing more', () => {
        const [a, b] = openPair(true);
        const script = startScript(a);
        script.run((font) => mine(font, 311));
        theirs(b, 471);
        deliver(b, a);
        const { length } = a.out;
        expect(length).toBeGreaterThan(0);
        script.end();
        expect(a.out).toHaveLength(length);
        expect(a.engine.inTransaction).toBe(false);
        // Afterwards edits record as usual.
        edit(a, (d) => {
            d.width = 501;
        });
        expect(historyItems(a)).toHaveLength(2);
    });

    test('an undo meanwhile takes back what it did; the rest is a new step', () => {
        const [a] = openPair(true);
        const script = startScript(a);
        script.run((font) => mine(font, 311));
        expect(a.engine.undo('A', 'M1')).not.toBeNull();
        expect(node(a, 'p', 'p1').x).toBe(300);
        script.run((font) => {
            expect(path(font.findGlyph('A').drawings[0], 'p').nodes[1].x).toBe(
                300
            );
            font.findGlyph('A').drawings[0].width = 640;
        });
        script.end();
        expect(historyItems(a)).toHaveLength(2);
        a.engine.undo('A', 'M1');
        expect(stored(a).width).toBe(500);
        expect(node(a, 'p', 'p1').x).toBe(300);
    });

    test('two scripts at once record every change once', () => {
        const [a, b] = openPair(true);
        const [first, second] = [startScript(a), startScript(a)];
        first.run((font) => mine(font, 311));
        second.run((font) => {
            font.findGlyph('A').drawings[0].width = 640;
        });
        theirs(b, 471);
        deliver(b, a);
        first.run((font) => {
            font.findGlyph('A').drawings[0].anchors[0].x = 77;
        });
        first.end();
        second.run((font) => {
            font.findGlyph('A').drawings[1].width = 641;
        });
        second.end();
        const paths = a.engine
            .getChangeLog()
            .filter(({ historyAction }) => historyAction === 'change')
            .map(({ path: at }) => at);
        expect(new Set(paths).size).toBe(paths.length);
        expect(paths).toHaveLength(4);
        deliver(a, b);
        expect(document(b)).toEqual(document(a));
        expect(model(a)).toEqual(document(a));
    });
});

describe('a script whose last commit is refused', () => {
    test('leaves nothing, and the collaborator’s change stays', () => {
        const [a, b] = openPair(true);
        const start = document(a);
        const script = startScript(a);
        script.run((font) => mine(font, 311));
        theirs(b, 471);
        deliver(b, a);
        script.run((font) => {
            font.findGlyph('A').drawings[0].width = 640;
        });
        jest.spyOn(a.engine, '_commitOperationsInner').mockImplementationOnce(
            () => {
                throw new Error('no');
            }
        );
        expect(() => script.end()).toThrow('no');
        const left = clone(start);
        left.glyphs
            .find(({ name }) => name === 'A')
            .layers[0].shapes.find(({ id }) => id === 'q').nodes[1].x = 471;
        expect(document(a)).toEqual(left);
        expect(model(a)).toEqual(left);
        expect(a.engine.inTransaction).toBe(false);
    });

    test('a refusal while it waits doesn’t stop what comes in', () => {
        const [a, b] = openPair(true);
        const start = document(a);
        const script = startScript(a);
        script.run((font) => mine(font, 311));
        jest.spyOn(a.engine, '_commitOperationsInner').mockImplementationOnce(
            () => {
                throw new Error('no');
            }
        );
        theirs(b, 471);
        deliver(b, a);
        expect(node(a, 'q', 'q1').x).toBe(471);
        script.run((font) => {
            font.findGlyph('A').drawings[0].width = 640;
        });
        expect(() => script.end()).toThrow('no');
        const left = clone(start);
        left.glyphs
            .find(({ name }) => name === 'A')
            .layers[0].shapes.find(({ id }) => id === 'q').nodes[1].x = 471;
        expect(document(a)).toEqual(left);
        expect(model(a)).toEqual(left);
    });

    test('a font that can’t be changed is told once and reverted', () => {
        const [a, b] = openPair(true);
        window.alert = jest.fn();
        theirs(b, 471);
        window.cloudPlugin = { canMutateCurrentAsset: () => false };
        const script = startScript(a);
        script.run((font) => mine(font, 311));
        deliver(b, a);
        script.end();
        expect(window.alert).toHaveBeenCalledTimes(1);
        expect(a.engine.getChangeLog().length).toBe(0);
        expect(model(a)).toEqual(document(a));
        expect(node(a, 'q', 'q1').x).toBe(471);
    });
});

test('a packet costs what changed since the last one, not the font', () => {
    const font = fontJson();
    const extra = font.glyphs.find(({ name }) => name === 'A');
    for (let i = 0; i < 2000; i += 1)
        font.glyphs.push({
            ...clone(extra),
            id: `extra-${i}`,
            name: `extra${i}`,
            codepoints: []
        });
    const seed = new PatchSyncEngine('seed');
    seed.initFromJson(font);
    const state = seed.encodeDocumentSet();
    seed.destroy();
    const [a, b] = [openWindow('A', state, 100), openWindow('B', state, 900)];
    const script = startScript(a);
    const widen = (count, width) =>
        script.run((model) => {
            for (let i = 0; i < count; i += 1)
                model.findGlyph(`extra${i}`).drawings[0].width = width;
        });
    widen(1000, 600);
    theirs(b, 471);
    deliver(b, a);
    // Nothing it could lose: no write to the rooms.
    expect(a.out).toEqual([]);

    const read = jest.spyOn(getRustDocBackend(), 'doc_get_path_json');
    const wholeGlyphs = () =>
        read.mock.calls.filter(([, at]) => /^\["glyphs",\d+\]$/.test(at))
            .length;
    for (let packet = 0; packet < 10; packet += 1) {
        read.mockClear();
        widen(1, 700 + packet);
        theirs(b, 480 + packet);
        read.mockClear();
        deliver(b, a);
        // The script’s one glyph and the collaborator’s, before and after.
        expect(wholeGlyphs()).toBeLessThanOrEqual(8);
    }
    script.end();
    expect(a.engine.getChangeLog().length).toBeGreaterThanOrEqual(1000);
    expect(historyItems(a)).toHaveLength(1);
});

test.each([
    ['another glyph', 'b', [1, 0]],
    ['the same glyph', 'A', [1, 1]]
])(
    'two scripts that wait don’t set each other off: %s',
    (_what, glyphName, sent) => {
        const [a, b] = openPair(true);
        const c = openWindow('C', a.engine.encodeDocumentSet(), 300);
        const scripts = [startScript(a), startScript(b)];
        scripts[0].run((font) => mine(font, 311));
        scripts[1].run((font) => {
            font.findGlyph(glyphName).drawings[1].width = 610;
        });
        const counts = [0, 0];
        const exchange = () => {
            while (a.out.length || b.out.length) {
                counts[0] += a.out.length;
                counts[1] += b.out.length;
                expect(counts[0] + counts[1]).toBeLessThan(10);
                const fromB = b.out.splice(0);
                deliver(a, b);
                receive(a, fromB);
            }
        };
        for (let packet = 0; packet < 5; packet += 1) {
            theirs(c, 471 + packet);
            const packets = c.out.slice();
            deliver(c, a);
            receive(b, packets);
            exchange();
        }
        // One write each, at most, for one change each.
        expect(counts).toEqual(sent);
        expect(node(b, 'p', 'p1').x).toBe(311);
        for (const script of scripts) script.end();
        exchange();
        expect(counts).toEqual([1, 1]);
        expect(document(a)).toEqual(document(b));
        for (const win of [a, b]) expect(model(win)).toEqual(document(win));
    }
);

describe('undo of an edit that was committed in parts', () => {
    const changeBetween = (change) => {
        const [a, b] = openPair(true);
        const script = startScript(a);
        script.run((font) => mine(font, 311));
        theirs(b, 471);
        deliver(b, a);
        deliver(a, b);
        change(b);
        deliver(b, a);
        return { a, b, script };
    };

    test('never brings back a value from before a collaborator’s', () => {
        const { a, script } = changeBetween((b) =>
            edit(b, (d) => {
                path(d, 'p').nodes[1].x = 312;
            })
        );
        script.run((font) => mine(font, 400));
        script.end();
        const before = document(a);
        expect(a.engine.undo('A', 'M1')).toBeNull();
        expect(a.problems).toEqual(['blocked:collaborator-edit']);
        expect(document(a)).toEqual(before);
    });

    test('never leaves a drawing that a collaborator added out of step', () => {
        const [a, b] = openPair(true);
        const script = startScript(a);
        script.run((font) => {
            for (const drawing of font.findGlyph('A').drawings)
                path(drawing, 'q').removeNode(1);
        });
        theirs(b, 471);
        deliver(b, a);
        deliver(a, b);
        use(b);
        b.engine.beginTransaction('add', null, {
            compileChangeSource: 'font-info',
            compileEditType: null
        });
        const source = clone(stored(b));
        b.engine.applySyntheticChangeSet(
            'add',
            [
                {
                    op: 'add',
                    path: ['glyphs', 'A', 'layers', 'free'],
                    oldValue: undefined,
                    newValue: {
                        ...source,
                        id: 'free',
                        master: { type: 'FreeFloating' },
                        location: { wght: 5 }
                    }
                }
            ],
            { compileChangeSource: 'font-info', compileEditType: null }
        );
        b.engine.endTransaction();
        deliver(b, a);
        script.run((font) => {
            font.findGlyph('A').drawings[0].width = 640;
        });
        script.end();
        const before = document(a);
        expect(a.engine.undo('A', 'M1')).toBeNull();
        expect(a.problems).toEqual(['blocked:collaborator-edit']);
        expect(document(a)).toEqual(before);
    });
});

describe('an edit that is cancelled after a part was committed', () => {
    /** Opens an editor transaction, and commits a part of it. */
    const openEdit = (historyItemId = null) => {
        const [a, b] = openPair(true);
        if (historyItemId) {
            use(a);
            a.engine.beginTransaction('earlier', null, {
                historyItemId,
                compileChangeSource: 'keyboard-outline',
                compileEditType: null
            });
            drawingOf(a).anchors[0].x = 111;
            a.engine.endTransaction();
            deliver(a, b);
        }
        const start = document(a);
        use(a);
        a.engine.beginTransaction('drag', null, {
            historyItemId,
            compileChangeSource: 'keyboard-outline',
            compileEditType: null
        });
        path(drawingOf(a), 'p').nodes[1].x = 311;
        drawingOf(a).width = 640;
        theirs(b, 471);
        deliver(b, a);
        expect(a.out.length).toBeGreaterThan(0);
        deliver(a, b);
        const cancel = () => {
            use(a);
            a.engine.abortTransaction({
                restoreModel: true,
                glyphNames: ['A']
            });
            deliver(a, b);
        };
        const expected = clone(start);
        const drawing = expected.glyphs.find(({ name }) => name === 'A')
            .layers[0];
        drawing.shapes.find(({ id }) => id === 'q').nodes[1].x = 471;
        return { a, b, cancel, expected, drawing };
    };

    test('is gone, and can’t be redone', () => {
        const { a, b, cancel, expected } = openEdit();
        cancel();
        for (const win of [a, b]) {
            expect(document(win)).toEqual(expected);
            expect(model(win)).toEqual(expected);
        }
        expect(a.problems).toEqual([]);
        expect(a.engine.canRedo('A', 'M1')).toBe(false);
        expect(a.engine.canUndo('A', 'M1')).toBe(false);
    });

    test('leaves the earlier edits of its history item, and their undo', () => {
        const { a, cancel, expected } = openEdit('burst');
        cancel();
        expect(document(a)).toEqual(expected);
        expect(a.engine.canRedo('A', 'M1')).toBe(false);
        expect(a.engine.undo('A', 'M1')).not.toBeNull();
        expect(stored(a).anchors[0].x).toBe(100);
        expect(a.engine.redo('A', 'M1')).not.toBeNull();
        expect(document(a)).toEqual(expected);
    });

    test('keeps only what a collaborator changed since, and says so', () => {
        const { a, b, cancel, expected, drawing } = openEdit();
        edit(b, (d) => {
            path(d, 'p').nodes[1].x = 312;
        });
        deliver(b, a);
        cancel();
        drawing.shapes.find(({ id }) => id === 'p').nodes[1].x = 312;
        for (const win of [a, b]) {
            expect(document(win)).toEqual(expected);
            expect(model(win)).toEqual(expected);
        }
        expect(a.problems).toEqual(['blocked:edit-partly-kept']);
        expect(a.engine.canUndo('A', 'M1')).toBe(false);
    });

    test('is the same in the user’s other window', () => {
        const [main, collaborator] = openPair(true);
        const linked = openWindow('L', main.engine.encodeDocumentSet(), 500);
        use(linked);
        linked.engine.beginTransaction('drag', null, {
            compileChangeSource: 'keyboard-outline',
            compileEditType: null
        });
        drawingOf(linked).width = 640;
        theirs(collaborator, 471);
        const packets = collaborator.out.slice();
        deliver(collaborator, main);
        receive(linked, packets);
        deliver(linked, main, FROM_LINKED);
        use(linked);
        linked.engine.abortTransaction({
            restoreModel: true,
            glyphNames: ['A']
        });
        deliver(linked, main, FROM_LINKED);
        expect(document(main)).toEqual(document(linked));
        expect(stored(main).width).toBe(500);
        for (const win of [main, linked]) {
            expect(win.engine.canUndo('A', 'M1')).toBe(false);
            expect(win.engine.canRedo('A', 'M1')).toBe(false);
        }
    });

    test('is no step in the other window, whichever glyph’s part comes first', () => {
        const [main, collaborator] = openPair(true);
        const linked = openWindow('L', main.engine.encodeDocumentSet(), 500);
        use(linked);
        linked.engine.beginTransaction('drag', null, {
            compileChangeSource: 'keyboard-outline',
            compileEditType: null
        });
        drawingOf(linked).width = 640;
        drawingOf(linked, 'M1', 'b').width = 641;
        theirs(collaborator, 471);
        const packets = collaborator.out.slice();
        deliver(collaborator, main);
        receive(linked, packets);
        use(linked);
        linked.engine.abortTransaction({
            restoreModel: true,
            glyphNames: ['A', 'b']
        });
        const parts = linked.out.splice(0);
        for (const isFirst of [true, false])
            receive(
                main,
                parts.filter(
                    ({ documentId }) =>
                        (documentId === 'glyph:id-A') === isFirst
                ),
                FROM_LINKED
            );
        expect(document(main)).toEqual(document(linked));
        for (const win of [main, linked])
            for (const args of [[], ['A', 'M1'], ['b', 'M1']]) {
                expect(win.engine.canUndo(...args)).toBe(false);
                expect(win.engine.canRedo(...args)).toBe(false);
            }
    });
});

test('a script isn’t told that a part was committed when it was refused', () => {
    const [a, b] = openPair(true);
    const script = startScript(a);
    script.run((font) => mine(font, 311));
    jest.spyOn(a.engine, '_commitOperationsInner').mockImplementationOnce(
        () => {
            throw new Error('no');
        }
    );
    theirs(b, 471);
    deliver(b, a);
    expect(script.context.isPartCommitted).not.toBe(true);
    expect(() => script.end()).toThrow('no');
});

test('what a listener takes from the model while a change comes in stays itself', () => {
    const [a, b] = openPair(true);
    const script = startScript(a);
    script.run((font) => mine(font, 311));
    let held = null;
    a.engine.onAfterSync(() => {
        held = path(a.model.findGlyph('A').drawings[0], 'p').nodes[2];
    });
    edit(b, (d) => path(d, 'p').removeNode(0));
    deliver(b, a);
    const { id, x } = path(a.model.findGlyph('A').drawings[0], 'p').nodes[2];
    expect(held.id).toBe(id);
    expect(held.x).toBe(x);
    script.end();
});

test('a cancelled edit doesn’t stay in the copy the compile worker reads', () => {
    const [a, b] = openPair(true);
    useFont(a);
    /** The worker’s copy: what the font held when a glyph was published. */
    const published = clone(a.engine.getDocView());
    const publish = (names) => {
        const now = clone(a.engine.getDocView());
        for (const name of names) {
            const index = now.glyphs.findIndex((glyph) => glyph.name === name);
            published.glyphs[index] = now.glyphs[index];
        }
        published.masters = now.masters;
    };
    window.fontManager.syncSharedFontCacheForGlyphs = jest.fn(async (names) =>
        publish(names)
    );
    a.engine.beginTransaction('drag', null, {
        compileChangeSource: 'mouse-drag-outline',
        compileEditType: 'outline'
    });
    path(drawingOf(a, 'M1', 'b'), 'z').nodes[1].x = 311;
    theirs(b, 471);
    deliver(b, a);
    // Their change is published, and the open edit with it.
    publish(a.engine.getDocView().glyphs.map(({ name }) => name));
    a.engine.abortTransaction({ restoreModel: true, glyphNames: ['b'] });
    expect(JSON.stringify(model(a))).not.toContain('311');
    expect(published).toEqual(model(a));
    expect(
        window.fontManager.syncSharedFontCacheForGlyphs
    ).toHaveBeenCalledWith(['b', 'A'], {
        metaChanged: false,
        dispatchGlyphChanged: true,
        requestRecompile: true
    });
});

test('another font opened meanwhile isn’t touched by the script’s end', () => {
    const [a, b] = openPair(true);
    const script = startScript(a);
    script.run((font) => mine(font, 311));
    theirs(b, 471);
    deliver(b, a);
    // Opening a font ends the engine of the one before.
    a.engine.destroy();
    const other = openWindow('other');
    const untouched = document(other);
    useFont(other);
    commitPythonExecutionSyntheticChanges(
        window.fontManager.currentFont,
        script.context,
        other.engine
    );
    expect(document(other)).toEqual(untouched);
    expect(model(other)).toEqual(untouched);
    expect(other.out).toEqual([]);
});
