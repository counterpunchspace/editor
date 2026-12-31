/**
 * Pen points a real Python script (Pyodide) changes while a collaborator
 * changes them too (CT-117).
 */
const {
    closeWindows,
    commitDrawing,
    deliver,
    openWindow,
    stored
} = require('./helpers/structural-edits');
const { runScript, startPython } = require('./helpers/pyodide');

const USER_DATA = 'com.schriftgestalt.Glyphs.userData';
const node = (json) => json.shapes.find(({ id }) => id === 'q').nodes[1];
const list = (json) => node(json).format_specific?.[USER_DATA]?.penPoints ?? [];

beforeAll(async () => {
    await startPython();
    require('../js/font-windows/other-fonts');
}, 60000);
let a, b;
beforeEach(() => {
    a = openWindow('a');
    commitDrawing(a, (json) => {
        node(json).format_specific = {
            [USER_DATA]: {
                penPoints: [
                    { t: 0.2, width: 10 },
                    { t: 0.6, width: 20 },
                    { t: 1, width: 30 }
                ]
            }
        };
    });
    a.out.length = 0;
    b = openWindow('b', a.engine.encodeDocumentSet());
});
afterEach(() => {
    closeWindows();
    jest.restoreAllMocks();
    delete window.fontManager;
});

/** The script and the collaborator’s change, neither knowing the other. */
async function together(script, change) {
    commitDrawing(b, (json) => change(list(json)));
    await runScript(
        a,
        `
d = Font().findGlyph("A").drawings[0]
n = next(s.asPath() for s in d.shapes if s.isPath() and s._data()["id"] == "q").nodes[1]
${script}`
    );
    const packets = a.out.slice();
    deliver(b, a);
    a.out.splice(0, a.out.length, ...packets);
    deliver(a, b);
    expect(list(stored(b))).toEqual(list(stored(a)));
    return list(stored(a));
}

test('a point both change stays one, with both changes', async () => {
    expect(
        await together('n.penPoints[1].t = 0.5', (points) => {
            points[1].width = 25;
        })
    ).toEqual([
        { t: 0.2, width: 10 },
        { t: 0.5, width: 25 },
        { t: 1, width: 30 }
    ]);
});

test('a point moved past others is the same one', async () => {
    const points = await together(
        `
p = n.penPoints[0]
p.t = 0.8
p.width = 15
assert [q.t for q in n.penPoints] == [0.6, 0.8, 1]
n.removePenPoint(0)
assert [q.t for q in n.penPoints] == [0.8, 1]`,
        (points) => {
            points[0].angle = 30;
        }
    );
    expect(points).toEqual([
        { t: 0.8, width: 15, angle: 30 },
        { t: 1, width: 30 }
    ]);
});

test('a point the collaborator removed stays removed', async () => {
    const points = await together('n.penPoints[1].width = 21', (points) => {
        points.splice(1, 1);
    });
    expect(points.map(({ t }) => t)).toEqual([0.2, 1]);
});
