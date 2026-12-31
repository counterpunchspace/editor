/**
 * An edit on the canvas changes what it is about and nothing else. Every
 * route in `helpers/canvas-edit-routes.js` runs on drawings with data the
 * editor doesn’t know on every object, alone and beside a collaborator’s edit
 * of the same drawings, on two real engines.
 */
const {
    ROUTES,
    TOOL,
    itemsOf,
    openRoute,
    runRoute,
    theirEdits,
    shown
} = require('./helpers/canvas-edit-routes');

/**
 * Wrong today, by route and by group of tests. Each runs as `test.failing`:
 * fix the route and take its line out.
 */
// Node data is stored under its contour (`shapeDataById.<id>._nodeFormatSpecific`),
// and the node is in another one afterwards. Storing it by node id would be a
// new room format.
const MOVED_NODE =
    'a node that goes to another contour loses the data someone else gave it meanwhile';
const WRONG_TODAY = {
    'connect two open paths': {
        atOnce: MOVED_NODE
    },
    'connect two open paths, both turned round': {
        atOnce: MOVED_NODE
    },
    'connect a path with a pen path': { atOnce: MOVED_NODE },
    'split an open path': { atOnce: MOVED_NODE },
    'split a pen path': { atOnce: MOVED_NODE }
};
/** Items whose own data the route replaces on purpose. */
const DATA_REPLACED = {
    'replace a contour in place': /square\d/
};

const { AT } = require('./helpers/canvas-structural-commands');

const clone = (value) => JSON.parse(JSON.stringify(value));

let c;
afterEach(() => {
    c?.close();
    c = null;
});

const byDrawing = (glyphs) =>
    Object.fromEntries(
        glyphs
            .find(({ name }) => name === c.name)
            .layers.map((drawing) => [drawing.id, clone(drawing)])
    );
const inRoom = (engine) => byDrawing(engine.captureYDocFontJson().glyphs);
/** What Save writes: the font data in memory, not the documents. */
const inFont = () => byDrawing(c.engine.getDocView().glyphs);

const byId = (drawing) =>
    new Map(itemsOf(drawing).map((item) => [item.id, item]));

/**
 * To compare two runs: ids made during the edit get a number, and new items
 * no note of the collaborator’s, which a copy may have or not.
 */
function comparable(drawing, before, replaced) {
    const known = byId(before);
    const result = clone(drawing);
    for (const item of itemsOf(result))
        if (!known.has(item.id) || replaced?.test(item.id)) {
            delete item.format_specific?.['com.example.theirs'];
            if (!Object.keys(item.format_specific ?? {}).length)
                delete item.format_specific;
        }
    const names = new Map();
    return JSON.parse(JSON.stringify(result), (key, value) => {
        if (typeof value === 'number') return Math.round(value * 1e6) / 1e6;
        if (key !== 'id' || known.has(value) || value === before.id)
            return value;
        if (!names.has(value)) names.set(value, `new ${names.size}`);
        return names.get(value);
    });
}

const rounded = (data) =>
    JSON.parse(JSON.stringify(data), (_, value) =>
        typeof value === 'number' ? Math.round(value * 1e6) / 1e6 : value
    );
const place = (transform) =>
    Array.isArray(transform)
        ? [transform.slice(4), [transform[0], transform[3]]]
        : transform && [transform.translation, transform.scale];
/** Where the canvas shows every item. */
const onCanvas = () =>
    rounded(
        itemsOf(clone(c.editor.getCurrentDrawingDataFromStack())).map(
            ({ x, y, pos, transform }) => [x, y, pos, place(transform)]
        )
    );

const solo = new Map();
/** The glyph before and after the route, without a collaborator. */
async function alone(route) {
    if (!solo.has(route)) {
        c = await openRoute(route);
        const before = inRoom(c.engine);
        await runRoute(c, route);
        const after = inRoom(c.engine);
        const font = inFont();
        const canvas = onCanvas();
        for (let step = 0; step < (route.undoSteps ?? 1); step++)
            await c.engine.undo();
        solo.set(route, {
            before,
            after,
            font,
            canvas,
            undone: inRoom(c.engine)
        });
        c.close();
        c = null;
    }
    return solo.get(route);
}

const editAll = (before) => {
    for (const drawingId of Object.keys(before))
        c.collaborator(c.name, (d) => theirEdits(d), drawingId);
};
/** `mine` with the collaborator’s edit, in both rooms and in what Save writes. */
function expectWithTheirs(route, before, mine) {
    const room = inRoom(c.engine);
    for (const [id, drawing] of Object.entries(mine)) {
        const expected = clone(drawing);
        theirEdits(expected, before[id]);
        const [is, should] = [room[id], expected].map((side) =>
            comparable(side, before[id], DATA_REPLACED[route.name])
        );
        expect(is).toEqual(should);
    }
    expect(inRoom(c.peer)).toEqual(room);
    expect(inFont()).toEqual(room);
}

function testRoutes(group, routes, run) {
    for (const route of routes) {
        const isWrong = WRONG_TODAY[route.name]?.[group];
        (isWrong ? test.failing : test)(route.name, () => run(route));
    }
}

describe('alone', () => {
    testRoutes('alone', ROUTES, async (route) => {
        const { before, after, font, undone } = await alone(route);
        expect(font).toEqual(after);
        expect(after).not.toEqual(before);
        expect(undone).toEqual(before);

        const gone = [...(route.gone ?? []), ...(route.goneAnchors ?? [])];
        const replaced =
            route.name === 'replace a contour in place'
                ? DATA_REPLACED[route.name]
                : null;
        const left = byId(after[route.drawing ?? 'M1']);
        for (const id of gone) expect([id, left.has(id)]).toEqual([id, false]);
        for (const [drawingId, drawing] of Object.entries(before)) {
            const items = byId(after[drawingId]);
            for (const [id, item] of byId(drawing)) {
                if (gone.some((name) => id.endsWith(name))) continue;
                const now = items.get(id);
                expect([id, !!now]).toEqual([id, true]);
                if (id.includes('their-')) expect(now).toEqual(item);
                if (!replaced?.test(id))
                    expect([id, now.format_specific?.[TOOL]]).toEqual([
                        id,
                        item.format_specific[TOOL]
                    ]);
            }
            for (const key of [
                'color',
                'height',
                'vertWidth',
                'format_specific'
            ])
                expect([key, after[drawingId][key]]).toEqual([
                    key,
                    drawing[key]
                ]);
        }
    });
});

/** Without the pen points’ last position, a hint some commands store with the offset. */
const withoutHints = (drawing) =>
    JSON.parse(JSON.stringify(drawing), (key, value) =>
        key === 'lastPos' ? undefined : value
    );

describe('in a drawing with a stored offset', () => {
    // The outline is where it was; only its stored coordinates differ.
    const offsets = { M1: 37, M2: -20, B1: 37, F1: 11 };
    testRoutes('offset', ROUTES, async (route) => {
        const run = await alone(route);
        c = await openRoute(route, { offsets });
        const before = inRoom(c.engine);
        await runRoute(c, route);
        const room = inRoom(c.engine);
        for (const [id, drawing] of Object.entries(run.after)) {
            const [is, should] = [room[id], drawing].map((side) =>
                withoutHints(comparable(shown(side), run.before[id]))
            );
            expect([id, is]).toEqual([id, should]);
        }
        expect(inRoom(c.peer)).toEqual(room);
        expect(inFont()).toEqual(room);
        expect(onCanvas()).toEqual(run.canvas);
        for (let step = 0; step < (route.undoSteps ?? 1); step++)
            await c.engine.undo();
        expect(inRoom(c.engine)).toEqual(before);
    });
});

describe('commands of the model give the same outline with an offset', () => {
    const path = () => c.model('n').shapes[AT.open].asPath();
    const placesOf = (drawing) =>
        rounded(
            shown(clone(drawing)).shapes.map(({ nodes = [] }) =>
                nodes.map(({ x, y }) => [x, y])
            )
        );
    /** An open path that ends in a curve, for a line in its direction. */
    const withCurveEnd = (start = [600, 0]) => {
        path().nodes = [
            [...start, 'Move'],
            [650, 0, 'OffCurve'],
            [700, 40, 'OffCurve'],
            [740, 90, 'Curve']
        ].map(([x, y, nodetype]) => ({ x, y, nodetype }));
    };
    const smooth = { smoothPreviousCurveTip: true, smoothPreviousTip: true };
    const fractional = { M1: 37.5, M2: -20.25 };
    const whole = { M1: 37, M2: -20 };
    for (const [name, offsets, run] of [
        [
            'path.stroke.expand()',
            whole,
            () => {
                path().stroke.set({ width: 20, height: 20 });
                expect(path().stroke.expand().length).toBeGreaterThan(0);
            }
        ],
        [
            'drawing.expandStrokes()',
            whole,
            () => {
                path().stroke.set({ width: 20, height: 20 });
                c.model('n').expandStrokes();
            }
        ],
        // Points a command puts on the grid are on it where they are shown.
        [
            'insert a point',
            fractional,
            () => c.model('n').shapes[AT.box].asPath()._addPoint(1, 0.3, true)
        ],
        [
            'append a line',
            fractional,
            () => {
                withCurveEnd();
                path()._appendLine({ x: 781, y: 137 }, 'end', smooth);
            }
        ],
        [
            'append a curve',
            fractional,
            () => {
                withCurveEnd();
                path()._appendCurve(
                    { x: 781, y: 137 },
                    { x: 800, y: 200 },
                    { x: 820, y: 210 },
                    'end',
                    smooth
                );
            }
        ],
        [
            'close a path',
            fractional,
            () => {
                withCurveEnd([781, 137]);
                path()._closeOpenPath();
            }
        ]
    ])
        test(name, async () => {
            const outlines = [];
            for (const stored of [undefined, offsets]) {
                c = await openRoute({}, { offsets: stored });
                run();
                const inModel = placesOf(c.model('n').toJSON());
                expect(placesOf(c.mine('n'))).toEqual(inModel);
                outlines.push(inModel);
                c.close();
                c = null;
            }
            expect(outlines[1]).toEqual(outlines[0]);
        });
});

test('typing the first left sidebearing again takes the offset back', async () => {
    c = await openRoute({});
    const outlines = () =>
        ['M1', 'M2'].map((id) => clone(shown(c.mine('n', id))));
    const type = async (value) => {
        await c.canvas.commitPropertyPanelValue('left', value);
        await c.canvas.flushPendingPropertyEdits();
    };
    const before = outlines();
    await type('150');
    expect(c.mine('n').offset).toBe(130);
    await type('20');
    expect(outlines()).toEqual(before);
    expect(c.theirs('n')).toEqual(c.mine('n'));
    expect(c.model('n').toJSON().offset ?? 0).toBe(c.mine('n').offset ?? 0);
});

describe('after a collaborator’s edit the canvas doesn’t show yet', () => {
    testRoutes('unseen', ROUTES, async (route) => {
        const run = await alone(route);
        c = await openRoute(route);
        editAll(run.before);
        await runRoute(c, route);
        expectWithTheirs(route, run.before, run.after);
    });
});

describe('while a collaborator’s edit comes in', () => {
    testRoutes(
        'during',
        ROUTES.filter(({ during }) => during),
        async (route) => {
            const run = await alone(route);
            c = await openRoute(route);
            await runRoute(c, route, { during: () => editAll(run.before) });
            expectWithTheirs(route, run.before, run.after);
        }
    );
});

describe('at the same moment as a collaborator’s edit', () => {
    testRoutes('atOnce', ROUTES, async (route) => {
        const run = await alone(route);
        c = await openRoute(route, {
            clientIds: { canvas: 900, peer: 100 }
        });
        c.part();
        editAll(run.before);
        await runRoute(c, route);
        await c.meet();
        expectWithTheirs(route, run.before, run.after);
    });
});
