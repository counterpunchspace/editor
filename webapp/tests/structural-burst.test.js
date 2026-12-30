/**
 * The cloud fuzz’s burst of simultaneous edits (`helpers/structural-burst.ts`)
 * on two real engines: its canvas driver, its notes, and that its checks find
 * what they are there to find.
 */
const {
    AT,
    openStructuralCanvas
} = require('./helpers/canvas-structural-commands');
const {
    BURST_MOVES,
    BURST_STRUCTURES,
    checkStructuralBurst,
    installStructuralBurst,
    planStructuralBurst
} = require('./helpers/structural-burst');
const {
    installStructuralEditNotices
} = require('../js/structural-edit-notices');

let c;
let windows;
let notes;
let listeners;
beforeEach(() => {
    window.__collabTrace = { enabled: true, entries: [] };
});
afterEach(() => {
    for (const call of listeners ?? []) window.removeEventListener(...call);
    c?.close();
    c = null;
    delete window.runBridgeUndoRedo;
    delete window.__collabTrace;
    delete window.__structuralBurst;
    delete window.windowSync;
});

/** `isLoser`: the canvas’s structural edits lose to simultaneous ones. */
function open(isLoser = true) {
    c = openStructuralCanvas({
        clientIds: isLoser ? { canvas: 5, peer: 900 } : { canvas: 900, peer: 5 }
    });
    installStructuralEditNotices();
    // The rest of it repaints and compiles.
    window.runBridgeUndoRedo = async (action, name, _root, drawingId) =>
        c.engine[action](name, drawingId);
    windows = {};
    notes = { writes: [], losses: [], problems: [] };
    const listen = jest.spyOn(window, 'addEventListener');
    for (const [place, [name, engine]] of [
        ['I', c.engine],
        ['M', c.peer]
    ].entries()) {
        window.patchSyncEngine = engine;
        installStructuralBurst({
            windowName: name,
            glyphName: 'n',
            place,
            places: 2
        });
        windows[name] = window.__structuralBurst;
    }
    listeners = listen.mock.calls.slice();
    listen.mockRestore();
    window.patchSyncEngine = c.engine;
    window.windowSync = {
        peers: new Set([c.engine.windowId, c.peer.windowId])
    };
}
const act = (kind, target = 0.3, how = 0.3) =>
    windows.I.act({ kind, target, how });
/** The collaborator, who has no canvas here. */
const peer = (kind, change, targets = []) =>
    windows.M.noteAs(kind, async (aimAt) => {
        aimAt(targets);
        c.collaborator('n', change);
        return 'done';
    });
const insertByPeer = () =>
    peer('insert-point', (drawing) =>
        drawing.shapes[AT.square].nodes.splice(1, 0, {
            x: 400,
            y: 90,
            nodetype: 'Line',
            smooth: false
        })
    );

function judge(change = () => {}) {
    const states = {};
    const lossesBefore = notes.losses.length;
    for (const [name, driver] of Object.entries(windows)) {
        const taken = driver.takeNotes();
        // One page hears of both people’s losses.
        const own = [...notes.writes, ...taken.writes]
            .filter(({ window: writer }) => writer === name)
            .flatMap(({ structures }) => structures.map(({ item }) => item));
        taken.losses = taken.losses.filter(
            ({ isShown, item }) => isShown || own.includes(item)
        );
        for (const key of Object.keys(notes)) notes[key].push(...taken[key]);
        // Both engines are in one page, which has the canvas of one of them.
        states[name] = { ...driver.state(), drift: [] };
    }
    const round = {
        losses: notes.losses.slice(lossesBefore),
        notices: { I: states.I.notices }
    };
    change(notes, states, round);
    return checkStructuralBurst(notes, states, round);
}

test('a seed gives the same plan, and seeds differ', () => {
    expect(planStructuralBurst(17001)).toEqual(planStructuralBurst(17001));
    expect(planStructuralBurst(17001)).not.toEqual(planStructuralBurst(17002));
    const kinds = new Set(
        Array.from({ length: 5 }, (_, seed) => planStructuralBurst(seed))
            .flat()
            .flatMap(({ actions }) => Object.values(actions).flat())
            .map(({ kind }) => kind)
    );
    expect([...kinds].sort()).toEqual(
        [...BURST_STRUCTURES, ...BURST_MOVES, 'undo'].sort()
    );
});

describe.each([...BURST_STRUCTURES, ...BURST_MOVES])('%s', (kind) => {
    test.each([0.05, 0.35, 0.65, 0.95])('at %f, then undo', async (target) => {
        open();
        const before = windows.I.state();
        expect(await act(kind, target, target)).not.toMatch(/refused|nothing/);
        const after = windows.I.state();
        expect(judge()).toEqual([]);
        // The backmost shape can’t go further back.
        if (after.clocks !== before.clocks) await act('undo');
        else expect(kind).toBe('z-order');
        expect(judge()).toEqual([]);
        const structure = ({ drawings }) =>
            JSON.parse(drawings.M1.structure).shapes;
        expect(structure(windows.I.state())).toEqual(structure(before));
    });
});

describe.each([true, false])('at once (canvas loses: %s)', (isLoser) => {
    test.each(BURST_STRUCTURES)('%s and an insertion', async (kind) => {
        open(isLoser);
        c.part();
        await act(kind, 0.4, 0.1);
        await act('move-anchor');
        await insertByPeer();
        await c.meet('peer');
        const { notices } = windows.I.state();
        expect(notices).toHaveLength(isLoser ? 1 : 0);
        expect(judge()).toEqual([]);
        windows.I.dismissNotices();
        expect(windows.I.state().notices).toEqual([]);
    });
});

/** The same edits for the collaborator, on a drawing’s JSON. */
const peerEdits = {
    'insert-point': (drawing, target) => {
        const { nodes } = pathAt(drawing, target);
        nodes.splice(1, 0, { ...nodes[0], id: undefined, nodetype: 'Line' });
    },
    'delete-point': (drawing, target) => {
        const path = pathAt(drawing, target);
        return path.nodes.length > 3 ? [path.nodes.splice(1, 1)[0].id] : [];
    },
    'delete-contour': (drawing, target) => {
        const path = pathAt(drawing, target);
        drawing.shapes.splice(drawing.shapes.indexOf(path), 1);
        return [path.id, ...path.nodes.map(({ id }) => id)];
    },
    'add-contour': (drawing, target) => {
        const at = (x, y) => ({ x, y, nodetype: 'Line', smooth: false });
        const x = Math.round(target * 900);
        drawing.shapes.push({
            closed: true,
            nodes: [at(x, 0), at(x + 9, 0), at(x + 9, 9), at(x, 9)]
        });
    },
    'reverse': (drawing, target) => {
        pathAt(drawing, target).nodes.reverse();
    },
    'start-point': (drawing, target) => {
        const { nodes } = pathAt(drawing, target);
        nodes.push(nodes.shift());
    },
    'z-order': (drawing) => {
        drawing.shapes.push(drawing.shapes.shift());
    },
    'move-point': (drawing, target) => {
        const { nodes } = pathAt(drawing, target);
        nodes[0].y += 3;
        return [nodes[0].id];
    },
    'move-component': (drawing) => {
        const component = drawing.shapes.find(({ nodes }) => !nodes);
        if (!component) return [];
        component.transform.translation[0] += 3;
        return [component.id];
    },
    'move-anchor': (drawing) => {
        drawing.anchors[0].x += 3;
        return [drawing.anchors[0].id];
    }
};
const pathAt = ({ shapes }, target) => {
    // Curves are left alone: these edits know nothing of handles.
    const paths = shapes.filter(({ nodes }) =>
        nodes?.every(({ nodetype }) => nodetype === 'Line')
    );
    return paths[Math.floor(target * paths.length)];
};

describe.each([true, false])('whole bursts (canvas loses: %s)', (isLoser) => {
    test.each(Array.from({ length: 12 }, (_, seed) => seed + 1))(
        'seed %i',
        async (seed) => {
            open(isLoser);
            for (const { name, actions } of planStructuralBurst(seed)) {
                const steps = [];
                c.part();
                for (const action of [...actions.I, ...actions.L2])
                    steps.push(`I ${await windows.I.act(action)}`);
                for (const { kind, target } of actions.O2) {
                    if (kind === 'undo') continue;
                    await windows.M.noteAs(kind, async (aimAt) => {
                        c.collaborator('n', (drawing) => {
                            const isOnAnything = /anchor|component|add|order/;
                            if (pathAt(drawing, 0) || isOnAnything.test(kind))
                                aimAt(peerEdits[kind](drawing, target) ?? []);
                        });
                        return null;
                    });
                    steps.push(`M ${kind}`);
                }
                await c.meet(seed % 2 ? 'peer' : 'canvas');
                expect({ name, steps, wrong: judge() }).toEqual({
                    name,
                    steps,
                    wrong: []
                });
                windows.I.dismissNotices();
            }
            // Undo writes over what the other did, and may not touch it.
            await act('undo');
            expect(judge()).toEqual([]);
        }
    );
});

describe('what the checks find', () => {
    const lose = async () => {
        open();
        c.part();
        await act('insert-point');
        await act('move-anchor');
        await insertByPeer();
        await c.meet('peer');
    };
    test('a lost edit that nobody is told of', async () => {
        await lose();
        expect(
            judge((notes, _states, round) => {
                notes.losses = round.losses = [];
                round.notices = {};
            })
        ).toEqual([
            expect.stringMatching(/^I lost .* in M1 and wasn’t told of it$/)
        ]);
    });
    test('a lost edit without a notice', async () => {
        await lose();
        expect(
            judge((_notes, _states, round) => (round.notices.I = []))
        ).toEqual(['I lost an edit and shows no notice']);
    });
    test('a notice without a loss', async () => {
        open();
        await act('insert-point');
        const { item } = c.engine
            ._docForId(c.engine.glyphDocumentIdForName('n'))
            .structureEntries()
            .find(({ drawing }) => drawing === 'M1');
        window.dispatchEvent(
            new CustomEvent('structural-edit-lost', {
                detail: {
                    documentId: c.engine.glyphDocumentIdForName('n'),
                    glyphName: 'n',
                    drawingId: 'M1',
                    windowId: c.engine.windowId,
                    commitId: 'x',
                    item,
                    lost: [[...item, 1]],
                    cause: 'collaborator',
                    shapes: []
                }
            })
        );
        expect(judge()).toEqual([
            expect.stringMatching(/^I was told of .*, which was still there$/)
        ]);
    });
    test('a lost move', async () => {
        open();
        await act('move-anchor');
        expect(
            judge((_notes, states) => {
                for (const { drawings } of Object.values(states))
                    for (const id of Object.keys(drawings.M1.anchors))
                        drawings.M1.anchors[id] = 'elsewhere';
            })
        ).toEqual([expect.stringMatching(/^M1 anchor .* is at elsewhere/)]);
    });
    test('an undo that takes a collaborator’s point', async () => {
        open();
        await insertByPeer();
        await windows.I.noteAs('undo', () => {
            const model = c.model('n');
            c.engine.beginTransaction('x', null, {
                compileChangeSource: 'keyboard-outline',
                compileEditType: null
            });
            model.shapes[AT.square].asPath().removeNode(1);
            c.engine.endTransaction();
        });
        expect(judge()).toEqual([
            expect.stringMatching(
                /^I: undo in M1 removed .* and added nothing$/
            )
        ]);
    });
    test('an edit that takes a collaborator’s move back', async () => {
        open();
        await peer(
            'move-point',
            (drawing) => {
                drawing.shapes[AT.square].nodes[0].x += 40;
            },
            ['square0']
        );
        await windows.I.noteAs('reverse', () => {
            c.model('n').shapes[AT.square].asPath().nodes[0].x -= 40;
        });
        expect(judge()).toEqual([
            'I: reverse moved M1 node square0 from 340 100 to 300 100'
        ]);
    });
    test('windows that differ, and drawings with holes', async () => {
        open();
        expect(
            judge((_notes, { M }) => {
                delete M.drawings.M1.nodes.box0;
            })
        ).toEqual([
            'M has other drawings: M1 nodes box0: undefined, not 100 0'
        ]);
        expect(
            judge((_notes, states) => {
                for (const { drawings } of Object.values(states))
                    delete drawings.M1.nodes.box0;
            })
        ).toEqual(['M1: box0 has no place']);
    });
});

// I and L2 are one person’s windows, O2 is somebody else’s.
describe('what an undo may bring back', () => {
    const contour = (id) => ({ id, k: 'P', c: true, n: [], t: [], s: [] });
    const text = (...ids) =>
        JSON.stringify({ v: 1, g: 1, shapes: ids.map(contour) });
    const clients = { I: 1, L2: 2, O2: 3 };
    const write = (at, window, seen, kind, change) => ({
        at,
        window,
        client: clients[window],
        clock: at,
        seen,
        action: kind,
        kind,
        targets: [],
        structures: [],
        items: [],
        ...change
    });
    const check = (writes, drawing) => {
        const state = { drawings: { M1: drawing }, drift: [], notices: [] };
        return checkStructuralBurst(
            { writes, losses: [], problems: [] },
            { I: state, O2: state },
            { losses: [], notices: {} }
        ).filter((line) => line.includes('undo'));
    };
    const stored = (structure, anchors = {}) => ({
        item: '1:9',
        structure,
        nodes: {},
        shapes: {},
        anchors
    });

    test.each([
        ['a simultaneous move', {}, []],
        ['one that the undone move had seen', { 3: 1 }, ['I: undo moved']]
    ])('%s of a collaborator', (_name, seenByL2, expected) => {
        const move = (from, to) => ({
            items: [{ drawing: 'M1', part: 'anchor', id: 'a/x', from, to }]
        });
        const found = check(
            [
                write(1, 'O2', {}, 'move-anchor', {
                    targets: ['a'],
                    ...move('0', '10')
                }),
                write(2, 'L2', seenByL2, 'move-anchor', {
                    targets: ['a'],
                    ...move('0', '30')
                }),
                write(3, 'I', { 2: 2, 3: 1 }, 'undo', move('30', '10'))
            ],
            stored(text(), { 'a/x': '10' })
        );
        expect(found).toEqual(
            expected.map((line) => expect.stringContaining(line))
        );
    });

    test.each([
        ['the own edit that lost to the undone one', 'L2', text('B'), 0],
        ['what nobody had drawn', 'L2', text('C'), 1],
        ['it by undoing a collaborator’s edit', 'O2', text('B'), 1]
    ])('%s', (_name, winner, restored, problems) => {
        const structure = (item, base, now, before) => ({
            structures: [
                {
                    drawing: 'M1',
                    item,
                    base,
                    structure: now,
                    baseStructure: before
                }
            ]
        });
        const found = check(
            [
                write(1, 'I', {}, 'delete-contour', {
                    targets: ['A'],
                    ...structure('1:1', '0:0', text('B'), text('A', 'B'))
                }),
                write(2, winner, {}, 'delete-contour', {
                    targets: ['B'],
                    ...structure('2:2', '0:0', text('A'), text('A', 'B'))
                }),
                write(
                    9,
                    'I',
                    { [clients[winner]]: 2, 1: 1 },
                    'undo',
                    structure('1:9', '2:2', restored, text('A'))
                )
            ],
            stored(restored)
        );
        expect(found).toHaveLength(problems);
    });
});
