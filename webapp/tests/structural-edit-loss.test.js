/**
 * A structural edit that a simultaneous one replaced is reported to its
 * author, and nothing else is (CT-95).
 */
const {
    EDITS,
    GLYPH,
    SUCCESSIVE_PAIRS,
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
const { MAX_WATCHED_EDITS } = require('../js/structural-edit-watch');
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

    test.each([
        ['is gone with it: no loss', [], 'added', 0],
        ['and more: a loss', [EDITS.insertNode.apply], 'added', 1],
        ['that is still there: a loss', [], 'q', 1],
        ['that both removed: a loss', [], 'q', 1, 'deleteContour']
    ])(
        'after a compacted catch-up, a removed contour %s',
        (_what, more, removed, count, theirs = 'reverse') => {
            const [a, b] = openPair(true);
            const c = openWindow(
                'C',
                a.engine.encodeDocumentSet(),
                high ? 950 : 50
            );
            edit(a, EDITS.smooth.apply);
            deliver(a, b);
            edit(b, EDITS.addContour.apply);
            use(c);
            // It never sees what the drawing was before the contour came.
            c.engine.applyDocumentCatchUp(GLYPH, compacted(glyphState(b)));
            edit(c, (d) => {
                const index = d.data.shapes.findIndex(({ id }) =>
                    removed === 'q' ? id === 'q' : !/^(p|q|c1)$/.test(id)
                );
                d.removeShape(index);
            });
            for (const change of more) edit(c, change);
            edit(a, EDITS[theirs].apply);
            deliver(a, c);
            expect(EDITS[theirs].present(stored(c))).toBe(true);
            expect(stored(c)).toEqual(stored(a));
            expect(reports.map(({ windowId }) => windowId)).toEqual(
                Array(count).fill('C')
            );
        }
    );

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
    ])('undo of an edit lost to one %s is refused', (title, options) => {
        const main = openWindow('main', null, 100);
        const linked = openWindow(
            'linked',
            main.engine.encodeDocumentSet(),
            900
        );
        edit(main, EDITS.addContour.apply);
        edit(linked, EDITS.insertNode.apply);
        deliver(linked, main, options);
        // The edit that won is the last in a shared history, and comes first.
        if (title === 'in the shared history')
            expect(undo(main)).not.toBeNull();
        const before = stored(main);
        main.out.length = 0;
        expect(undo(main)).toBeNull();
        expect(main.problems).toEqual(['blocked:collaborator-edit']);
        expect(stored(main)).toEqual(before);
        expect(main.out).toEqual([]);
    });

    test('two edits in a row, in every pairing, reach main unharmed', () => {
        for (const [first, second] of SUCCESSIVE_PAIRS) {
            const main = openWindow('main', null, 900);
            const linked = openWindow(
                'linked',
                main.engine.encodeDocumentSet(),
                100
            );
            edit(linked, EDITS[first].apply);
            deliver(linked, main, FROM_LINKED);
            edit(linked, EDITS[second].apply);
            deliver(linked, main, FROM_LINKED);
            expect(stored(main)).toEqual(stored(linked));
            edit(main, EDITS.smooth.apply);
            closeWindows();
        }
        expect(reports).toEqual([]);
    });

    test('a drawing deleted in one of them blames nobody', () => {
        const main = openWindow('main', null, 900);
        const linked = openWindow(
            'linked',
            main.engine.encodeDocumentSet(),
            100
        );
        edit(main, EDITS.addContour.apply);
        edit(linked, () => linked.model.findGlyph('A').removeDrawing(0));
        deliver(linked, main, FROM_LINKED);
        expect(reports).toHaveLength(1);
        expect(reports[0]).toMatchObject({
            windowId: 'main',
            cause: 'drawing-deleted'
        });
    });
});

describe('a glyph deleted by a collaborator', () => {
    test.each([
        ['live', 'applyRemoteUpdate'],
        ['catch-up', 'applyDocumentCatchUp'],
        ['checkpoint', 'applyDocumentCheckpoint']
    ])('is reported when the catalog says so first (%s)', (_title, method) => {
        const [a, b] = openPair(true);
        edit(a, EDITS.addContour.apply);
        const mine = stored(a).shapes;
        edit(b, () => b.model.removeGlyph('A'));
        const packet = b.out.find(({ documentId }) => documentId === GLYPH);
        use(a);
        a.engine._isTombstonedGlyphDocument = (id) => id === GLYPH;
        if (method === 'applyRemoteUpdate') receive(a, [packet]);
        else a.engine[method](GLYPH, packet.update);
        expect(reports).toHaveLength(1);
        expect(reports[0]).toMatchObject({
            glyphName: 'A',
            cause: 'drawing-deleted'
        });
        expect(outline(reports[0].shapes)).toEqual(outline(mine));
    });

    test('and is not when they had seen the edit', () => {
        const [a, b] = openPair(true);
        edit(a, EDITS.addContour.apply);
        deliver(a, b);
        edit(b, EDITS.insertNode.apply);
        deliver(b, a);
        edit(b, () => b.model.removeGlyph('A'));
        const packet = b.out.find(({ documentId }) => documentId === GLYPH);
        use(a);
        a.engine._isTombstonedGlyphDocument = (id) => id === GLYPH;
        a.engine.applyDocumentCheckpoint(GLYPH, packet.update);
        expect(reports).toEqual([]);
    });
});

describe('the watch', () => {
    /** Counts what is asked of a’s glyph document. */
    function countCalls(win) {
        const doc = win.engine._docForId(GLYPH);
        const calls = {};
        for (const name of [
            'structureEntries',
            'structureEntryStates',
            'mapEntryRelation'
        ]) {
            const ask = doc[name];
            calls[name] = 0;
            doc[name] = (...args) => {
                calls[name] += 1;
                return ask(...args);
            };
        }
        return calls;
    }

    test('asks nothing on a move, and once before and after an edit', () => {
        const [a, b] = openPair(true);
        for (let turn = 0; turn < 60; turn += 1)
            edit(a, (drawing) => {
                path(drawing, 'p').nodes[4].smooth = turn % 2 === 0;
            });
        deliver(a, b);
        const calls = countCalls(a);
        for (let turn = 0; turn < 5; turn += 1) {
            edit(b, (drawing) => {
                path(drawing, 'p').nodes[1].x = 1000 + turn;
            });
            deliver(b, a);
        }
        expect(calls).toEqual({
            structureEntries: 0,
            structureEntryStates: 0,
            mapEntryRelation: 0
        });
        edit(b, EDITS.insertNode.apply);
        deliver(b, a);
        expect(calls).toEqual({
            structureEntries: 1,
            structureEntryStates: 2,
            mapEntryRelation: 0
        });
    });

    test('holds a script’s edits of a whole font', () => {
        const [a, b] = openPair(false);
        edit(a, EDITS.addContour.apply);
        const [{ update }] = a.out;
        const author = { windowId: 'A', commitId: 'script' };
        // 2,000 glyphs at three stations.
        for (let index = 0; index < 6000; index += 1)
            a.engine._structuralEdits.noteOwnEdit(
                `glyph:other-${index}`,
                update,
                author,
                'relayed'
            );
        edit(b, EDITS.insertNode.apply);
        deliver(b, a);
        expect(reports).toHaveLength(1);
    });

    test('says which edits it stops watching', () => {
        const [a] = openPair(false);
        edit(a, EDITS.addContour.apply);
        const [{ update }] = a.out;
        const author = { windowId: 'A', commitId: 'script' };
        window.__collabTrace = { enabled: true, entries: [] };
        try {
            for (let index = 0; index < MAX_WATCHED_EDITS; index += 1)
                a.engine._structuralEdits.noteOwnEdit(
                    `glyph:other-${index}`,
                    update,
                    author,
                    'relayed'
                );
            const dropped = window.__collabTrace.entries.filter(
                ({ kind }) => kind === 'structural-edits-unwatched'
            );
            expect(dropped).toHaveLength(1);
            expect(dropped[0].glyphs).toEqual(['A']);
            expect(dropped[0].detail.items).toHaveLength(1);
        } finally {
            delete window.__collabTrace;
        }
    });

    test('forgets an edit whose document was replaced without it', () => {
        const [a, b] = openPair(false);
        const room = glyphState(a);
        edit(a, EDITS.addContour.apply);
        use(a);
        a.engine._teardownGlyphShard('id-A');
        a.engine.applyDocumentCatchUp(GLYPH, room);
        a.engine._docForId(GLYPH).clientID = 101;
        edit(a, EDITS.insertNode.apply);
        const mine = stored(a).shapes;
        edit(b, EDITS.reverse.apply);
        deliver(b, a);
        expect(reports).toHaveLength(1);
        expect(outline(reports[0].shapes)).toEqual(outline(mine));
    });

    test('that fails leaves the write it watched alone', () => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const [a, b] = openPair(false);
        edit(a, EDITS.addContour.apply);
        a.engine._docForId(GLYPH).structureEntryStates = () => {
            throw new Error('unreadable');
        };
        edit(b, EDITS.insertNode.apply);
        deliver(b, a);
        expect(stored(a)).toEqual(stored(b));
        expect(reports).toEqual([]);
        expect(
            structuralEditWatchFailures.splice(0).map(({ stage }) => stage)
        ).toEqual(['before']);
        edit(a, EDITS.smooth.apply);
        deliver(a, b);
        expect(stored(a)).toEqual(stored(b));
    });
});

describe.each([
    ['the first edit wins', true],
    ['the second edit wins', false]
])('two people make the same edit, %s', (_title, firstWins) => {
    const { apply, present } = EDITS.deleteNode;

    /**
     * The loser has both edits, and has lost nothing yet. The winner has not
     * seen the other’s: undo is refused once it has.
     */
    function twins() {
        const [a, b] = openPair(firstWins);
        edit(a, apply);
        edit(b, apply);
        const mine = outline(stored(a).shapes);
        const [winner, loser] = firstWins ? [a, b] : [b, a];
        deliver(winner, loser);
        expect(takeReports()).toEqual([]);
        return { winner, loser, mine };
    }
    const told = (loser, mine) => {
        expect(present(stored(loser))).toBe(false);
        expect(reports).toHaveLength(1);
        expect(reports[0]).toMatchObject({
            windowId: loser.name,
            seenBy: loser.name,
            cause: 'collaborator'
        });
        expect(outline(reports[0].shapes)).toEqual(mine);
    };

    test('who undoes it takes it from the other, who is told once', () => {
        const { winner, loser, mine } = twins();
        expect(undo(winner)).not.toBeNull();
        deliver(winner, loser);
        told(loser, mine);
        edit(winner, EDITS.smooth.apply);
        deliver(winner, loser);
        expect(reports).toHaveLength(1);
    });

    test('also when an edit follows the undo in the same batch', () => {
        const { winner, loser, mine } = twins();
        expect(undo(winner)).not.toBeNull();
        edit(winner, EDITS.addContour.apply);
        const packets = winner.out.splice(0);
        use(loser);
        loser.engine.applyRemoteUpdate(
            packets.map(({ update }) => update),
            undefined,
            packets.map(({ message }) => JSON.parse(JSON.stringify(message))),
            GLYPH,
            { captureInUndo: false, fromCollaborator: true }
        );
        told(loser, mine);
    });

    test('an undo that is taken back tells nobody', () => {
        const { winner, loser } = twins();
        expect(undo(winner)).not.toBeNull();
        use(winner);
        winner.engine.redo('A', 'M1');
        const packets = winner.out.splice(0);
        use(loser);
        loser.engine.applyRemoteUpdate(
            packets.map(({ update }) => update),
            undefined,
            packets.map(({ message }) => JSON.parse(JSON.stringify(message))),
            GLYPH,
            { captureInUndo: false, fromCollaborator: true }
        );
        expect(present(stored(loser))).toBe(true);
        expect(reports).toEqual([]);
    });

    test('an edit built on the one that stands tells nobody', () => {
        const { winner, loser } = twins();
        edit(winner, EDITS.addContour.apply);
        deliver(winner, loser);
        expect(present(stored(loser))).toBe(true);
        expect(reports).toEqual([]);
    });

    test('a third edit that replaces the one that stands is told to both', () => {
        const third = [];
        const [a, b] = openPair(firstWins);
        const c = openWindow('C', a.engine.encodeDocumentSet(), 5000);
        edit(c, EDITS.addContour.apply);
        third.push(...c.out.splice(0));
        for (const win of [a, b]) edit(win, apply);
        const packets = [a.out.splice(0), b.out.splice(0)];
        receive(b, packets[0]);
        receive(a, packets[1]);
        expect(reports).toEqual([]);
        for (const win of [a, b]) receive(win, third);
        expect(
            reports.map(({ windowId, seenBy }) => [windowId, seenBy])
        ).toEqual([
            ['A', 'A'],
            ['B', 'B']
        ]);
    });

    test('who deletes the drawing after seeing either tells nobody', () => {
        const [a, b] = openPair(firstWins);
        const c = openWindow('C', a.engine.encodeDocumentSet(), 5000);
        for (const win of [a, b]) edit(win, apply);
        const packets = [a.out.splice(0), b.out.splice(0)];
        const [loser, seen, unseen] = firstWins
            ? [b, packets[1], packets[0]]
            : [a, packets[0], packets[1]];
        receive(loser, unseen);
        receive(c, seen);
        edit(c, () => {
            const glyph = c.model.findGlyph('A');
            glyph.removeDrawing(
                glyph.drawings.findIndex(({ id }) => id === 'M1')
            );
        });
        deliver(c, loser);
        expect(stored(loser)).toBeUndefined();
        expect(reports).toEqual([]);
    });

    test('who goes on from it is not told of a later undo by themselves', () => {
        const { winner, loser } = twins();
        edit(loser, EDITS.addContour.apply);
        expect(undo(loser)).not.toBeNull();
        deliver(loser, winner);
        edit(winner, EDITS.smooth.apply);
        deliver(winner, loser);
        expect(reports).toEqual([]);
    });
});

test('one user’s windows make the same edit, and one takes it back', () => {
    const main = openWindow('main', null, 100);
    const linked = openWindow('linked', main.engine.encodeDocumentSet(), 900);
    const own = { fromLinkedWindow: true };
    edit(main, EDITS.deleteNode.apply);
    edit(linked, EDITS.deleteNode.apply);
    deliver(linked, main, own);
    expect(undo(linked)).not.toBeNull();
    deliver(linked, main, own);
    expect(EDITS.deleteNode.present(stored(main))).toBe(false);
    expect(reports).toEqual([]);
});

/** Blocks written over each other in a circle, and a structure over them. */
function circle(clients) {
    const text = [...Buffer.from('{"v":1,"g":1,"shapes":[]}')];
    const structure = [0x88, clients[0], 0, 1, 119, text.length, ...text];
    const blocks = clients.map((client, index) => {
        const over = clients[(index + 1) % clients.length];
        const deleted = [0x81, over, 0, 1];
        return index
            ? [1, client, 0, ...deleted]
            : [2, client, 0, ...deleted, ...structure];
    });
    return Uint8Array.from([clients.length, ...blocks.flat(), 0]);
}

test.each([
    ['one block', [77]],
    ['two clients’ blocks', [77, 78]]
])('a malformed packet, %s in a circle, ends', (_title, clients) => {
    for (const level of ['warn', 'error'])
        jest.spyOn(console, level).mockImplementation(() => {});
    const [a, b] = openPair(false);
    edit(a, EDITS.addContour.apply);
    const before = stored(a);
    const kinds = [];
    window.__collabTrace = {
        enabled: true,
        entries: { length: 0, push: ({ kind }) => kinds.push(kind) }
    };
    use(a);
    try {
        a.engine.applyDocumentCatchUp(GLYPH, circle(clients));
    } catch (error) {
        // The gate’s to refuse, not the watch’s.
        expect(error.name).toBe('ClockGapError');
    }
    delete window.__collabTrace;
    expect(kinds).toContain('structural-edit-update-unreadable');
    expect(stored(a)).toEqual(before);
    if (clients.length > 1) return;
    // The document took it, and the watch goes on.
    edit(b, EDITS.insertNode.apply);
    deliver(b, a);
    expect(reports).toHaveLength(1);
});
