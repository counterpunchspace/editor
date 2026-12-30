/**
 * CT-89: random drags with random remote edits in the middle, on the real
 * engine. Whatever happens, the document must end as
 *
 *     the collaborator’s document + what the same drag does without them,
 *
 * for the items that still exist, and undo must give back exactly the
 * collaborator’s document. A cancelled drag, or one that ends where it began,
 * leaves the collaborator’s document alone.
 *
 * More seeds: `DRAG_MERGE_SEEDS=1000 npx jest canvas-drag-merge-random`,
 * (more than about 3000 in one run need more memory), one seed:
 * `DRAG_MERGE_FIRST=<seed> DRAG_MERGE_SEEDS=1`.
 */
const { isDeepStrictEqual } = require('util');
const {
    box,
    clone,
    glyph,
    openCanvasWithPeer,
    transform
} = require('./helpers/canvas-with-peer');

const FIRST = Number(process.env.DRAG_MERGE_FIRST ?? 1);
const SEEDS = Number(process.env.DRAG_MERGE_SEEDS ?? 200);

function randomFrom(seed) {
    let state = seed * 0x9e3779b1;
    const next = () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const int = (from, to) => from + Math.floor(next() * (to - from + 1));
    return {
        int,
        chance: (share) => next() < share,
        pick: (list) => list[int(0, list.length - 1)]
    };
}

// ------------------------------------------------------------- the drawing

const at = (random) => [random.int(-300, 900), random.int(-300, 900)];
/** Four smooth points with their handles in line. */
const smoothContour = ([x, y], [rx, ry]) => ({
    closed: true,
    nodes: [
        [1, 0, 0, 1],
        [0, 1, -1, 0],
        [-1, 0, 0, -1],
        [0, -1, 1, 0]
    ].flatMap(([dx, dy, tx, ty]) =>
        [-1, 0, 1].map((side) => ({
            x: x + rx * (dx + (tx * side) / 2),
            y: y + ry * (dy + (ty * side) / 2),
            ...(side
                ? { nodetype: 'OffCurve' }
                : { nodetype: 'Curve', smooth: true })
        }))
    )
});
const contour = (random) => {
    if (random.chance(0.2))
        return smoothContour(at(random), [
            2 * random.int(20, 150),
            2 * random.int(20, 150)
        ]);
    if (random.chance(0.4)) {
        const [x, y] = at(random);
        return box(x, y, x + random.int(20, 300), y + random.int(20, 300));
    }
    const nodes = [];
    for (let i = random.int(2, 4); i > 0; i--) {
        const [x, y] = at(random);
        if (random.chance(0.5))
            for (let k = 0; k < 2; k++)
                nodes.push({
                    x: x + random.int(-90, 90),
                    y: y + random.int(-90, 90),
                    nodetype: 'OffCurve'
                });
        nodes.push({
            x,
            y,
            nodetype: nodes.at(-1)?.nodetype === 'OffCurve' ? 'Curve' : 'Line'
        });
    }
    return { nodes, closed: true };
};
const component = (random) => ({
    reference: random.pick(['dot', 'bar']),
    transform: { ...transform(...at(random)), scale: [random.int(1, 3), 1] }
});
const list = (random, [from, to], make) =>
    Array.from({ length: random.int(from, to) }, (_, i) => make(random, i));
const drawing = (random) => ({
    width: random.int(300, 900),
    shapes: [
        ...list(random, [1, 3], contour),
        ...list(random, [0, 2], component)
    ],
    anchors: list(random, [0, 3], (_, i) => {
        const [x, y] = at(random);
        return { name: `anchor${i}`, x, y };
    }),
    guides: list(random, [0, 3], (_, i) => {
        const [x, y] = at(random);
        return {
            name: `guide${i}`,
            pos: { x, y, angle: random.int(0, 3) * 45 }
        };
    })
});
const font = (random) => {
    const n = glyph('n', 110, drawing(random));
    if (random.chance(0.6))
        n.layers.push({
            ...clone(n.layers[0]),
            ...drawing(random),
            id: 'L2',
            master: { type: 'AssociatedWithMaster', master: 'M1' }
        });
    return [
        n,
        glyph('dot', 46, { width: 100, shapes: [box(20, 0, 80, 60)] }),
        glyph('bar', 124, { width: 90, shapes: [box(30, 0, 60, 700)] })
    ];
};

// ---------------------------------------------------------------- the drag

/** What is under the pointer, what else is selected, and where it is. */
function randomDrag(random, { shapes, anchors, guides, width }) {
    const contours = shapes.flatMap((s, i) => (s.nodes ? [i] : []));
    const components = shapes.flatMap((s, i) => (s.nodes ? [] : [i]));
    const kind = random.pick([
        'points',
        'points',
        'points',
        'sidebearing',
        ...(components.length ? ['components', 'components'] : []),
        ...(anchors.length ? ['anchor'] : []),
        ...(guides.length ? ['guide'] : [])
    ]);
    if (kind === 'points') {
        // With Alt, whole contours are copied.
        const altKey = random.chance(0.15);
        const points = contours
            .flatMap((contourIndex) =>
                shapes[contourIndex].nodes.map((_, nodeIndex) => ({
                    contourIndex,
                    nodeIndex
                }))
            )
            .filter(({ contourIndex }) =>
                altKey ? contourIndex === contours[0] : random.chance(0.3)
            );
        const point = points[0] ?? { contourIndex: contours[0], nodeIndex: 0 };
        const { x, y } = shapes[point.contourIndex].nodes[point.nodeIndex];
        return {
            kind,
            from: [x, y],
            altKey,
            hover(editor) {
                editor.hoveredPointIndex = point;
            },
            select(editor) {
                editor.selectedPoints = points;
            }
        };
    }
    if (kind === 'components') {
        const selected = components.filter(() => random.chance(0.5));
        const index = selected[0] ?? components[0];
        return {
            kind,
            from: [0, 0],
            altKey: random.chance(0.2),
            hover(editor) {
                editor.hoveredComponentIndex = index;
            },
            select(editor) {
                editor.selectedComponents = selected;
            }
        };
    }
    if (kind === 'sidebearing') {
        const side = random.pick(['left', 'right']);
        return {
            kind: `${side} ${kind}`,
            from: [side === 'left' ? 0 : width, 0],
            hover(editor) {
                editor.hoveredSidebearingHandle = { side, editable: true };
            }
        };
    }
    const items = kind === 'anchor' ? anchors : guides;
    const index = random.int(0, items.length - 1);
    const { x, y } = items[index].pos ?? items[index];
    return {
        kind,
        from: [x, y],
        hover(editor) {
            if (kind === 'anchor') editor.hoveredAnchorIndex = index;
            else editor.hoveredGuideHandle = { scope: 'drawing', index };
        }
    };
}

/** A few steps; the last one may lead back to where the drag began. */
function randomSteps(random, from) {
    const steps = list(random, [2, 4], () => [
        from[0] + random.int(-200, 200),
        from[1] + random.int(-200, 200)
    ]);
    if (random.chance(0.15)) steps.push([...from]);
    return steps;
}

async function runDrag(
    c,
    { from, hover, select, altKey = false },
    steps,
    end,
    afterStep
) {
    const { canvas, editor } = c;
    c.edit('n');
    select?.(editor);
    // A drag alone would snap to other places than one with a remote edit.
    jest.spyOn(editor, '_resolveSnappedPosition').mockImplementation(
        (snappedX, snappedY) => ({
            snappedX,
            snappedY,
            xSource: null,
            ySource: null
        })
    );
    await c.drag(from, [0, 0], {
        hover: () => hover(editor),
        release: false,
        altKey
    });
    for (const [index, [x, y]] of steps.entries()) {
        canvas.mouseX = x;
        canvas.mouseY = y;
        editor.onMouseMove(c.mouse(x, y, { altKey }));
        await afterStep?.(index);
    }
    if (end === 'cancel') editor.cancelActivePointerDrag();
    else await editor.onMouseUp(c.mouse(...steps.at(-1), { altKey }));
    await editor.flushPendingKeyboardPreviewCommit();
}

// ------------------------------------------------------ the collaborator

const KINDS = [
    'move node',
    'move node',
    'move contour',
    'insert node',
    'delete node',
    'insert contour',
    'delete contour',
    'replace contour',
    'reorder shapes',
    'transform component',
    'move anchor',
    'add anchor',
    'delete anchor',
    'change guide',
    'delete guide',
    'width',
    'other glyph'
];

/**
 * A handle moves with the point next to it. Should that be another point half
 * way through the drag, the handle has gone half the way with the old one, so
 * nodes come and go elsewhere here.
 */
const leadsCurve = (nodes, index) =>
    nodes[(index + 1) % nodes.length].nodetype === 'OffCurve';

/** One command of the collaborator. Returns what it did, or null. */
function randomEdit(random, d) {
    const kind = random.pick(KINDS);
    const contours = d.shapes.filter((shape) => shape.nodes);
    const components = d.shapes.filter((shape) => shape.reference);
    const remove = (items) => items.splice(random.int(0, items.length - 1), 1);
    const push = (value) => value + random.pick([-1, 1]) * random.int(1, 150);
    const path = contours.length ? random.pick(contours) : null;
    switch (kind) {
        case 'move node': {
            if (!path) return null;
            const node = random.pick(path.nodes);
            node.x = push(node.x);
            node.y = push(node.y);
            return kind;
        }
        case 'move contour': {
            if (!path) return null;
            const dx = push(0);
            for (const node of path.nodes) node.x += dx;
            return kind;
        }
        case 'insert node': {
            if (!path) return null;
            const [x, y] = at(random);
            const spots = path.nodes.flatMap(({ nodetype }, index) =>
                nodetype === 'OffCurve' || leadsCurve(path.nodes, index)
                    ? []
                    : [index + 1]
            );
            if (!spots.length) return null;
            path.nodes.splice(random.pick(spots), 0, {
                x,
                y,
                nodetype: 'Line'
            });
            return kind;
        }
        case 'delete node': {
            const nodes = path?.nodes;
            const lines = (nodes ?? []).flatMap((node, index) =>
                node.nodetype === 'Line' && !leadsCurve(nodes, index)
                    ? [index]
                    : []
            );
            if (!lines.length || nodes.length < 4) return null;
            nodes.splice(random.pick(lines), 1);
            return kind;
        }
        case 'insert contour':
            d.shapes.splice(random.int(0, d.shapes.length), 0, contour(random));
            return kind;
        case 'delete contour':
        case 'replace contour':
            if (!path) return null;
            d.shapes.splice(
                d.shapes.indexOf(path),
                1,
                ...(kind === 'replace contour'
                    ? [box(2000, 2000, 2100, 2100), contour(random)]
                    : [])
            );
            return kind;
        case 'reorder shapes':
            if (d.shapes.length < 2) return null;
            d.shapes.push(...remove(d.shapes));
            return kind;
        case 'transform component': {
            if (!components.length) return null;
            const { transform: t } = random.pick(components);
            const part = random.pick(['translation', 'scale', 'rotation']);
            if (part === 'rotation') t.rotation = random.int(1, 6) / 4;
            else t[part] = [push(t[part][0]), t[part][1]];
            return `${kind} (${part})`;
        }
        case 'move anchor': {
            if (!d.anchors?.length) return null;
            const anchor = random.pick(d.anchors);
            anchor.x = push(anchor.x);
            return kind;
        }
        case 'add anchor':
            d.anchors = [...(d.anchors ?? []), { name: 'new', x: 11, y: 12 }];
            return kind;
        case 'delete anchor':
            if (!d.anchors?.length) return null;
            remove(d.anchors);
            return kind;
        case 'change guide': {
            if (!d.guides?.length) return null;
            const { pos } = random.pick(d.guides);
            if (random.chance(0.5)) pos.angle += 30;
            else pos.y = push(pos.y);
            return kind;
        }
        case 'delete guide':
            if (!d.guides?.length) return null;
            remove(d.guides);
            return kind;
        case 'width':
            d.width += random.int(1, 90);
            return kind;
    }
    return kind;
}

// ------------------------------------------------------------ the definition

/** Every item of a drawing: shapes, nodes, anchors, guides and the drawing. */
const itemsOf = (d) => [
    d,
    ...d.shapes,
    ...d.shapes.flatMap((shape) => shape.nodes ?? []),
    ...(d.anchors ?? []),
    ...(d.guides ?? [])
];
/** The numbers a drag may change, with what they are when left out. */
const NUMBERS = {
    'x': 0,
    'y': 0,
    'pos.x': 0,
    'pos.y': 0,
    'transform.translation.0': 0,
    'transform.translation.1': 0,
    'width': 0,
    'offset': 0
};
const read = (item, path) =>
    path.split('.').reduce((value, key) => value?.[key], item);
const add = (item, path, delta) => {
    const keys = path.split('.');
    const last = keys.pop();
    const holder = keys.reduce((value, key) => value[key], item);
    holder[last] = (holder[last] ?? 0) + delta;
};

const strip = (value) =>
    JSON.parse(
        JSON.stringify(value, (key, inner) =>
            key === 'id' ||
            (key === 'offset' && inner === 0) ||
            ((key === 'anchors' || key === 'guides') && !inner?.length)
                ? undefined
                : typeof inner === 'number'
                  ? Math.round(inner * 1e6) / 1e6 + 0
                  : inner
        )
    );

/** Everything but the drawing under the pointer. */
const othersIn = (engine) =>
    engine.captureYDocFontJson().glyphs.map((g) => ({
        ...g,
        layers: g.layers.filter(({ id }) => g.name !== 'n' || id !== 'M1')
    }));

/**
 * A dragged handle turns the other handle of a smooth point, by more or less
 * when the collaborator changed the same contour. What counts then is that
 * the points that were smooth still are.
 */
function ignoreBentCurves(mine, expected, theirs) {
    theirs.shapes.forEach((shape, index) => {
        const bends = ({ nodes }) =>
            nodes.map((node, i) => {
                const [a, b] = [nodes.at(i - 1), nodes[(i + 1) % nodes.length]];
                const [ax, ay] = [node.x - a.x, node.y - a.y];
                const [bx, by] = [b.x - node.x, b.y - node.y];
                const cross = ax * by - ay * bx;
                return !!node.smooth && Math.abs(cross) > 0.001;
            });
        if (!shape.nodes?.some((node) => node.smooth)) return;
        const [was, now] = [shape, mine.shapes[index]].map(bends);
        now.forEach((bend, i) => expect(bend && !was[i]).toBe(false));
        mine.shapes[index] = expected.shapes[index];
    });
}

async function play(seed) {
    const random = randomFrom(seed);
    const glyphs = font(random);
    const story = [];
    let c = openCanvasWithPeer(clone(glyphs));
    const before = c.mine('n');
    const drag = randomDrag(random, before);
    const steps = randomSteps(random, drag.from);
    const end = random.chance(0.15) ? 'cancel' : 'release';
    story.push(
        `${drag.altKey ? 'Alt ' : ''}${drag.kind} from ${drag.from} by ${JSON.stringify(steps)}`
    );

    // What the drag does alone. An Alt drag adds copies at the end.
    await runDrag(c, drag, steps, end);
    const result = c.mine('n');
    const copies = result.shapes.splice(before.shapes.length);
    const alone = itemsOf(result);
    const deltas = itemsOf(before).map((item, index) =>
        Object.keys(NUMBERS).flatMap((path) => {
            const delta =
                (read(alone[index], path) ?? 0) - (read(item, path) ?? 0);
            return delta ? [[path, delta]] : [];
        })
    );
    c.close();

    c = openCanvasWithPeer(clone(glyphs));
    try {
        // Which item of the first drawing an item is.
        let origins = itemsOf(before).map((_, index) => index);
        let theirs = null;
        const ids = itemsOf(c.mine('n')).map(({ id }) => id);
        const collaborate = () => {
            const drawingId =
                glyphs[0].layers.length > 1 && random.chance(0.3) ? 'L2' : 'M1';
            const isDragged = drawingId === 'M1';
            let did = null;
            let next;
            c.collaborator(
                'n',
                (d) => {
                    const known = new Map(
                        itemsOf(d).map((item, index) => [item, origins[index]])
                    );
                    while (!did) did = randomEdit(random, d);
                    if (isDragged)
                        next = itemsOf(d).map((item) => known.get(item));
                },
                drawingId
            );
            if (did === 'other glyph')
                c.collaborator('dot', (d) => {
                    d.width += 10;
                });
            if (next) origins = next;
            theirs = { drawing: c.theirs('n'), others: othersIn(c.peer) };
            // An edit that keeps the layout keeps the ids where they are. The
            // canvas has none for a component, so it goes by its content.
            if (isDragged)
                itemsOf(c.theirs('n')).forEach(({ id, reference }, index) => {
                    const known =
                        index && id && !reference ? ids.indexOf(id) : -1;
                    if (known > 0) origins[index] = known;
                });
            story.push(`${drawingId}: ${did}`);
        };
        const editAt = random.int(0, steps.length - 1);
        await runDrag(c, drag, steps, end, async (index) => {
            // What the timer of the live saves does.
            if (random.chance(0.6))
                await c.editor.flushPendingDragMetricsUpdate(
                    'mouse-drag-outline'
                );
            if (index === editAt || (index > editAt && random.chance(0.4)))
                collaborate();
            story.push(`step ${index + 1}`);
        });
        story.push(end);

        const others = () => othersIn(c.engine);
        const expected = clone(theirs.drawing);
        itemsOf(expected).forEach((item, index) => {
            for (const [path, delta] of deltas[origins[index]] ?? [])
                add(item, path, delta);
        });
        expected.shapes.push(...copies);
        const mine = c.mine('n');
        ignoreBentCurves(mine, expected, theirs.drawing);
        expect(strip(mine)).toEqual(strip(expected));
        expect(others()).toEqual(theirs.others);
        expect(c.theirs('n')).toEqual(c.mine('n'));
        // Without a change of its own, undo takes the collaborator’s.
        if (isDeepStrictEqual(strip(expected), strip(theirs.drawing))) return;
        await c.engine.undo();
        expect(strip(c.mine('n'))).toEqual(strip(theirs.drawing));
        expect(others()).toEqual(theirs.others);
        expect(c.theirs('n')).toEqual(c.mine('n'));
    } catch (error) {
        error.message = `seed ${seed}: ${story.join('; ')}\n${error.message}`;
        throw error;
    } finally {
        c.close();
    }
}

test(`${SEEDS} random drags with remote edits`, async () => {
    const failed = [];
    for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
        try {
            await play(seed);
        } catch (error) {
            failed.push(error);
        }
    }
    if (failed.length)
        throw new Error(
            `${failed.length} of ${SEEDS} failed\n\n${failed
                .slice(0, 5)
                .map(({ stack }) => stack)
                .join('\n\n')}`
        );
}, 3600000);
