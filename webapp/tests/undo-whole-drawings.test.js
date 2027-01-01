/**
 * Undo and redo of an edit that makes or deletes a whole drawing or glyph,
 * across a user’s two windows and beside a collaborator: what it brings back
 * is all that was there, or it is refused.
 */
const {
    FROM_LINKED,
    FROM_MAIN,
    clone,
    closeWindows,
    correct,
    deliver,
    drawingOf,
    edit,
    openWindow,
    path,
    receive,
    use
} = require('./helpers/structural-edits');

beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => {
    closeWindows();
    jest.restoreAllMocks();
});
function openThree(l = 900, o = 100) {
    const main = openWindow('main');
    const state = main.engine.encodeDocumentSet();
    return {
        main,
        linked: openWindow('linked', state, l),
        other: openWindow('other', state, o)
    };
}
const document = (win) => {
    const f = clone(win.engine.captureYDocFontJson());
    for (const g of f.glyphs) g.layers.sort((a, b) => (a.id < b.id ? -1 : 1));
    return f;
};
const ren = (w, a, b) => w.model.renameGlyphs(new Map([[a, b]]));
const glyph = (win, n = 'A') => win.model.findGlyph(n);
const layer = (win, id) =>
    document(win)
        .glyphs.find((g) => g.name === 'A')
        ?.layers.find((l) => l.id === id);
const ids = (win) =>
    document(win)
        .glyphs.find(({ name }) => name === 'A')
        .layers.map(({ id }) => id);
const CHANGES = {
    'adds a guide': (d) => d.addGuide({ x: 1, y: 2, angle: 0 }),
    'removes its anchor': (d) => d.removeAnchor(0),
    'removes all shapes': (d) => {
        while (d.shapes.length) d.removeShape(0);
    },
    'sets width': (d) => {
        d.width = 901;
    },
    'moves a node': (d) => {
        path(d, d.data.shapes[0].id).nodes[0].x = 555;
    },
    'sets format_specific': (d) => {
        d.format_specific = { 'com.x': { a: 1 } };
    },
    'sets color': (d) => {
        d.color = { r: 1, g: 2, b: 3, a: 255 };
    },
    'sets a location of zero': (d) => {
        d.location = { wght: 0 };
    },
    'sets a zero in format_specific': (d) => {
        d.format_specific = { 'com.x': 0 };
    },
    'sets a black color': (d) => {
        d.color = { r: 0, g: 0, b: 0, a: 0 };
    },
    'sets leftMetricsKey': (d) => {
        d.leftMetricsKey = '=b';
    },
    'adds an anchor': (d) => d.addAnchor(9, 9, 'zz'),
    'makes node smooth': (d) => {
        path(d, d.data.shapes[0].id).nodes[0].smooth = true;
    },
    'shape format_specific': (d) => {
        path(d, d.data.shapes[0].id).format_specific = { foo: 3 };
    },
    'sets a width and unsets anchor name': (d) => {
        d.anchors[0].name = '';
    }
};
const DEL = {
    'deletion': (w) => glyph(w).removeDrawing(0),
    'width and deletion': (w) => {
        drawingOf(w).width = 333;
        glyph(w).removeDrawing(0);
    },
    'move and deletion': (w) => {
        path(drawingOf(w), 'q').nodes[1].x = 900;
        glyph(w).removeDrawing(0);
    }
};
describe.each(Object.keys(DEL))(
    'a collaborator’s change before the linked window’s %s',
    (del) => {
        test.each(Object.keys(CHANGES))(
            'main’s undo brings back: %s',
            (name) => {
                const { main, linked, other } = openThree();
                edit(other, CHANGES[name]);
                edit(linked, () => DEL[del](linked));
                deliver(other, main);
                const before = document(main);
                deliver(linked, main, FROM_LINKED);
                expect(ids(main)).not.toContain('M1');
                use(main);
                expect(main.engine.undo()).not.toBeNull();
                expect(document(main)).toEqual(before);
            }
        );
    }
);
const MAKE = {
    new: (w) => glyph(w).addDrawing(450, { type: 'FreeFloating' }),
    filled: (w) => {
        const d = glyph(w).addDrawing(450, { type: 'FreeFloating' });
        d.width = 460;
        const c = d.addPath(true);
        for (const a of [1, 3, 8]) c.appendNode(a, 2 * a);
        d.addAnchor(7, 8, 'new');
    }
};
describe.each(Object.keys(MAKE))(
    'a %s drawing, undone in the linked window',
    (make) => {
        test.each(Object.keys(CHANGES))(
            'redo brings back or refuses: a collaborator %s',
            (name) => {
                const { main, linked, other } = openThree();
                edit(other, () => {
                    glyph(other).category = 'Mark';
                });
                receive(linked, deliver(other, main));
                edit(main, () => MAKE[make](main));
                receive(other, deliver(main, linked, FROM_MAIN));
                const id = ids(main).find((a) => !['M1', 'M2'].includes(a));
                const was = JSON.stringify(layer(other, id));
                try {
                    edit(other, () =>
                        CHANGES[name](glyph(other).findDrawingById(id))
                    );
                } catch {
                    return;
                }
                if (JSON.stringify(layer(other, id)) === was) return;
                deliver(other, main);
                const changed = document(main);
                use(linked);
                expect(linked.engine.undo()).not.toBeNull();
                deliver(linked, main, FROM_LINKED);
                expect(ids(main)).not.toContain(id);
                use(main);
                // refused or everything comes back
                if (main.engine.redo() !== null)
                    expect(document(main)).toEqual(changed);
            }
        );
    }
);
const fill = (d) => {
    d.width = 460;
    const c = d.addPath(true);
    for (const a of [1, 3, 8]) c.appendNode(a, 2 * a);
};
const free = (w, n = 'A') =>
    glyph(w, n).addDrawing(450, { type: 'FreeFloating' });
const ROUND = {
    'guides': (w) => {
        const d = free(w);
        d.addGuide({ x: 1, y: 2, angle: 0 });
        d.addGuide({ x: 3, y: 2, angle: 9 });
        d.removeGuide(0);
        d.guides[0].pos = { x: 5, y: 6, angle: 7 };
    },
    'insert and remove nodes': (w) => {
        const d = free(w);
        fill(d);
        const c = d.paths[0];
        c.insertNode(1, 60, 25, 'Line');
        c.nodes[2].x = 99;
        c.removeNode(0);
        c.nodes[0].smooth = true;
        c.nodes[1].format_specific = { a: { b: [1, 2] } };
    },
    'reorder': (w) => {
        const d = free(w);
        fill(d);
        fill(d);
        d.addComponent('b');
        d.moveShapes([0], 'forward');
        d.paths[0].nodes[0].x = 5;
        d.removeShape(0);
        d.paths[0]._reverseDirection();
        d.paths[0]._setStartNode(1);
    },
    'format_specific': (w) => {
        const d = free(w);
        d.format_specific = { x: { y: 1 } };
        d.format_specific = { x: { z: 2 } };
        fill(d);
        d.paths[0].format_specific = { k: { 0: 'a' } };
        d.format_specific = undefined;
    },
    'pen': (w) => {
        const d = free(w);
        fill(d);
        d.paths[0].format_specific = {
            'com.counterpunch.pen': {
                defaultWidth: 40,
                penPoints: [
                    { id: 'a', t: 0.1, width: 5 },
                    { id: 'b', t: 0.5, width: 6 }
                ]
            }
        };
        d.paths[0].format_specific = {
            'com.counterpunch.pen': {
                defaultWidth: 40,
                penPoints: [{ id: 'b', t: 0.5, width: 9 }]
            }
        };
    },
    'background': (w) => {
        const d = free(w);
        fill(d);
        const b = glyph(w).addBackgroundDrawing(d);
        fill(b);
        b.paths[0].nodes[0].x = 42;
    },
    'background of deleted': (w) => {
        const b = glyph(w).addBackgroundDrawing(drawingOf(w));
        fill(b);
        path(drawingOf(w), 'q').nodes[0].x = 1;
        glyph(w).removeDrawing(0);
    },
    'make change delete': (w) => {
        const d = free(w);
        fill(d);
        glyph(w).removeDrawing(
            glyph(w).drawings.findIndex((x) => x.id === d.id)
        );
        glyph(w).category = 'Base';
    },
    'rename and make': (w) => {
        ren(w, 'A', 'Z');
        const d = free(w, 'Z');
        fill(d);
    },
    'make and rename': (w) => {
        const d = free(w);
        fill(d);
        ren(w, 'A', 'Z');
        d.width = 470;
        d.paths[0].nodes[0].x = 71;
    },
    'smooth, closed, type': (w) => {
        const d = free(w);
        fill(d);
        d.paths[0].closed = false;
        d.paths[0].nodes[1].nodetype = 'Curve';
        d.location = { wght: 3 };
        d.location = { wght: 4 };
        d.station = { type: 'DefaultForMaster', master: 'M1' };
    },
    'change a lot then delete': (w) => {
        const d = drawingOf(w);
        path(d, 'q').insertNode(2, 460, 25, 'Line');
        path(d, 'p').nodes[1].x = 3;
        d.removeShape(0);
        d.addAnchor(3, 3, 'k');
        d.removeAnchor(0);
        d.addGuide({ x: 1, y: 2, angle: 0 });
        d.shapes[1].asComponent().transform = {
            translation: [9, 9],
            scale: [1, 1],
            rotation: 0,
            skew: [0, 0],
            order: 'RestOfTheWorld'
        };
        d.format_specific = { a: 1 };
        glyph(w).removeDrawing(0);
    },
    'new glyph': (w) => {
        const g = w.model.addGlyph('N');
        const d = g.addDrawing(300, { type: 'DefaultForMaster', master: 'M1' });
        fill(d);
        g.codepoints = [300];
        g.production_name = 'uniN';
    },
    'glyph changed and deleted': (w) => {
        drawingOf(w).width = 5;
        path(drawingOf(w), 'q').nodes[0].x = 7;
        glyph(w).category = 'Base';
        w.model.removeGlyph('A');
    },
    'glyph renamed and deleted': (w) => {
        drawingOf(w).width = 5;
        ren(w, 'A', 'Z');
        w.model.removeGlyph('Z');
    },
    'glyph drawing made and glyph deleted': (w) => {
        fill(free(w));
        glyph(w).removeDrawing(0);
        w.model.removeGlyph('A');
    }
};
describe.each([
    ['in the list', false],
    ['dropped from the list', true]
])('an edit near a collaborator’s change, %s', (_k, dropped) => {
    describe.each([
        ['main', 'linked'],
        ['linked', 'main']
    ])('made in %s, undone in %s', (owner, undoer) => {
        test.each(Object.keys(ROUND))('%s', (name) => {
            const wins = openThree();
            const { main, linked, other } = wins;
            edit(other, () => {
                glyph(other).category = 'Mark';
            });
            receive(linked, deliver(other, main));
            if (dropped)
                for (const w of [main, linked])
                    w.engine._droppedCollaboratorTouchMaxSeq = -1;
            const own = wins[owner],
                its = wins[undoer];
            const [fo, fi] =
                owner === 'main'
                    ? [FROM_MAIN, FROM_LINKED]
                    : [FROM_LINKED, FROM_MAIN];
            const before = document(own);
            edit(own, () => ROUND[name](own));
            const edited = document(own);
            deliver(own, its, fo);
            correct(main, linked);
            for (let r = 0; r < 2; r += 1) {
                use(its);
                const u = its.engine.undo();
                expect([r, 'undo', u !== null, its.problems]).toEqual([
                    r,
                    'undo',
                    true,
                    []
                ]);
                expect(document(its)).toEqual(before);
                deliver(its, own, fi);
                use(own);
                const d = own.engine.redo();
                expect([r, 'redo', d !== null, own.problems]).toEqual([
                    r,
                    'redo',
                    true,
                    []
                ]);
                expect(document(own)).toEqual(edited);
                deliver(own, its, fo);
            }
        });
    });
});
const OWN = {
    'replaces record': (w) => {
        const d = drawingOf(w);
        d.width = 340;
        const j = clone(layer(w, 'M1'));
        j.width = 345;
        j.anchors = [{ id: 'nn', name: 'k', x: 1, y: 1 }];
        glyph(w)._replaceDrawingRecord('M1', j);
        glyph(w).findDrawingById('M1').width = 350;
    },
    'deletes and adds again': (w) => {
        drawingOf(w).width = 340;
        glyph(w).removeDrawing(0);
        fill(
            glyph(w).addDrawing(300, { type: 'DefaultForMaster', master: 'M1' })
        );
    },
    'adds, moves and deletes glyph': (w) => {
        drawingOf(w).width = 5;
        path(drawingOf(w), 'q').nodes[0].x = 7;
        w.model.removeGlyph('A');
    },
    'plain glyph delete': (w) => {
        w.model.removeGlyph('A');
    }
};
const MORE = {
    ...CHANGES,
    'glyph category': (d) => {
        d.parent().category = 'Mark';
    },
    'glyph note': (d) => {
        d.parent().production_name = 'x';
    },
    'other drawing width': (d) => {
        d.parent().drawings[1].width = 777;
    },
    'other drawing color': (d) => {
        d.parent().drawings[1].color = { r: 1, g: 2, b: 3, a: 255 };
    },
    'adds a drawing': (d) => {
        d.parent().addDrawing(123, { type: 'FreeFloating' });
    },
    'removes M2': (d) => {
        d.parent().removeDrawing(1);
    }
};
describe.each(Object.keys(OWN))(
    'the linked window %s at the same time',
    (own) => {
        describe.each([
            [900, 100],
            [100, 900]
        ])('client ids %i and %i', (l, o) => {
            test.each(Object.keys(MORE))(
                'a collaborator %s: both windows undo and redo',
                (name) => {
                    const { main, linked, other } = openThree(l, o);
                    edit(other, MORE[name]);
                    edit(linked, () => OWN[own](linked));
                    const move = deliver(other, main);
                    const before = document(main);
                    deliver(linked, main, FROM_LINKED);
                    const after = document(main);
                    receive(linked, move);
                    correct(main, linked);
                    expect(document(linked)).toEqual(after);
                    for (const w of [main, linked]) {
                        const [x, fx] =
                            w === main
                                ? [linked, FROM_MAIN]
                                : [main, FROM_LINKED];
                        use(w);
                        const r = w.engine.undo();
                        expect([w.name, w.problems, r !== null]).toEqual([
                            w.name,
                            [],
                            true
                        ]);
                        expect([w.name, 'undo', document(w)]).toEqual([
                            w.name,
                            'undo',
                            before
                        ]);
                        deliver(w, x, fx);
                        use(w);
                        expect(w.engine.redo()).not.toBeNull();
                        expect([w.name, 'redo', document(w)]).toEqual([
                            w.name,
                            'redo',
                            after
                        ]);
                        deliver(w, x, fx);
                    }
                }
            );
        });
    }
);
