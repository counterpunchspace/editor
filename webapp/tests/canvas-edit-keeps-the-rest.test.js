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
    theirEdits
} = require('./helpers/canvas-edit-routes');

/**
 * Wrong today, by route and by group of tests. Each runs as `test.failing`:
 * fix the route and take its line out.
 */
const JOINED =
    'the joined contour has none of the two contours’ own data: stroke, pen, other apps’ data';
const JOINED_NODE =
    'the joined node has the id of one and the data of the other';
const MOVED_NODE =
    'a node that goes to another contour loses the data someone else gave it meanwhile';
const NOT_STORED =
    'the corner cut is only in this window’s font data: not in the documents, for no collaborator, not undoable';
const WRONG_TODAY = {
    'connect two open paths': {
        alone: JOINED,
        unseen: JOINED_NODE,
        atOnce: MOVED_NODE
    },
    'connect two open paths, both turned round': {
        alone: JOINED,
        unseen: JOINED_NODE,
        atOnce: MOVED_NODE
    },
    'split an open path': { atOnce: MOVED_NODE },
    'slide a smooth point along its curve': {
        alone: 'the point and its handles are made anew, without their data (pen points, other apps’ data)'
    },
    'cut a pen path’s corner': {
        alone: NOT_STORED,
        unseen: NOT_STORED
    },
    'scale the selection': {
        during: 'with a component selected, any remote edit stops the scaling where it was'
    }
};
/** Items whose own data the route replaces, on purpose or see above. */
const DATA_REPLACED = {
    'replace a contour in place': /square\d/,
    'connect two open paths': /open$/,
    'connect two open paths, both turned round': /open$/,
    'slide a smooth point along its curve': /round\d/
};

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

const solo = new Map();
/** The glyph before and after the route, without a collaborator. */
async function alone(route) {
    if (!solo.has(route)) {
        c = await openRoute(route);
        const before = inRoom(c.engine);
        await runRoute(c, route);
        const after = inRoom(c.engine);
        const font = inFont();
        for (let step = 0; step < (route.undoSteps ?? 1); step++)
            await c.engine.undo();
        solo.set(route, {
            before,
            after,
            font,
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
