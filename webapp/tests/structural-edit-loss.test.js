/**
 * A structural edit that a simultaneous one replaced is reported to its
 * author, and nothing else is (CT-95).
 */
const {
    EDITS,
    GLYPH,
    closeWindows,
    compacted,
    deliver,
    drawingOf,
    edit,
    glyphState,
    openPair,
    openWindow,
    path,
    receive,
    stored,
    use
} = require('./helpers/structural-edits');
const { canonicalDrawing } = require('../js/collab-trace');
const Y = require('../js/rust-yrs');

/** Reports with the engine that made them, in order. */
let reports;
const onLost = ({ detail }) =>
    reports.push({ ...detail, seenBy: window.patchSyncEngine.windowId });
beforeEach(() => {
    reports = [];
    window.addEventListener('structural-edit-lost', onLost);
});
afterEach(() => {
    window.removeEventListener('structural-edit-lost', onLost);
    closeWindows();
    jest.restoreAllMocks();
});

const outline = (shapes) => canonicalDrawing({ shapes }).shapes;
const undo = (win) => {
    use(win);
    return win.engine.undo('A', 'M1');
};
const takeReports = () => reports.splice(0);

describe.each([
    ['the first edit wins', true],
    ['the second edit wins', false]
])('every pair of simultaneous edits, %s', (_title, firstWins) => {
    const names = Object.keys(EDITS);
    const pairs = names.flatMap((first, index) =>
        names.slice(index).map((second) => [first, second])
    );
    test('there are 136 pairs', () => expect(pairs).toHaveLength(136));

    test.each(pairs)('%s and %s', (first, second) => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        const [a, b] = openPair(firstWins);
        edit(a, EDITS[first].apply);
        edit(b, EDITS[second].apply);
        const alone = { A: stored(a).shapes, B: stored(b).shapes };
        const sent = { A: a.out.splice(0), B: b.out.splice(0) };
        receive(b, sent.A);
        receive(a, sent.B);

        expect(stored(a)).toEqual(stored(b));
        const lost = [
            [a, first],
            [b, second]
        ].filter(
            ([, name]) =>
                EDITS[name].structural && !EDITS[name].present(stored(a))
        );
        const found = takeReports();
        expect(found.map(({ windowId }) => windowId).sort()).toEqual(
            lost.map(([win]) => win.name)
        );
        for (const report of found) {
            expect(report).toMatchObject({
                glyphName: 'A',
                drawingId: 'M1',
                cause: 'collaborator',
                seenBy: report.windowId
            });
            expect(outline(report.shapes)).toEqual(
                outline(alone[report.windowId])
            );
        }

        // Undo of a lost edit is refused in words, and leaves the drawing.
        for (const [win] of lost) {
            const before = stored(win);
            expect(undo(win)).toBeNull();
            expect(win.problems).toEqual(['blocked:collaborator-edit']);
            expect(stored(win)).toEqual(before);
            expect(win.out).toEqual([]);
        }
    });
});

describe.each([
    ['higher', true],
    ['lower', false]
])('one author against one collaborator, author’s client id %s', (_t, high) => {
    test('edits that build on each other are no loss, also in one batch', () => {
        const [a, b] = openPair(high);
        edit(a, EDITS.insertNode.apply);
        deliver(a, b);
        edit(b, EDITS.deleteContour.apply);
        edit(b, EDITS.addContour.apply);
        const update = Y.mergeUpdates(b.out.map((packet) => packet.update));
        receive(a, [{ ...b.out[1], update }]);
        expect(EDITS.insertNode.present(stored(a))).toBe(false);
        expect(reports).toEqual([]);
    });

    test('two edits against one are one report with both edits’ outline', () => {
        const [a, b] = openPair(high);
        edit(a, EDITS.insertNode.apply);
        edit(a, EDITS.addContour.apply);
        const mine = stored(a).shapes;
        edit(b, EDITS.reverse.apply);
        const sent = a.out.splice(0);
        deliver(b, a);
        receive(b, sent);
        const [report, ...rest] = takeReports();
        expect(rest).toEqual([]);
        // Two entries outrank one only by client id, as one would.
        expect(report.windowId).toBe(high ? 'B' : 'A');
        if (!high) {
            expect(outline(report.shapes)).toEqual(outline(mine));
        }
    });

    test('an edit and its undo lose nothing', () => {
        const [a, b] = openPair(high);
        edit(a, EDITS.insertNode.apply);
        expect(undo(a)).not.toBeNull();
        edit(b, EDITS.deleteContour.apply);
        const sent = a.out.splice(0);
        deliver(b, a);
        receive(b, sent);
        expect(reports.filter(({ windowId }) => windowId === 'A')).toEqual([]);
    });

    test('a loss is found through a compacted catch-up', () => {
        const [a, b] = openPair(high);
        edit(a, EDITS.addContour.apply);
        const mine = stored(a).shapes;
        edit(b, EDITS.insertNode.apply);
        edit(b, EDITS.smooth.apply);
        use(a);
        a.engine.applyDocumentCatchUp(GLYPH, compacted(glyphState(b)));
        if (high) return expect(reports).toEqual([]);
        expect(reports).toHaveLength(1);
        expect(outline(reports[0].shapes)).toEqual(outline(mine));
    });

    test('a catch-up that was built on the edit reports nothing', () => {
        const [a, b] = openPair(high);
        edit(a, EDITS.insertNode.apply);
        deliver(a, b);
        edit(b, EDITS.deleteContour.apply);
        edit(b, EDITS.addContour.apply);
        use(a);
        a.engine.applyDocumentCatchUp(GLYPH, compacted(glyphState(b)));
        expect(reports).toEqual([]);
    });

    test('a parked glyph document is watched too', () => {
        const [a, b] = openPair(high);
        edit(a, EDITS.addContour.apply);
        const mine = stored(a).shapes;
        a.engine._parkGlyphDoc('id-A');
        expect(a.engine._glyphShards.get('id-A').kind).toBe('dormant');
        edit(b, EDITS.insertNode.apply);
        deliver(b, a);
        expect(reports).toHaveLength(high ? 0 : 1);
        if (!high) expect(outline(reports[0].shapes)).toEqual(outline(mine));
    });

    test('several stations of one commit share its id', () => {
        const [a, b] = openPair(high);
        const both = (change) => (drawing) => {
            change(drawing);
            change(drawingOf({ model: window.currentFontModel }, 'M2'));
        };
        edit(a, both(EDITS.addContour.apply));
        edit(b, both(EDITS.insertNode.apply));
        const sent = a.out.splice(0);
        deliver(b, a);
        receive(b, sent);
        expect(reports.map(({ drawingId }) => drawingId).sort()).toEqual([
            'M1',
            'M2'
        ]);
        expect(new Set(reports.map(({ commitId }) => commitId)).size).toBe(1);
        expect(new Set(reports.map(({ windowId }) => windowId))).toEqual(
            new Set([high ? 'B' : 'A'])
        );
    });

    test('only the collided station is reported', () => {
        const [a, b] = openPair(high);
        edit(a, EDITS.addContour.apply, 'M1');
        edit(b, EDITS.insertNode.apply, 'M2');
        const sent = a.out.splice(0);
        deliver(b, a);
        receive(b, sent);
        expect(reports).toEqual([]);
    });

    test('a move made before the loss can’t be undone through it', () => {
        const [a, b] = openPair(high);
        edit(a, (drawing) => {
            drawing.moveShapes([0], 'forward');
        });
        // Its path names a shape by index: another shape now.
        edit(a, (drawing) => {
            path(drawing, 'p').nodes[0].x = -50;
        });
        edit(b, EDITS.addContour.apply);
        deliver(b, a);
        const before = stored(a);
        if (high) return expect(reports).toEqual([]);
        expect(undo(a)).toBeNull();
        expect(stored(a)).toEqual(before);
    });
});

describe('a drawing deleted by a collaborator', () => {
    const removeDrawing = (win) =>
        edit(win, () => win.model.findGlyph('A').removeDrawing(0));

    test('without having seen the edit: reported as its own case', () => {
        const [a, b] = openPair(true);
        edit(a, EDITS.addContour.apply);
        const mine = stored(a).shapes;
        removeDrawing(b);
        deliver(b, a);
        expect(reports).toHaveLength(1);
        expect(reports[0]).toMatchObject({
            cause: 'drawing-deleted',
            drawingId: 'M1'
        });
        expect(outline(reports[0].shapes)).toEqual(outline(mine));
    });

    test('after having seen the edit: nothing was lost unseen', () => {
        const [a, b] = openPair(true);
        edit(a, EDITS.addContour.apply);
        deliver(a, b);
        removeDrawing(b);
        deliver(b, a);
        expect(reports).toEqual([]);
    });

    test.each([
        ['having seen the edit', true, []],
        ['without having seen it', false, ['drawing-recreated']]
    ])('and made again, %s', (_title, seen, causes) => {
        const [a, b] = openPair(true);
        edit(a, EDITS.addContour.apply);
        if (seen) deliver(a, b);
        removeDrawing(b);
        use(b);
        expect(b.engine.undo('A', 'M1')).not.toBeNull();
        expect(stored(b, 'M1')).toBeTruthy();
        use(a);
        a.engine.applyDocumentCatchUp(GLYPH, compacted(glyphState(b)));
        expect(reports.map(({ cause }) => cause)).toEqual(causes);
    });

    test('the author’s own deletion reports nothing later', () => {
        const [a, b] = openPair(true);
        edit(a, EDITS.addContour.apply);
        removeDrawing(a);
        edit(b, EDITS.insertNode.apply, 'M2');
        deliver(b, a);
        expect(reports).toEqual([]);
    });
});

describe('linked windows', () => {
    const FROM_LINKED = { fromLinkedWindow: true };

    test('main reports its linked window’s edit with that window as author', () => {
        const main = openWindow('main', null, 100);
        const state = main.engine.encodeDocumentSet();
        const linked = openWindow('linked', state, 150);
        const other = openWindow('other', state, 900);
        edit(linked, EDITS.addContour.apply);
        const mine = stored(linked).shapes;
        deliver(linked, main, FROM_LINKED);
        edit(other, EDITS.insertNode.apply);
        const packets = deliver(other, main);
        expect(reports).toHaveLength(1);
        expect(reports[0]).toMatchObject({
            windowId: 'linked',
            seenBy: 'main',
            cause: 'collaborator'
        });
        expect(outline(reports[0].shapes)).toEqual(outline(mine));
        receive(linked, packets);
        expect(reports[1]).toMatchObject({
            windowId: 'linked',
            seenBy: 'linked'
        });
        expect(reports[1].item).toEqual(reports[0].item);
    });

    test('an edit relayed after the collaborator’s arrived is found late', () => {
        const main = openWindow('main', null, 100);
        const state = main.engine.encodeDocumentSet();
        const linked = openWindow('linked', state, 150);
        const other = openWindow('other', state, 900);
        edit(linked, EDITS.addContour.apply);
        const mine = stored(linked).shapes;
        edit(other, EDITS.insertNode.apply);
        deliver(other, main);
        expect(reports).toEqual([]);
        deliver(linked, main, FROM_LINKED);
        expect(reports).toHaveLength(1);
        expect(reports[0].windowId).toBe('linked');
        expect(outline(reports[0].shapes)).toEqual(outline(mine));
    });

    test('two windows of one user are told apart from a collaborator', () => {
        const main = openWindow('main', null, 100);
        const linked = openWindow(
            'linked',
            main.engine.encodeDocumentSet(),
            900
        );
        edit(main, EDITS.addContour.apply);
        edit(linked, EDITS.insertNode.apply);
        deliver(linked, main, FROM_LINKED);
        expect(reports).toHaveLength(1);
        expect(reports[0]).toMatchObject({
            windowId: 'main',
            cause: 'own-window'
        });
    });

    // Outside of the history, the undo threw “Cannot write shapes.3.nodes”.
    test.each([
        ['in the shared history', FROM_LINKED],
        ['not in the history', { captureInUndo: false }]
    ])('undo of an edit lost to one %s is refused', (_title, options) => {
        const main = openWindow('main', null, 100);
        const linked = openWindow(
            'linked',
            main.engine.encodeDocumentSet(),
            900
        );
        edit(main, EDITS.addContour.apply);
        edit(linked, EDITS.insertNode.apply);
        deliver(linked, main, options);
        const before = stored(main);
        main.out.length = 0;
        expect(undo(main)).toBeNull();
        expect(main.problems).toEqual(['blocked:collaborator-edit']);
        expect(stored(main)).toEqual(before);
        expect(main.out).toEqual([]);
    });
});
