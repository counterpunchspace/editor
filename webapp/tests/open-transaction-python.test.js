/**
 * A real Python script (Pyodide, the app’s own Python font model and hooks)
 * that waits while a collaborator edits (CT-107).
 */
const mockOtherWindows = [];
jest.mock('../js/font-windows/window-registry', () => ({
    fontWindows: () => mockOtherWindows
}));
const {
    closeWindows,
    clone,
    deliver,
    edit,
    openPair,
    openWindow,
    path,
    stored,
    use
} = require('./helpers/structural-edits');
const { runScript, startPython } = require('./helpers/pyodide');
const { useFont } = require('./helpers/python-script');

const document = (win) => clone(win.engine.captureYDocFontJson());
const model = (win) => clone(win.engine.getDocView());
const node = (win, contour, id) =>
    stored(win)
        .shapes.find((shape) => shape.id === contour)
        ?.nodes.find((entry) => entry.id === id);
const OPEN = `
d = Font().findGlyph("A").drawings[0]
def contour(id):
    return next(s.asPath() for s in d.shapes if s.isPath() and s._data()["id"] == id)
def point(id, contour_id):
    return next(n for n in contour(contour_id).nodes if n.id == id)
`;

beforeAll(async () => {
    await startPython();
    require('../js/font-windows/other-fonts');
}, 60000);
afterEach(() => {
    closeWindows();
    mockOtherWindows.length = 0;
    jest.restoreAllMocks();
    delete window.fontManager;
});

/** What a collaborator does while the script waits. */
const collaborator = (a, b, change) => () => {
    edit(b, change);
    deliver(b, a);
};
function expectSame(a, b) {
    deliver(a, b);
    expect(document(b)).toEqual(document(a));
    expect(model(a)).toEqual(document(a));
}

test('a script that waits keeps its edits, as one step', async () => {
    const [a, b] = openPair(true);
    const start = document(a);
    await runScript(
        a,
        `${OPEN}
point("p1", "p").x = 311
await meanwhile("moves q")
assert point("p1", "p").x == 311
assert point("q1", "q").x == 471
d.width = 640`,
        {
            'moves q': collaborator(a, b, (d) => {
                path(d, 'q').nodes[1].x = 471;
            })
        }
    );
    expectSame(a, b);
    expect(node(b, 'p', 'p1').x).toBe(311);
    expect(stored(b).width).toBe(640);
    a.engine.undo('A', 'M1');
    const undone = clone(start);
    undone.glyphs
        .find(({ name }) => name === 'A')
        .layers[0].shapes.find(({ id }) => id === 'q').nodes[1].x = 471;
    expect(document(a)).toEqual(undone);
});

test('what comes in between a script’s end and its commit', async () => {
    const [a, b] = openPair(true);
    edit(b, (d) => {
        path(d, 'q').nodes[1].x = 471;
    });
    // The script holds the thread, the packet waits: it’s in the queue
    // before anything the end of the script schedules.
    const { port1, port2 } = new (process.getBuiltinModule(
        'worker_threads'
    ).MessageChannel)();
    const seen = [];
    port1.on('message', () => {
        seen.push(a.engine.inTransaction);
        deliver(b, a);
    });
    window.sendPacket = () => port2.postMessage(1);
    await runScript(
        a,
        `${OPEN}
import js, time
point("p1", "p").x = 311
js.sendPacket()
time.sleep(0.05)`
    );
    while (!seen.length) await new Promise((resolve) => setTimeout(resolve));
    port1.close();
    // It came while the script’s edit was still open.
    expect(seen).toEqual([true]);
    expectSame(a, b);
    expect(node(b, 'p', 'p1').x).toBe(311);
    expect(node(b, 'q', 'q1').x).toBe(471);
});

describe('what a script holds', () => {
    test('is the same point, contour, anchor and guide afterwards', async () => {
        const [a, b] = openPair(true);
        edit(a, (d) => {
            d.addAnchor(1, 1, 'second');
            d.addGuide({ x: 1, y: 1, angle: 0 }, 'first');
            d.addGuide({ x: 2, y: 2, angle: 0 }, 'second');
        });
        deliver(a, b);
        await runScript(
            a,
            `${OPEN}
q, q2 = contour("q"), point("q2", "q")
p2 = point("p2", "p")
anchor = d.anchors[-1]
guide = d.guides[-1]
transform = next(s for s in d.shapes if s.isComponent()).asComponent().transform
await meanwhile("shifts everything")
assert (q._data()["id"], q2.id, p2.id) == ("q", "q2", "p2")
assert (anchor.name, guide.name) == ("second", "second")
q2.x = 777
p2.x = 778
anchor.x = 779
transform.translation = [780, 0]
q.closed = False`,
            {
                'shifts everything': collaborator(a, b, (d) => {
                    d.removeAnchor(0);
                    d.removeGuide(0);
                    path(d, 'p').insertNode(1, 5, 5, 'Line');
                    path(d, 'q').removeNode(0);
                    d.moveShape?.(0, 1);
                })
            }
        );
        expectSame(a, b);
        expect(node(b, 'q', 'q2').x).toBe(777);
        expect(node(b, 'p', 'p2').x).toBe(778);
        expect(stored(b).anchors.at(-1)).toMatchObject({
            name: 'second',
            x: 779
        });
        expect(
            stored(b).shapes.find(({ reference }) => reference).transform
                .translation
        ).toEqual([780, 0]);
        expect(stored(b).shapes.find(({ id }) => id === 'q').closed).toBe(
            false
        );
    });

    test('that was deleted is a clear error, and nothing else is written', async () => {
        const [a, b] = openPair(true);
        const failed = runScript(
            a,
            `${OPEN}
p1, q1 = point("p1", "p"), point("q1", "q")
p1.x = 311
await meanwhile("deletes q")
q1.x = 5`,
            {
                'deletes q': collaborator(a, b, (d) => {
                    d.removeShape(
                        d.data.shapes.findIndex(({ id }) => id === 'q')
                    );
                })
            }
        );
        await expect(failed).rejects.toThrow(
            'LookupError: A contour of glyph “A” was deleted while the script waited, so the script can’t read or change it any more.'
        );
        expectSame(a, b);
        expect(node(b, 'p', 'p1').x).toBe(311);
        expect(node(b, 'q', 'q1')).toBeUndefined();
    });

    test('is the same glyph when a collaborator renames it', async () => {
        const [a, b] = openPair(true);
        await runScript(
            a,
            `${OPEN}
glyph = Font().findGlyph("A")
p1 = point("p1", "p")
await meanwhile("renames A")
assert glyph.name == "Alpha"
p1.x = 311
d.width = 640`,
            {
                'renames A': () => {
                    for (const change of [
                        () => b.model.renameGlyphs(new Map([['A', 'Alpha']])),
                        () => b.model.addGlyph('A')
                    ]) {
                        use(b);
                        b.engine.beginTransaction('edit', null, {
                            compileChangeSource: 'font-info',
                            compileEditType: null
                        });
                        change();
                        b.engine.endTransaction();
                    }
                    deliver(b, a);
                }
            }
        );
        expectSame(a, b);
        expect(stored(b, 'M1', 'Alpha').width).toBe(640);
        expect(
            stored(b, 'M1', 'Alpha').shapes.find(({ id }) => id === 'p')
                .nodes[1].x
        ).toBe(311);
    });
});

test('what a script holds stays in its sets and dictionaries', async () => {
    const [a, b] = openPair(true);
    const { Font } = require('../js/babelfont-model');
    const asked = jest.spyOn(Font.prototype, '_itemMoves', 'get');
    const found = await runScript(
        a,
        `${OPEN}
g = Font().findGlyph("A")
held = {point("p2", "p"): "point", contour("q"): "contour", g: "glyph", d: "drawing"}
hashes = [hash(item) for item in held]
await meanwhile("change")
from pyodide.ffi import to_js
now = [point("p2", "p"), contour("q"), g, d]
to_js([held[item] for item in now] + [hashes == [hash(item) for item in held]])`,
        {
            change: () => {
                asked.mockClear();
                edit(b, (d) => {
                    path(d, 'p').removeNode(0);
                    d.moveShapes([0], 'forward');
                });
                deliver(b, a);
                use(b);
                b.engine.beginTransaction('edit', null, {
                    compileChangeSource: 'font-info',
                    compileEditType: null
                });
                b.model.renameGlyphs(new Map([['A', 'Aacute']]));
                b.engine.endTransaction();
                deliver(b, a);
            }
        }
    );
    expect(found).toEqual(['point', 'contour', 'glyph', 'drawing', true]);
    // Not with each access: only where the script asks for the font.
    expect(asked.mock.calls.length).toBeLessThanOrEqual(2);
    expectSame(a, b);
});

test('a script keeps what it changes in the font of another window', async () => {
    const [a, b] = openPair(true);
    const own = openWindow('own');
    // The other window has globals of its own; here they take turns.
    const inWindow = (win, call) => {
        useFont(win);
        try {
            return call();
        } finally {
            useFont(own);
        }
    };
    const guest = window.counterpunchPythonGuest;
    mockOtherWindows.push({
        currentFontModel: a.model,
        counterpunchPythonGuest: {
            begin: (code) => inWindow(a, () => guest.begin(code)),
            end: (...given) => inWindow(a, () => guest.end(...given))
        }
    });
    const before = document(own);
    await runScript(
        own,
        `
[other] = OtherFonts()
d = other.findGlyph("A").drawings[0]
p = next(s.asPath() for s in d.shapes if s.isPath() and s._data()["id"] == "p")
p1 = next(n for n in p.nodes if n.id == "p1")
p1.x = 311
await meanwhile("shifts p1")
assert p1.x == 311
p1.y = 312`,
        {
            'shifts p1': collaborator(a, b, (d) => {
                path(d, 'p').insertNode(1, 5, 5, 'Line');
            })
        }
    );
    expectSame(a, b);
    expect(node(b, 'p', 'p1')).toMatchObject({ x: 311, y: 312 });
    expect(document(own)).toEqual(before);
    const items = a.engine
        .getChangeLog()
        .filter(({ editSource }) => editSource === 'python')
        .map(({ historyItemId }) => historyItemId);
    expect(new Set(items).size).toBe(1);
});
