/**
 * Scripts, the Assistant’s Apply and “Convert to Counterpunch” change the font
 * model first and then record the difference. What they record must be what
 * the documents hold afterwards: a part the documents don’t take is lost for
 * collaborators and after a reload, and nobody is told.
 *
 * So this changes, adds, removes and reorders every field of a font that has
 * all of them, on both routes and with both room layouts, and reads the
 * documents back each time.
 */
import {
    LAYOUTS,
    applyStaged,
    canonical,
    clone,
    distinctChangesOf,
    firstDifference,
    follower,
    modelOf,
    notStored,
    open,
    runScript,
    stage,
    stored
} from './helpers/applied-changes';
import { makeFontWithEverything } from './helpers/font-with-everything';

const ROUTES = {
    script: runScript,
    Apply: (engine, next) => {
        const result = applyStaged(engine, stage(engine, next));
        if (!result.applied)
            throw new Error(`not applied: ${result.conflicts[0].path}`);
    }
};

/** What is wrong after `change`; nothing, if all of it arrived. */
function problemsOf(route, layout, change) {
    const engine = open(makeFontWithEverything(), layout);
    const peer = follower(engine);
    const problems = [];
    const expectSame = (what, is, wanted) => {
        const found = firstDifference(is, wanted);
        if (found) problems.push(`${what}${found}`);
    };
    const before = modelOf(engine);
    const next = clone(engine._docView());
    change(next);
    const wanted = canonical(next);
    try {
        ROUTES[route](engine, next);
        expectSame('model', modelOf(engine), wanted);
        expectSame('documents', stored(engine), wanted);
        expectSame('other window', modelOf(peer), wanted);
        if (firstDifference(before, wanted)) {
            engine.undo();
            expectSame('model after undo', modelOf(engine), before);
            expectSame('documents after undo', stored(engine), before);
            engine.redo();
            expectSame('documents after redo', stored(engine), wanted);
            expectSame('model after redo', modelOf(engine), wanted);
        }
    } catch (error) {
        problems.push(`threw ${String(error.message || error).slice(0, 200)}`);
    }
    engine.destroy();
    peer.destroy();
    return problems;
}

const sample = open(makeFontWithEverything(), null);
const changes = distinctChangesOf(sample._docView());
sample.destroy();

afterEach(() => expect(notStored).toEqual([]));

describe.each(Object.keys(LAYOUTS))('%s', (layout) => {
    test.each(Object.keys(ROUTES))(
        'the documents take every change of a %s',
        (route) => {
            expect(changes.length).toBeGreaterThan(300);
            const failures = changes.flatMap(({ what, change }) => {
                const problems = problemsOf(route, LAYOUTS[layout], change);
                return problems.length ? [[what, ...problems]] : [];
            });
            expect(failures).toEqual([]);
        },
        120000
    );
});
