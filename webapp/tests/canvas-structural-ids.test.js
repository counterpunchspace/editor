/**
 * Stored ids through every canvas command that changes a drawing’s structure,
 * on a real engine and through the canvas’s own commit. A collaborator’s move
 * is written under the id of what moved, so whatever still exists keeps its
 * id, an id never passes to something else, and new items get new ones.
 */
const {
    COMMANDS,
    openStructuralCanvas,
    storedOutline
} = require('./helpers/canvas-structural-commands');

const DRAWINGS = [
    ['M1', ''],
    ['M2', 'bold-']
];
let c;
beforeEach(() => {
    c = openStructuralCanvas();
});
afterEach(() => c.close());

const ids = ({ shapes, nodes }) => [...shapes, ...nodes];
const byId = (outline) =>
    Object.fromEntries(outline.nodes.map((id) => [id, outline.positions[id]]));
const idsOf = (shapes) =>
    shapes.map((shape) => ({
        id: shape.id,
        ...(shape.nodes ? { nodes: shape.nodes.map(({ id }) => id) } : {})
    }));

async function run(command) {
    await command.run(c);
    await c.editor.flushPendingKeyboardPreviewCommit();
}

describe.each(COMMANDS.map((command) => [command.name, command]))(
    '%s',
    (_name, command) => {
        test('keeps the ids of what still exists', async () => {
            const before = DRAWINGS.map(([id]) => storedOutline(c.engine, id));

            await run(command);

            DRAWINGS.forEach(([drawingId, prefix], index) => {
                const was = before[index];
                const now = storedOutline(c.engine, drawingId);
                const untouched = command.onlyCurrent && drawingId !== 'M1';
                const named = (list = []) =>
                    untouched ? [] : list.map((id) => prefix + id);
                const gone = named(command.gone);
                if (untouched) expect(now).toEqual(was);
                else
                    expect([now.topology, now.positions, now.shapeData])
                        .not // it did something
                        .toEqual([was.topology, was.positions, was.shapeData]);

                const left = new Set(ids(now));
                expect(left.size).toBe(ids(now).length);
                expect(
                    ids(was)
                        .filter((id) => !left.has(id))
                        .sort()
                ).toEqual(gone.sort());
                const moved = named(command.moved);
                for (const id of was.nodes)
                    if (left.has(id) && !moved.includes(id))
                        expect([id, now.positions[id]]).toEqual([
                            id,
                            was.positions[id]
                        ]);
                for (const shape of was.topology.shapes) {
                    const same = now.topology.shapes.find(
                        ({ id }) => id === shape.id
                    );
                    if (!same) continue;
                    if (shape.n)
                        expect(shape.n.some((id) => same.n?.includes(id))).toBe(
                            true
                        );
                    else
                        expect(now.shapeData[shape.id]).toEqual(
                            was.shapeData[shape.id]
                        );
                }
                // Only what was deleted leaves its place behind: see
                // “a deleted point another person’s edit still names”.
                expect(
                    Object.keys(now.positions)
                        .filter((id) => !now.nodes.includes(id))
                        .sort()
                ).toEqual(gone.filter((id) => was.nodes.includes(id)).sort());
            });
            // The canvas and the model name everything as the room does, so
            // the next edit starts from the same ids.
            DRAWINGS.forEach(([drawingId], index) =>
                expect(
                    idsOf(
                        window.currentFontModel
                            .findGlyph('n')
                            .drawings[index].toJSON().shapes
                    )
                ).toEqual(idsOf(c.mine('n', drawingId).shapes))
            );
            const stored = idsOf(c.mine('n').shapes);
            expect(
                idsOf(c.editor.getCurrentDrawingDataFromStack().shapes)
            ).toEqual(stored);
        });

        test('undo and redo bring the same ids back', async () => {
            const outlines = () =>
                DRAWINGS.map(([id]) => {
                    const outline = storedOutline(c.engine, id);
                    return [
                        outline.topology.shapes,
                        byId(outline),
                        c.mine('n', id)
                    ];
                });
            const before = outlines();
            await run(command);
            const after = outlines();
            let steps = 0;
            while (await c.engine.undo()) steps++;
            expect(steps).toBeGreaterThan(0);
            expect(outlines()).toEqual(before);
            while (steps--) await c.engine.redo();
            expect(outlines()).toEqual(after);
        });
    }
);
