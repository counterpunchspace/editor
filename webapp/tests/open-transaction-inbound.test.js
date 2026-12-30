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
    edit,
    openPair,
    path,
    stored,
    use
} = require('./helpers/structural-edits');
const { startScript } = require('./helpers/python-script');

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
