/**
 * Random canvas commands, one after another. After each one the canvas copy,
 * the model, the saved font, the document and the collaborator’s document hold
 * the same outline, and one command is one undo step. With a collaborator who
 * edits in between and during drags, undo isn’t compared.
 *
 * Runs a few seeds. For more, or to repeat one that failed:
 *   CANVAS_RANDOM_SEEDS=200 CANVAS_RANDOM_FIRST=1000 npx jest tests/canvas-random-commands.test.js
 */
const {
    connect,
    insertPoint,
    menu,
    openStructuralCanvas,
    select
} = require('./helpers/canvas-structural-commands');
const { clone } = require('./helpers/canvas-with-peer');
const { storeWithOffset } = require('./helpers/canvas-edit-routes');

const SEEDS = Number(process.env.CANVAS_RANDOM_SEEDS ?? 6);
const FIRST = Number(process.env.CANVAS_RANDOM_FIRST ?? 1);
const STEPS = 12;
const OFFSETS = { M1: 37, M2: -20 };
const IDS = ['M1', 'M2'];

/** Repeatable random choices (mulberry32). */
function choices(seed) {
    let state = Math.imul(seed, 0x9e3779b1);
    const next = () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const int = (from, to) => from + Math.floor(next() * (to - from + 1));
    return {
        int,
        chance: (p) => next() < p,
        pick: (list) => list[int(0, list.length - 1)]
    };
}

/** What a drawing shows, however the side stores it. */
function shape(drawing) {
    const offset = drawing._offsetApplied ? 0 : (drawing.offset ?? 0);
    const note = (item) => item.format_specific ?? null;
    return {
        width: drawing.width,
        shapes: drawing.shapes.map((shape) =>
            shape.nodes
                ? {
                      id: shape.id,
                      closed: !!shape.closed,
                      note: note(shape),
                      nodes: shape.nodes.map((node) => ({
                          id: node.id,
                          x: node.x + offset,
                          y: node.y,
                          type: node.nodetype,
                          smooth: !!node.smooth,
                          note: note(node)
                      }))
                  }
                : {
                      id: shape.id,
                      reference: shape.reference,
                      x: shape.transform.translation[0] + offset,
                      y: shape.transform.translation[1],
                      scale: shape.transform.scale
                  }
        ),
        anchors: (drawing.anchors ?? []).map(({ name, x, y }) => ({
            name,
            x: x + offset,
            y
        }))
    };
}
/** Where `b` differs from `a`, in words. The model rounds an advance to 0.001. */
function differences(a, b, path = '') {
    if (typeof a === 'number' && typeof b === 'number')
        return Math.abs(a - b) < 1e-3 ? [] : [`${path}: ${a} / ${b}`];
    if (a && b && typeof a === 'object' && typeof b === 'object')
        return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap(
            (key) => differences(a[key], b[key], `${path}.${key}`)
        );
    const short = (value) => JSON.stringify(value)?.slice(0, 90);
    return a === b ? [] : [`${path}: ${short(a)} / ${short(b)}`];
}

/** Every command, each on something random. */
function commands(c, random, collaborator) {
    const { int, chance, pick } = random;
    const { editor, canvas } = c;
    const copy = () => editor.getCurrentDrawingDataFromStack();
    const indexes = (test) =>
        copy().shapes.flatMap((shape, index) => (test(shape) ? [index] : []));
    const paths = (test = () => true) =>
        indexes((shape) => shape.nodes?.length && test(shape));
    const openPaths = () =>
        paths(({ closed, nodes }) => !closed && nodes.length > 2);
    const components = () => indexes((shape) => shape.reference);
    const nodes = (path) => copy().shapes[path].nodes;
    const nodeOf = (path, test = () => true) => {
        const found = nodes(path).flatMap((node, i) => (test(node) ? [i] : []));
        return found.length ? pick(found) : null;
    };
    const at = (contourIndex, nodeIndex) => ({ contourIndex, nodeIndex });
    const isOnCurve = ({ nodetype }) => nodetype !== 'OffCurve';

    const selection = () => {
        const points = new Map();
        for (let k = int(1, 3); k-- && paths().length;) {
            const path = pick(paths());
            const node = nodeOf(path);
            points.set(`${path}.${node}`, at(path, node));
        }
        const parts = components();
        return {
            nodes: [...points.values()],
            components: parts.length && chance(0.3) ? [pick(parts)] : [],
            anchors: copy().anchors.length && chance(0.3) ? [0] : []
        };
    };
    const hoverOnly = (key, value) => () => {
        for (const hovered of [
            'hoveredSidebearingHandle',
            'hoveredGuideHandle',
            'hoveredResizeHandle',
            'hoveredPointIndex',
            'hoveredAnchorIndex',
            'hoveredComponentIndex',
            'hoveredAddPointPreview'
        ])
            editor[hovered] = null;
        editor[key] = value;
    };
    /** Some drags have a collaborator’s edit, some rest before the release. */
    const inBetween = () => ({
        during:
            collaborator && chance(0.25)
                ? async () => collaborator.edit()
                : undefined,
        beforeRelease: chance(0.3)
            ? () => new Promise((done) => setTimeout(done, 70))
            : undefined
    });
    const dragNode = (point, by, options) => {
        const { x, y } = nodes(point.contourIndex)[point.nodeIndex];
        return c.drag([x, y], by, {
            ...options,
            ...inBetween(),
            hover: hoverOnly('hoveredPointIndex', point)
        });
    };
    const somewhere = () => [int(-60, 60) || 7, int(-60, 60)];
    const arrowKey = () => c.press(pick(['ArrowLeft', 'ArrowUp']));

    const all = {
        async drag() {
            const selected = selection();
            if (!selected.nodes.length) return;
            select(c, selected);
            await dragNode(selected.nodes[0], somewhere(), {
                altKey: chance(0.15)
            });
        },
        async dragEndOntoEnd() {
            const open = openPaths();
            if (!open.length) return;
            const [from, to] = [pick(open), pick(open)];
            const last = (path) => nodes(path).length - 1;
            const source = at(from, chance(0.5) ? 0 : last(from));
            const atStart = from === to ? source.nodeIndex > 0 : chance(0.5);
            const a = nodes(from)[source.nodeIndex];
            const b = nodes(to)[atStart ? 0 : last(to)];
            const others = chance(0.5) ? selection().nodes : [];
            select(c, {
                nodes: [
                    source,
                    ...others.filter(
                        ({ contourIndex: path }) => path !== from && path !== to
                    )
                ]
            });
            await dragNode(source, [b.x - a.x, b.y - a.y]);
        },
        async cancelDrag() {
            const selected = selection();
            if (!selected.nodes.length) return;
            select(c, selected);
            await dragNode(selected.nodes[0], somewhere(), { release: false });
            if (chance(0.5)) editor.onBlur();
            else await editor.prepareForHistoryUndoRedo();
        },
        async altDrag() {
            const path = pick(paths());
            if (path === undefined) return;
            select(c, { nodes: nodes(path).map((_, i) => at(path, i)) });
            await dragNode(at(path, 0), somewhere(), { altKey: true });
        },
        async slide() {
            const smooth = (node) => node.smooth;
            const path = pick(paths((s) => s.closed && s.nodes.some(smooth)));
            if (path === undefined) return;
            select(c, {});
            await dragNode(
                at(path, nodeOf(path, smooth)),
                [int(-25, 25), int(-25, 25)],
                { altKey: true, shiftKey: true }
            );
        },
        async scale() {
            const selected = selection();
            if (selected.nodes.length + selected.components.length < 2) return;
            select(c, selected);
            const bounds = editor.getSelectionTransformBounds();
            if (!bounds || bounds.maxX - bounds.minX < 5) return;
            const x = bounds.maxX;
            const by = chance(0.2) ? 0.3 : int(5, 40);
            await c.drag([x, 0], [by, 0], {
                ...inBetween(),
                hover: hoverOnly('hoveredResizeHandle', {
                    key: 'right',
                    x,
                    y: 0,
                    actualX: x,
                    actualY: 0,
                    xRole: 1,
                    yRole: 0,
                    cursor: 'ew-resize'
                })
            });
        },
        async arrowKey() {
            select(c, selection());
            await arrowKey();
        },
        async delete() {
            select(c, selection());
            await c.press('Delete');
        },
        async insertPoint() {
            const path = pick(paths((s) => s.nodes.length > 2));
            if (path !== undefined) await insertPoint(c, path, 0);
        },
        async reverseOrSetStart() {
            const path = pick(paths((s) => s.nodes.length > 2));
            if (path === undefined) return;
            if (chance(0.5)) await menu(c, 'reverse-path-direction', path);
            else await menu(c, 'set-start-node', path, nodeOf(path, isOnCurve));
        },
        async reorder() {
            select(c, selection());
            editor.moveSelectedShapes(
                pick(['front', 'back', 'forward', 'backward'])
            );
        },
        async cut() {
            const path = pick(paths((s) => s.nodes.length > 2));
            if (path !== undefined)
                editor.cutPathAtNode(
                    at(path, nodeOf(path)),
                    editor.beginCanvasEdit()
                );
        },
        async connect() {
            const open = openPaths();
            if (open.length)
                connect(c, [pick(open), 'end'], [pick(open), 'start']);
        },
        async toggleSmooth() {
            const path = pick(paths());
            if (path !== undefined)
                editor.togglePointSmooth(at(path, nodeOf(path, isOnCurve)));
        },
        async typeSidebearing() {
            if (paths().length)
                await canvas.commitPropertyPanelValue(
                    pick(['left', 'right']),
                    String(int(-50, 150))
                );
            await canvas.flushPendingPropertyEdits();
        },
        async decompose() {
            const shapeIndex = pick(components());
            if (shapeIndex === undefined) return;
            editor.canvasContextMenuTarget = {
                shapeIndex,
                nodeIndex: null,
                isComponent: true
            };
            await editor.handleCanvasContextMenuAction('decompose-component');
        },
        async pen() {
            const open = paths((s) => !s.closed);
            const from = open.length && chance(0.4) ? pick(open) : null;
            const last = from !== null && nodes(from).length - 1;
            select(c, {
                nodes: from === null ? [] : [at(from, chance(0.5) ? 0 : last)]
            });
            for (let k = int(1, 5); k--;) {
                const [x, y] = [int(-300, 1300), int(-300, 900)];
                Object.assign(canvas, { mouseX: x, mouseY: y });
                const session = editor.getActivePathDrawingSession();
                const path = session?.shapeIndex;
                hoverOnly(
                    'hoveredPointIndex',
                    session && chance(0.2)
                        ? at(
                              path,
                              session.edge === 'start'
                                  ? 0
                                  : nodes(path).length - 1
                          )
                        : null
                )();
                const event = c.mouse(x, y, { altKey: chance(0.2) });
                const edit = editor.beginCanvasEdit();
                if (session)
                    editor.tryHandleActivePathDrawingSessionClick(edit, event);
                else editor.beginCommandPathDrawing(edit, event);
                if (chance(0.5))
                    editor.handlePenDrawHandleDragMove(
                        c.mouse(x + int(10, 60), y + int(-60, 60), {
                            altKey: chance(0.2)
                        })
                    );
                editor.finishPenDrawHandleDrag();
                if (chance(0.15)) editor.undoActivePathDrawingStep();
                if (collaborator && chance(0.15)) {
                    collaborator.edit();
                    await c.refreshed();
                }
            }
            editor.hoveredPointIndex = null;
            if (chance(0.5)) editor.abortActivePathDrawingSession();
            else editor.finalizePendingCommandPathEdit();
        }
    };
    const next = [
        'delete',
        'reverseOrSetStart',
        'reorder',
        'insertPoint',
        'cut',
        'toggleSmooth'
    ];
    return {
        ...all,
        /** The next command finds the arrow key’s edit not yet committed. */
        async arrowKeyThenAnother() {
            await all.arrowKey();
            editor.beginCanvasEdit();
            await all[pick(next)]();
        }
    };
}

/** Plays one seed and returns what went wrong first, or nothing. */
async function play(seed, withCollaborator) {
    const random = choices(seed);
    const c = openStructuralCanvas({
        decorate(glyphs) {
            const [{ layers }] = glyphs;
            if (random.chance(0.5))
                for (const layer of layers)
                    storeWithOffset(layer, OFFSETS[layer.id]);
            for (const { shapes } of layers)
                for (const shape of shapes)
                    for (const item of shape.nodes
                        ? [shape, ...shape.nodes]
                        : [])
                        item.format_specific = {
                            'com.example.tool': { note: item.id }
                        };
        }
    });
    c.letRefreshRun();
    const { editor, engine } = c;
    const collaborator = withCollaborator && {
        edits: 0,
        edit() {
            this.edits++;
            c.collaborator('n', (drawing) => {
                const path = random.pick(drawing.shapes.filter((s) => s.nodes));
                if (path) random.pick(path.nodes).x += random.int(1, 30);
                drawing.width += 1;
            });
        }
    };
    const run = commands(c, random, collaborator);
    const room = () =>
        Object.fromEntries(
            IDS.map((id) => [id, shape(clone(c.mine('n', id)))])
        );
    const settle = async () => {
        await editor.flushPendingKeyboardPreviewCommit();
        await editor._activeDragCommitPromise;
        await c.refreshed();
        await new Promise((done) => setTimeout(done, 0));
        editor.beginCanvasEdit();
    };
    const trail = [];
    const expectSame = (when, a, b) => {
        const found = differences(a, b);
        if (found.length)
            throw new Error(
                `seed ${seed} [${trail.join(' ')}] ${when}: ${found.slice(0, 4).join('; ')}`
            );
    };
    const expectInStep = (when) => {
        const docs = room();
        const glyph = c.model('n').parent();
        const saved = engine.getDocView().glyphs.find((g) => g.name === 'n');
        for (const id of IDS)
            for (const [side, drawing] of [
                ['collaborator', c.theirs('n', id)],
                ['model', glyph.findDrawingById(id).toJSON()],
                ['saved font', saved.layers.find((layer) => layer.id === id)]
            ])
                expectSame(
                    `${when}, ${id}, room / ${side}`,
                    docs[id],
                    shape(clone(drawing))
                );
        const copy = editor.getCurrentDrawingDataFromStack();
        expectSame(`${when}, room / canvas`, docs.M1, shape(clone(copy)));
        for (const { contourIndex, nodeIndex } of editor.selectedPoints)
            expect(copy.shapes[contourIndex]?.nodes?.[nodeIndex]).toBeDefined();
        for (const index of editor.selectedComponents)
            expect(copy.shapes[index]?.reference).toBeDefined();
        return docs;
    };
    try {
        const start = expectInStep('at the start');
        for (let step = 0; step < STEPS; step++) {
            const name = random.pick(Object.keys(run));
            trail.push(name);
            const before = room();
            await run[name]();
            await settle();
            const after = expectInStep('after it');
            if (collaborator) {
                if (random.chance(0.2)) {
                    collaborator.edit();
                    await settle();
                    expectInStep('after a collaborator’s edit');
                }
                continue;
            }
            if (!differences(before, after).length) continue;
            const steps = name === 'arrowKeyThenAnother' ? 2 : 1;
            let undone = 0;
            while (undone < steps && differences(room(), before).length) {
                await engine.undo();
                undone++;
                await settle();
            }
            expectSame('undone', before, expectInStep('undone'));
            while (undone--) await engine.redo();
            await settle();
            expectSame('done again', after, expectInStep('done again'));
        }
        for (let i = 0; engine.canUndo() && i < 60; i++) {
            await engine.undo();
            await settle();
        }
        const end = expectInStep('all undone');
        if (!collaborator) expectSame('all undone', start, end);
    } finally {
        c.close();
    }
}

describe('random canvas commands', () => {
    beforeEach(() => {
        for (const method of ['log', 'warn', 'error'])
            jest.spyOn(console, method).mockImplementation(() => {});
        jest.spyOn(window, 'alert').mockImplementation(() => {});
        localStorage.setItem('editorNodeSnapping', 'false');
    });
    afterEach(() => jest.restoreAllMocks());

    const seeds = Array.from({ length: SEEDS }, (_, i) => FIRST + i);
    test.each(seeds)('alone, seed %i', (seed) => play(seed, false), 60000);
    test.each(seeds)(
        'with a collaborator, seed %i',
        (seed) => play(seed, true),
        60000
    );
});
