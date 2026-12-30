/**
 * Every canvas command that loses to a collaborator’s simultaneous edit, and
 * is then put back with “Combine”: both stations hold what the command makes
 * of the collaborator’s outline, or the button isn’t there (CT-95).
 */
const {
    COMMANDS,
    openStructuralCanvas
} = require('./helpers/canvas-structural-commands');
const { clone } = require('./helpers/canvas-with-peer');
const { fillOf } = require('./helpers/outline-fill');
const {
    installStructuralEditNotices
} = require('../js/structural-edit-notices');

const STATIONS = ['M1', 'M2'];
const node = (x, y) => ({ x, y, nodetype: 'Line', smooth: false });
const shape = (d, id) =>
    d.shapes.find((candidate) => candidate.id.replace('bold-', '') === id);
/** What the collaborator does to both stations. */
const THEIRS = {
    'inserts a point': (d) =>
        shape(d, 'square').nodes.splice(2, 0, node(507, 180)),
    'inserts a point in another contour': (d) =>
        shape(d, 'tail').nodes.splice(1, 0, node(920, 310)),
    'adds a contour': (d) =>
        d.shapes.push({
            closed: true,
            nodes: [node(10, 600), node(90, 600), node(90, 690)]
        }),
    'removes a contour': (d) =>
        d.shapes.splice(d.shapes.indexOf(shape(d, 'tail')), 1),
    'reverses a contour': (d) => shape(d, 'square').nodes.reverse()
};

let c;
beforeAll(() => installStructuralEditNotices());
afterEach(() => {
    for (const button of document.querySelectorAll('[aria-label="Dismiss"]'))
        button.click();
    c?.close();
});

const button = () =>
    [...document.querySelectorAll('.font-window-notice button')].find(
        ({ textContent, style }) =>
            textContent === 'Combine' && style.display !== 'none'
    );
const run = async (command) => {
    await command.run(c);
    await c.editor.flushPendingKeyboardPreviewCommit();
};
const theyDo = (change) => {
    for (const station of STATIONS) c.collaborator('n', change, station);
};
const withoutIds = (key, value) => (key === 'id' ? undefined : value);
/** Each station’s shapes, in any order. */
const contents = () =>
    STATIONS.map((station) =>
        c
            .mine('n', station)
            .shapes.map((shape) => JSON.stringify(shape, withoutIds))
            .sort()
    );
const fills = () =>
    STATIONS.map((station) => fillOf(c.mine('n', station).shapes));

/** How many of the commands. */
const offered = {};
describe.each(Object.keys(THEIRS))('a collaborator %s', (name) => {
    test.each(COMMANDS.map((command) => [command.name, command]))(
        'while somebody runs “%s”',
        async (_name, command) => {
            c = openStructuralCanvas({ clientIds: { canvas: 100, peer: 900 } });
            c.part();
            theyDo(THEIRS[name]);
            await run(command);
            await c.meet();
            const combine = button();
            if (!combine) return;
            offered[name] = (offered[name] ?? 0) + 1;
            const before = contents();
            combine.click();
            await new Promise((resolve) => setTimeout(resolve, 0));
            for (const station of STATIONS) {
                expect(c.theirs('n', station)).toEqual(c.mine('n', station));
                const inModel = window.currentFontModel
                    .findGlyph('n')
                    .findDrawingById(station);
                expect(clone(inModel.toJSON().shapes)).toEqual(
                    c.mine('n', station).shapes
                );
            }
            const combined = contents();
            const filled = fills();
            const together = STATIONS.map((station) => c.mine('n', station));

            expect(c.engine.undo('n', 'M1')).not.toBeNull();
            expect(contents()).toEqual(before);
            expect(c.engine.redo('n', 'M1')).not.toBeNull();
            for (const [index, station] of STATIONS.entries())
                expect(c.mine('n', station)).toEqual(together[index]);
            c.close();

            // One after the other.
            c = openStructuralCanvas();
            await run(command);
            theyDo(THEIRS[name]);
            expect(combined).toEqual(contents());
            expect(filled).toEqual(fills());
        }
    );
});

test('most commands can be combined with each of them', () => {
    expect(COMMANDS).toHaveLength(45);
    expect(offered).toEqual({
        'inserts a point': 26,
        'inserts a point in another contour': 34,
        'adds a contour': 25,
        'removes a contour': 34,
        'reverses a contour': 14
    });
});
