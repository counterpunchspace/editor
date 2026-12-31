/**
 * Undo and redo find a node, shape, anchor or guide by its stored id, never
 * by its place in a list, which another person’s edit may have shifted
 * (CT-106). Real engines: main, its linked window, and a collaborator. A
 * step whose item is gone is refused, and a refused one changes nothing.
 */
const {
    FROM_LINKED,
    FROM_MAIN,
    clone,
    closeWindows,
    commitDrawing,
    deliver,
    edit,
    fontJson,
    openWindow,
    receive,
    stored,
    use
} = require('./helpers/structural-edits');
const { inspectYjsUpdateV1 } = require('../js/rust-yrs');
const { toWireReplayValues } = require('../js/collaboration-message');

const BLOCKED = 'blocked:collaborator-edit';

beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    closeWindows();
    jest.restoreAllMocks();
});

const shape = (json, id) => json.shapes.find((entry) => entry.id === id);
const node = (json, id) =>
    json.shapes
        .flatMap(({ nodes }) => nodes ?? [])
        .find((entry) => entry.id === id);
const index = (json, id) => json.shapes.findIndex((entry) => entry.id === id);

/** Everything the window’s documents hold. */
const document = (win) => clone(win.engine.captureYDocFontJson());

function replay(win, action = 'undo', station = 'M1') {
    use(win);
    return win.engine[action]('A', station);
}

/** Undo that must be refused, announced, and leave everything alone. */
function expectRefused(win, action = 'undo') {
    const before = document(win);
    const log = win.engine.getChangeLog().length;
    expect(replay(win, action)).toBeNull();
    expect(win.problems).toEqual([BLOCKED]);
    expect(document(win)).toEqual(before);
    expect(win.engine.getChangeLog()).toHaveLength(log);
    expect(win.out).toEqual([]);
}

/** Main, its linked window, and a collaborator, whose structure wins. */
function openThree() {
    const main = openWindow('main');
    const state = main.engine.encodeDocumentSet();
    const linked = openWindow('linked', state, 100);
    const other = openWindow('other', state, 900);
    return { main, linked, other };
}

const CHANGES = {
    'a node': {
        change: (json) => {
            node(json, 'q3').x = 777;
        },
        read: (json) => node(json, 'q3')?.x
    },
    'a component': {
        change: (json) => {
            shape(json, 'c1').transform.translation = [66, 77];
        },
        read: (json) => shape(json, 'c1')?.transform.translation
    },
    'a contour’s data': {
        change: (json) => {
            shape(json, 'q').format_specific = { note: 'mine' };
        },
        read: (json) => shape(json, 'q')?.format_specific
    }
};

describe.each(Object.keys(CHANGES))(
    'the linked window changes %s; main already has a collaborator’s deletion of a shape',
    (name) => {
        const { change, read } = CHANGES[name];

        test.each(['main', 'linked'])('undo and redo in %s', (where) => {
            const { main, linked, other } = openThree();
            const before = read(stored(main));
            edit(other, (d) => d.removeShape(0));
            const deletion = deliver(other, main);
            commitDrawing(linked, change);
            const after = read(stored(linked));
            deliver(linked, main, FROM_LINKED);
            // The linked window undoes before it hears of the deletion.
            if (where === 'main') receive(linked, deletion);
            expect(index(stored(main), 'q')).toBe(0);
            expect(read(stored(main))).toEqual(after);

            const win = where === 'main' ? main : linked;
            expect(replay(win)).not.toBeNull();
            if (win === linked) {
                deliver(linked, main, FROM_LINKED);
                receive(linked, deletion);
            } else deliver(main, linked, FROM_MAIN);
            const undone = stored(main);
            expect(read(undone)).toEqual(before);
            expect(shape(undone, 'p')).toBeUndefined();
            expect(stored(linked)).toEqual(undone);

            expect(replay(main, 'redo')).not.toBeNull();
            expect(read(stored(main))).toEqual(after);
            expect(main.problems).toEqual([]);
        });
    }
);

describe('an undo of node moves in a contour that is gone', () => {
    const moveIn = (win, ids) =>
        commitDrawing(win, (json) => {
            for (const id of ids)
                for (const entry of shape(json, id).nodes) entry.y += 20;
        });
    // The contour before it is longer, so the first places still exist there.
    const remove = (win) => edit(win, (d) => d.removeShape(1));

    test('writes nothing', () => {
        const { main, linked, other } = openThree();
        remove(other);
        deliver(other, main);
        moveIn(linked, ['q']);
        deliver(linked, main, FROM_LINKED);
        expectRefused(main);
    });

    test('writes nothing when it went after them', () => {
        const { main, linked, other } = openThree();
        moveIn(linked, ['q', 'p']);
        deliver(linked, main, FROM_LINKED);
        remove(other);
        deliver(other, main);
        expectRefused(main);
    });

    test('writes only the contour that was there to move', () => {
        const { main, linked, other } = openThree();
        remove(other);
        deliver(other, main);
        const before = document(main);
        moveIn(linked, ['q', 'p']);
        deliver(linked, main, FROM_LINKED);
        expect(node(stored(main), 'p1').y).toBe(20);
        expect(replay(main)).not.toBeNull();
        expect(document(main)).toEqual(before);
    });
});

test.each(['the model', 'the canvas'])(
    'an undo that would bring back what a collaborator deleted at the same time is refused, through %s',
    (way) => {
        const { main, linked, other } = openThree();
        edit(other, (d) => d.removeShape(0));
        deliver(other, main);
        const isKept = ({ id }) => id !== 'q1';
        if (way === 'the canvas')
            commitDrawing(linked, (json) => {
                const contour = shape(json, 'q');
                contour.nodes = contour.nodes.filter(isKept);
            });
        else edit(linked, (d) => d.shapes[1].asPath().removeNode(1));
        deliver(linked, main, FROM_LINKED);
        expect(shape(stored(main), 'p')).toBeUndefined();
        expectRefused(main);
    }
);

describe('after a collaborator’s structural edit', () => {
    test('undo of an added contour deletes that one', () => {
        const { main, linked, other } = openThree();
        edit(other, (d) => d.addPath(true).appendNode(1, 2));
        deliver(other, main);
        let id;
        edit(linked, (d) => {
            const added = d.addPath(true);
            added.appendNode(700, 700);
            ({ id } = added.data);
        });
        deliver(linked, main, FROM_LINKED);
        // The collaborator’s structure won: the contour isn’t there.
        expect(shape(stored(main), id)).toBeUndefined();
        expectRefused(main);
    });

    test('undo and redo of an anchor’s and a guide’s addition', () => {
        const { main, linked, other } = openThree();
        edit(other, (d) => {
            d.removeAnchor(0);
            d.addGuide({ x: 1, y: 1 }, 'theirs');
        });
        const theirs = deliver(other, main);
        edit(linked, (d) => {
            d.addAnchor(11, 22, 'mine');
            d.addGuide({ x: 5, y: 5 }, 'mine');
        });
        deliver(linked, main, FROM_LINKED);
        receive(linked, theirs);
        const names = () => {
            const { anchors, guides } = stored(main);
            return [anchors, guides].map((list) =>
                list.map(({ name }) => name).sort()
            );
        };
        expect(names()).toEqual([['mine'], ['mine', 'theirs']]);
        expect(replay(main)).not.toBeNull();
        expect(names()).toEqual([[], ['theirs']]);
        expect(replay(main, 'redo')).not.toBeNull();
        expect(names()).toEqual([['mine'], ['mine', 'theirs']]);
        deliver(main, linked, FROM_MAIN);
        expect(stored(linked)).toEqual(stored(main));
        expect(main.problems).toEqual([]);
    });

    test('a guide’s and an anchor’s deletion', () => {
        const main = openWindow('main');
        edit(main, (d) => {
            d.addGuide({ x: 1, y: 1 }, 'one');
            d.addGuide({ x: 2, y: 2 }, 'two');
        });
        const state = main.engine.encodeDocumentSet();
        const linked = openWindow('linked', state, 100);
        const other = openWindow('other', state, 900);
        main.out.length = 0;
        edit(other, (d) => d.removeGuide(0));
        const theirs = deliver(other, main);
        edit(linked, (d) => d.removeGuide(1));
        deliver(linked, main, FROM_LINKED);
        receive(linked, theirs);
        const names = () => stored(main).guides.map(({ name }) => name);
        expect(names()).toEqual([]);
        replay(main);
        expect(names()).toEqual(['two']);
        replay(main, 'redo');
        expect(names()).toEqual([]);
        expect(main.problems).toEqual([]);
    });
});

test('kerning, its undo and its redo reach the right station on screen', () => {
    const { main, linked, other } = openThree();
    const kerning = (font) =>
        clone(font.masters).map(({ id, kerning }) => [id, kerning]);
    const added = { ...fontJson().masters[0], id: 'M0' };
    use(other);
    other.engine.recordAdd(['masters', 0], added);
    const addition = deliver(other, main);
    use(linked);
    linked.model.stations[0].kerning = { 'A:b': -20 };
    deliver(linked, main, FROM_LINKED);
    receive(linked, addition);

    const expectKerning = (value) => {
        for (const win of [main, linked])
            for (const font of [win.engine.getDocView(), document(win)])
                expect(kerning(font)).toEqual([
                    ['M0', {}],
                    ['M1', value],
                    ['M2', {}]
                ]);
    };
    expectKerning({ 'A:b': -20 });
    for (const [action, value] of [
        ['undo', {}],
        ['redo', { 'A:b': -20 }]
    ]) {
        use(main);
        expect(main.engine[action]()).not.toBeNull();
        deliver(main, linked, FROM_MAIN);
        expectKerning(value);
    }
    expect(main.problems).toEqual([]);
});

test('a commit writes each moved node once, whatever moved', () => {
    const main = openWindow('main');
    const drop = stored(main);
    const other = openWindow('other', main.engine.encodeDocumentSet(), 900);
    const single = jest.spyOn(main.engine, '_setRoutedYPath');
    edit(main, (drawing) => {
        for (const path of drawing.paths)
            for (const node of path.nodes) {
                node.x += 7.5;
                node.y -= 3;
            }
        // The last write of a coordinate counts.
        drawing.paths[0].nodes[0].x += 1;
    });
    expect(single).not.toHaveBeenCalled();
    const moved = stored(main);
    const before = drop.shapes.flatMap(({ nodes }) => nodes ?? []);
    const after = moved.shapes.flatMap(({ nodes }) => nodes ?? []);
    expect(after.map(({ x, y }) => [x, y])).toEqual(
        before.map(({ x, y }, at) => [x + (at ? 7.5 : 8.5), y - 3])
    );
    const { structCount } = inspectYjsUpdateV1(main.out[0].update);
    // One for each node, and the glyph’s new revision.
    expect(structCount).toBeLessThanOrEqual(before.length + 2);
    deliver(main, other);
    expect(stored(other)).toEqual(moved);
    expect(replay(main)).not.toBeNull();
    expect(stored(main)).toEqual(drop);
});

test('a write that fails half way is taken out again', () => {
    const main = openWindow('main');
    commitDrawing(main, (json) => {
        // These are written together, the others one by one.
        for (const entry of shape(json, 'q').nodes) entry.x += 7;
        json.width += 7;
        json.anchors[0].x += 7;
        json.anchors[0].y += 7;
    });
    const before = document(main);
    const log = main.engine.getChangeLog().length;
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const write = main.engine._setRoutedYPath;
    let writes = 0;
    const spy = jest
        .spyOn(main.engine, '_setRoutedYPath')
        .mockImplementation(function (...args) {
            writes += 1;
            if (writes === 3) throw new Error('disk on fire');
            return write.apply(this, args);
        });
    expect(() => replay(main)).toThrow('disk on fire');
    expect(writes).toBeGreaterThan(3);
    spy.mockRestore();
    expect(document(main)).toEqual(before);
    expect(main.engine.getChangeLog()).toHaveLength(log);
    expect(main.problems).toEqual(['failed:disk on fire']);
    // The document is whole, so undo works once nothing is in the way.
    expect(replay(main)).not.toBeNull();
    expect(node(stored(main), 'q1').x).toBe(450);
});

test('the ids travel between one user’s windows only', () => {
    const { linked } = openThree();
    use(linked);
    linked.engine.beginTransaction('rename', null, {
        compileChangeSource: 'font-info',
        compileEditType: null
    });
    linked.engine.recordChange(['masters', 1, 'name'], 'dflt', 'Bold', 'Fat');
    linked.engine.endTransaction();
    const [packet] = linked.out;
    expect(packet.shared.changes[0].itemIds).toEqual(['M2']);
    // The cloud’s messages stay as they are.
    expect(packet.message.changes[0]).not.toHaveProperty('itemIds');
    expect(toWireReplayValues(packet.shared).changes[0]).not.toHaveProperty(
        'itemIds'
    );
});
