/**
 * One person runs a command that changes a drawing’s structure while another
 * moves something in it; neither has the other’s edit yet. The move stays
 * unless what it moved was removed, whoever’s edit wins and whichever arrives
 * first. The command goes through the canvas’s own commit, the rooms are two
 * real engines.
 */
const {
    COMMANDS,
    MOVES,
    openStructuralCanvas,
    storedOutline
} = require('./helpers/canvas-structural-commands');

let c;
afterEach(() => c?.close());

/** Where something is stored, by id. */
function placeOf(drawing, id) {
    for (const shape of drawing.shapes) {
        if (shape.id === id) return shape.transform.translation;
        const node = shape.nodes?.find((node) => node.id === id);
        if (node) return [node.x, node.y];
    }
    const anchor = drawing.anchors.find((anchor) => anchor.id === id);
    return anchor ? [anchor.x, anchor.y] : null;
}

async function editAtOnce(command, move, { canvasWins, first, linkedWindow }) {
    c = openStructuralCanvas({
        linkedWindow,
        clientIds: canvasWins
            ? { canvas: 900, peer: 100 }
            : { canvas: 100, peer: 900 }
    });
    c.part();
    c.collaborator('n', move.change);
    const moved = c.theirs('n');
    await command.run(c);
    await c.editor.flushPendingKeyboardPreviewCommit();
    const edited = c.mine('n');
    await c.meet(first);

    expect(c.theirs('n')).toEqual(c.mine('n'));
    const removed = [...(command.gone ?? []), ...(command.goneAnchors ?? [])];
    for (const id of move.ids) {
        const place = placeOf(c.mine('n'), id);
        if (removed.includes(id)) expect([id, place]).toEqual([id, null]);
        // Both moved it: one of the two places stays.
        else if (command.moved?.includes(id))
            expect([placeOf(moved, id), placeOf(edited, id)]).toContainEqual(
                place
            );
        else expect([id, place]).toEqual([id, placeOf(moved, id)]);
    }
    // And the command is still done.
    expect(storedOutline(c.engine).topology.shapes).toEqual(
        storedOutline(c.peer).topology.shapes
    );
    expect(c.mine('n').shapes.map(({ id }) => id)).toEqual(
        edited.shapes.map(({ id }) => id)
    );
    c.close();
    c = null;
}

describe.each([
    ['a collaborator', false],
    ['another window', true]
])('while %s', (_who, linkedWindow) => {
    test.each(
        COMMANDS.flatMap((command) =>
            [true, false].flatMap((canvasWins) =>
                MOVES.map((move) => [
                    move.name,
                    command.name,
                    canvasWins ? 'the command' : 'the move',
                    command,
                    move,
                    canvasWins
                ])
            )
        )
    )(
        'moves %s: %s; %s wins',
        async (_moved, _name, _wins, command, move, canvasWins) => {
            for (const first of linkedWindow ? [null] : ['canvas', 'peer'])
                await editAtOnce(command, move, {
                    canvasWins,
                    first,
                    linkedWindow
                });
        }
    );
});

test('a deleted point another person’s edit still names', async () => {
    // Why a deleted item’s place stays: their simultaneous edit of the
    // structure may win, and its outline has the point.
    const command = (name) => COMMANDS.find((entry) => entry.name === name);
    c = openStructuralCanvas({ clientIds: { canvas: 100, peer: 900 } });
    c.part();
    c.collaborator('n', (d) => d.shapes.reverse());
    await command('delete a point between lines').run(c);
    await c.meet();

    expect(c.theirs('n')).toEqual(c.mine('n'));
    expect(placeOf(c.mine('n'), 'square1')).toEqual([500, 100]);
});
