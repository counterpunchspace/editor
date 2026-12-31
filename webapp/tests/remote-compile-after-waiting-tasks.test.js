/**
 * Linked windows share one main thread. A window that receives an edit
 * starts its own compile only after the tasks that already wait there, such
 * as the compiled font of the window that made the edit.
 */
const { handleCommittedChangeRefresh } = require('../js/change-bridge-init');

const entries = [
    {
        op: 'set',
        path: 'glyphs.a.layers.m1.width',
        oldValue: 500,
        newValue: 510,
        compileChangeSource: 'keyboard-outline',
        compileEditType: null
    }
];

function openFont(order, name) {
    return {
        documentState: { changeVersion: 1 },
        compileRequestVersion: 1,
        requestRecompileWithoutDataChange: jest.fn(() => order.push(name)),
        fontModel: {}
    };
}

/** A task that waits already when the refresh starts. */
function waitingTask(run) {
    return new Promise((resolve) => {
        setTimeout(() => {
            run();
            resolve();
        }, 0);
    });
}

describe('compile of an edit from another window', () => {
    const original = window.fontManager;
    let order;

    beforeEach(() => {
        order = [];
        window.fontManager = { currentFont: openFont(order, 'compile') };
    });
    afterEach(() => {
        window.fontManager = original;
    });

    const refresh = (origin) =>
        handleCommittedChangeRefresh(entries, origin, {
            awaitWorkerSync: async () => {}
        });

    test('starts after a task that already waits', async () => {
        const waiting = waitingTask(() => order.push('reply'));
        await refresh('remote');
        await waiting;
        expect(order).toEqual(['reply', 'compile']);
    });

    test('an own edit compiles at once', async () => {
        const waiting = waitingTask(() => order.push('reply'));
        await refresh('local');
        await waiting;
        expect(order).toEqual(['compile', 'reply']);
    });

    test('a font opened in between gets no compile for the old edit', async () => {
        const waiting = waitingTask(() => {
            window.fontManager.currentFont = openFont(order, 'other font');
        });
        await refresh('remote');
        await waiting;
        expect(order).toEqual([]);
    });

    test('an own edit in between is compiled too, after it', async () => {
        const font = window.fontManager.currentFont;
        let ownRefresh;
        const waiting = waitingTask(() => {
            font.documentState.changeVersion += 1;
            order.push('own edit');
            ownRefresh = refresh('local');
        });
        await refresh('remote');
        await waiting;
        await ownRefresh;
        expect(order[0]).toBe('own edit');
        expect(order.filter((step) => step === 'compile')).toHaveLength(2);
    });
});
