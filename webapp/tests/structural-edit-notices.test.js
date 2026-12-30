/**
 * The notice about a lost structural edit: one per commit, in the window
 * whose user made the edit, with the lost outline to copy (CT-95).
 */
const {
    EDITS,
    GLYPH,
    clone,
    closeWindows,
    deliver,
    drawingOf,
    edit,
    fontJson,
    openPair,
    openWindow,
    receive,
    stored,
    use
} = require('./helpers/structural-edits');
const { Font } = require('../js/babelfont-model');
const { canonicalDrawing } = require('../js/collab-trace');
const {
    installStructuralEditNotices,
    lostEditMessage
} = require('../js/structural-edit-notices');
const { createLockManager } = require('./helpers/lock-manager');
const { WindowSync } = require('../js/window-sync');

const notices = () => [...document.querySelectorAll('.font-window-notice')];
const texts = () =>
    notices().map((notice) => notice.querySelector('span').textContent);
const button = (label) =>
    [...document.querySelectorAll('.font-window-notice button')].find(
        ({ textContent }) => textContent === label
    );
const dismissAll = () => {
    for (const notice of notices())
        notice.querySelector('[aria-label="Dismiss"]').click();
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

let clipboard;
beforeAll(() => installStructuralEditNotices());
beforeEach(() => {
    clipboard = [];
    global.ClipboardItem = class {
        constructor(representations) {
            this.representations = representations;
        }
    };
    Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
            write: async ([{ representations }]) => {
                clipboard.push(representations);
            }
        }
    });
});
afterEach(() => {
    dismissAll();
    closeWindows();
    delete window.windowRole;
    delete window.windowSync;
    delete window.glyphCanvas;
});

const copiedText = async () => {
    const blob = clipboard.at(-1)['text/plain'];
    const text = await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.readAsText(blob);
    });
    return JSON.parse(text).clipboardItems?.counterpunch ?? JSON.parse(text);
};

const inBoth = (change) => (drawing) => {
    change(drawing);
    change(drawingOf({ model: window.currentFontModel }, 'M2'));
};

test('one commit on two stations is one notice', () => {
    const [a, b] = openPair(false);
    edit(a, inBoth(EDITS.addContour.apply));
    edit(b, inBoth(EDITS.insertNode.apply));
    deliver(b, a);
    expect(texts()).toEqual([
        'Your change to ‘A’ (Regular, Bold) was replaced by a collaborator’s simultaneous edit.'
    ]);
    expect(button('Copy my outline')).toBeTruthy();
    expect(button('Show')).toBeTruthy();
});

test('it stays until it is dismissed', () => {
    jest.useFakeTimers();
    try {
        const [a, b] = openPair(false);
        edit(a, EDITS.addContour.apply);
        edit(b, EDITS.insertNode.apply);
        deliver(b, a);
        jest.advanceTimersByTime(60 * 60 * 1000);
        expect(texts()).toHaveLength(1);
        dismissAll();
        expect(texts()).toEqual([]);
    } finally {
        jest.useRealTimers();
    }
});

test('“Copy my outline” copies the lost outline of one drawing', async () => {
    const [a, b] = openPair(false);
    edit(a, EDITS.addContour.apply);
    const mine = canonicalDrawing(stored(a)).shapes;
    edit(b, EDITS.insertNode.apply);
    deliver(b, a);
    button('Copy my outline').click();
    await settle();
    expect(texts()).toHaveLength(1);
    expect(button('Copied')).toBeTruthy();
    const copied = await copiedText();
    expect(copied).toMatchObject({
        kind: 'selection',
        glyph: 'A',
        layerId: 'M1'
    });
    expect(copied.paths).toHaveLength(3);
    expect(copied.components).toEqual([
        expect.objectContaining({ reference: 'b', x: 5, y: 5 })
    ]);
    const sorted = (list) => list.map((entry) => JSON.stringify(entry)).sort();
    expect(sorted(canonicalDrawing({ shapes: copied.paths }).shapes)).toEqual(
        sorted(mine.filter((shape) => shape.nodes))
    );
});

test('and whole glyphs when several drawings are lost', async () => {
    const [a, b] = openPair(false);
    edit(a, inBoth(EDITS.addContour.apply));
    edit(b, inBoth(EDITS.insertNode.apply));
    deliver(b, a);
    button('Copy my outline').click();
    await settle();
    const copied = await copiedText();
    expect(copied.kind).toBe('glyphs');
    expect(copied.glyphs).toHaveLength(1);
    for (const { paths } of copied.glyphs[0].layers) {
        expect(paths).toHaveLength(3);
        expect(paths[1].nodes).toHaveLength(4);
        expect(paths[2].nodes[0]).toMatchObject({ x: 700, y: 700 });
    }
});

test('a clipboard that refuses is said', async () => {
    const [a, b] = openPair(false);
    edit(a, EDITS.addContour.apply);
    edit(b, EDITS.insertNode.apply);
    deliver(b, a);
    navigator.clipboard.write = async () => {
        throw new Error('denied');
    };
    button('Copy my outline').click();
    await settle();
    expect(button('Copied')).toBeUndefined();
    expect(texts()).toContain(
        'The outline couldn’t be copied to the clipboard.'
    );
});

test('“Show” opens the glyph at the drawing in a temporary tab', async () => {
    const [a, b] = openPair(false);
    edit(a, EDITS.addContour.apply, 'M2');
    edit(b, EDITS.insertNode.apply, 'M2');
    deliver(b, a);
    const shapedGlyphs = [];
    const outlineEditor = { active: false, selectDrawing: jest.fn() };
    window.glyphCanvas = {
        outlineEditor,
        editorTabs: {
            openTemporaryTab: jest.fn(() =>
                shapedGlyphs.push({ explicitGlyphName: 'A' })
            )
        },
        textRunEditor: {
            shapedGlyphs,
            selectGlyphByIndex: jest.fn(async () => {
                outlineEditor.active = true;
            })
        }
    };
    button('Show').click();
    await settle();
    expect(window.glyphCanvas.editorTabs.openTemporaryTab).toHaveBeenCalledWith(
        '/A '
    );
    expect(outlineEditor.selectDrawing.mock.calls[0][0].id).toBe('M2');
    expect(texts()).toHaveLength(1);
});

test('a later loss of an edit built on a lost one replaces its notice', () => {
    const [a, b] = openPair(false);
    edit(a, EDITS.addContour.apply);
    edit(b, EDITS.insertNode.apply);
    deliver(b, a);
    const [first] = notices();
    const lost = { documentId: GLYPH, glyphName: 'A', drawingId: 'M1' };
    window.dispatchEvent(
        new CustomEvent('structural-edit-lost', {
            detail: {
                ...lost,
                windowId: 'A',
                commitId: 'later',
                item: [100, 90],
                lost: [[100, 0, 91]],
                cause: 'collaborator',
                shapes: null
            }
        })
    );
    expect(notices()).toHaveLength(1);
    expect(first.isConnected).toBe(false);
});

test('commits lost together share one notice, with every outline', async () => {
    const [a, b] = openPair(false);
    edit(a, EDITS.addContour.apply, 'M1');
    edit(a, EDITS.deleteNode.apply, 'M2');
    edit(b, inBoth(EDITS.insertNode.apply));
    deliver(b, a);
    expect(texts()).toEqual([
        'Your change to ‘A’ (Regular, Bold) was replaced by a collaborator’s simultaneous edit.'
    ]);
    button('Copy my outline').click();
    await settle();
    const [{ layers }] = (await copiedText()).glyphs;
    expect(
        layers.map(({ paths }) => paths.map(({ nodes }) => nodes.length))
    ).toEqual([
        [5, 4, 3],
        [5, 3]
    ]);
});

/** `B` replaces A’s edit of Regular and deletes Bold, which A had edited. */
function loseBothDrawings() {
    const [a, b] = openPair(false);
    edit(a, EDITS.addContour.apply, 'M1');
    edit(a, EDITS.deleteNode.apply, 'M2');
    edit(b, EDITS.insertNode.apply, 'M1');
    use(b);
    b.engine.beginTransaction('remove', null, {
        compileChangeSource: 'keyboard-outline',
        compileEditType: null
    });
    const glyph = b.model.findGlyph('A');
    glyph.removeDrawing(glyph.drawings.findIndex(({ id }) => id === 'M2'));
    b.engine.endTransaction();
    deliver(b, a);
    return a;
}
const copied = async () => {
    button('Copy my outline').click();
    await settle();
    return copiedText();
};
const nodeCounts = ({ layers }) =>
    layers.map(({ layerId, master, paths }) => [
        layerId,
        master.masterIndex,
        paths.map(({ nodes }) => nodes.length)
    ]);
const BOTH_OUTLINES = [
    ['M1', 0, [5, 4, 3]],
    ['M2', 1, [5, 3]]
];

test('a drawing that is gone is in the copy, at its station', async () => {
    const a = loseBothDrawings();
    expect(stored(a, 'M2')).toBeUndefined();
    const { glyphs } = await copied();
    expect(glyphs.map(nodeCounts)).toEqual([BOTH_OUTLINES]);
    expect(texts()).toHaveLength(1);
});

test('the glyph is found under its new name', async () => {
    const [a, b] = openPair(false);
    edit(a, EDITS.addContour.apply, 'M1');
    edit(a, EDITS.deleteNode.apply, 'M2');
    edit(b, inBoth(EDITS.insertNode.apply));
    deliver(b, a);
    use(a);
    a.model.renameGlyphs([['A', 'other']]);
    a.model.renameGlyphs([['b', 'A']]);
    const { glyphs } = await copied();
    expect(glyphs.map(({ name }) => name)).toEqual(['other']);
    expect(glyphs.map(nodeCounts)).toEqual([BOTH_OUTLINES]);
});

test('another font in the window doesn’t change the copy', async () => {
    const a = loseBothDrawings();
    const json = fontJson();
    for (const glyph of json.glyphs) glyph.id = `other-${glyph.id}`;
    json.masters.pop();
    for (const glyph of json.glyphs) glyph.layers.pop();
    window.currentFontModel = Font.fromData(json);
    const { glyphs, masters } = await copied();
    expect(masters.map(({ name }) => name)).toEqual(['Regular', 'Bold']);
    expect(glyphs.map(nodeCounts)).toEqual([BOTH_OUTLINES]);
    expect(glyphs[0].name).toBe('A');
    use(a);
});

const report = (detail) =>
    window.dispatchEvent(
        new CustomEvent('structural-edit-lost', {
            detail: {
                documentId: GLYPH,
                glyphName: 'A',
                windowId: 'A',
                commitId: 'one',
                item: [100, 90],
                lost: [[100, 90, 1]],
                cause: 'collaborator',
                shapes: null,
                ...detail
            }
        })
    );

test('what can’t be copied is said', async () => {
    const [a] = openPair(false);
    const { shapes } = stored(a);
    report({ drawingId: 'M1', item: [100, 90], shapes });
    report({ drawingId: 'M2', item: [100, 91], lost: [[100, 91, 1]] });
    const copy = await copied();
    expect(copy.kind).toBe('selection');
    expect(texts()).toContain(
        'The outline of ‘A’ (Bold) isn’t in the copy. It can’t be rebuilt any more, or its station is gone.'
    );
});

test('no outline, no button to copy it', () => {
    openPair(false);
    const isShown = () => button('Copy my outline').style.display !== 'none';
    report({ drawingId: 'M2' });
    expect(texts()).toHaveLength(1);
    expect(isShown()).toBe(false);
    expect(button('Show').style.display).toBe('');
    report({
        drawingId: 'M1',
        item: [100, 91],
        lost: [[100, 91, 1]],
        shapes: fontJson().glyphs[1].layers[0].shapes
    });
    expect(texts()).toHaveLength(1);
    expect(isShown()).toBe(true);
});

test('commits lost at different times have a notice each', () => {
    const [a, b] = openPair(false);
    const now = jest.spyOn(Date, 'now');
    edit(a, EDITS.addContour.apply, 'M1');
    edit(b, EDITS.insertNode.apply, 'M1');
    deliver(b, a);
    now.mockReturnValue(Date.now() + 60 * 1000);
    edit(a, EDITS.addContour.apply, 'M2');
    edit(b, EDITS.insertNode.apply, 'M2');
    deliver(b, a);
    now.mockRestore();
    expect(texts()).toHaveLength(2);
});

test.each([
    [
        [{ stationName: 'Bold', cause: 'own-window' }],
        'Your change to ‘A’ (Bold) was replaced by a simultaneous edit in another of your windows.'
    ],
    [
        [{ stationName: 'Bold', cause: 'drawing-deleted' }],
        'Your change to ‘A’ (Bold) was lost because the drawing was deleted at the same time.'
    ],
    [
        [
            { stationName: 'Bold', cause: 'drawing-deleted' },
            { stationName: 'Thin', cause: 'drawing-recreated' }
        ],
        'Your change to ‘A’ (Bold, Thin) was lost because the drawings were deleted at the same time.'
    ],
    [
        [
            { stationName: 'Bold', cause: 'own-window' },
            { stationName: 'Thin', cause: 'collaborator' }
        ],
        'Your change to ‘A’ (Bold, Thin) was replaced by simultaneous edits.'
    ],
    [
        [{ stationName: null, cause: 'collaborator' }],
        'Your change to ‘A’ was replaced by a collaborator’s simultaneous edit.'
    ],
    [
        ['Thin', 'Light', 'Bold', 'Black'].map((stationName) => ({
            stationName,
            cause: 'collaborator'
        })),
        'Your change to ‘A’ (Thin, Light and 2 more) was replaced by a collaborator’s simultaneous edit.'
    ],
    [
        ['A', 'B', 'C', 'D', 'E'].map((glyphName) => ({
            glyphName,
            stationName: 'Bold',
            cause: 'collaborator'
        })),
        'Your change to ‘A’ (Bold), ‘B’ (Bold) and 3 more was replaced by a collaborator’s simultaneous edit.'
    ]
])('wording %#', (edits, message) => {
    expect(
        lostEditMessage(edits.map((entry) => ({ glyphName: 'A', ...entry })))
    ).toBe(message);
});

describe('a linked window’s edit', () => {
    const role = (isMain) => ({
        sessionId: 'test',
        isMainWindow: () => isMain,
        isLinkedWindow: () => !isMain,
        getRoleLabel: () => (isMain ? 'main' : 'linked')
    });

    /** Both windows on one channel; the engines act as their own window. */
    function linkedPair() {
        const main = openWindow('main', null, 100);
        const state = main.engine.encodeDocumentSet();
        const linked = openWindow('linked', state, 150);
        const other = openWindow('other', state, 900);
        for (const win of [main, linked]) {
            win.act = () => {
                use(win);
                window.windowRole = role(win === main);
                window.windowSync = win.sync;
            };
            const apply = win.engine.applyRemoteUpdate.bind(win.engine);
            win.engine.applyRemoteUpdate = (...args) => {
                win.act();
                return apply(...args);
            };
            win.act();
            win.sync = new WindowSync(win.engine, 'structural-edits');
        }
        const make = (change) => {
            linked.act();
            // The two share one window here. Knowing a peer, the linked one
            // sends its edits whatever the role says at that moment.
            linked.sync._peers.add('main');
            edit(linked, change);
        };
        const collide = () => {
            edit(other, EDITS.insertNode.apply);
            const packets = other.out.splice(0).map(clone);
            return (win) => {
                win.act();
                receive(
                    win,
                    packets.map((packet) => ({
                        ...packet,
                        update: Uint8Array.from(Object.values(packet.update))
                    }))
                );
            };
        };
        const close = () => {
            linked.act();
            linked.sync.announceClose();
            main.act();
        };
        const crash = () => {
            linked.sync._channel.close();
            linked.sync._releaseLinkedLock();
            main.act();
        };
        const destroy = () => {
            main.sync.destroy();
            linked.sync.destroy();
        };
        return { main, linked, make, collide, close, crash, destroy };
    }

    const message =
        'Your change to ‘A’ (Regular) was replaced by a collaborator’s simultaneous edit.';

    test('is shown there, and not in main', async () => {
        const { main, linked, make, collide, close, destroy } = linkedPair();
        make(EDITS.addContour.apply);
        await settle();
        expect(EDITS.addContour.present(stored(main))).toBe(true);
        const receiveIn = collide();
        receiveIn(main);
        expect(texts()).toEqual([]);
        receiveIn(linked);
        expect(texts()).toEqual([message]);
        // Read there: main has nothing left to say.
        dismissAll();
        close();
        await settle();
        expect(texts()).toEqual([]);
        destroy();
    });

    test('is shown in main when that window closes without the user reading it', async () => {
        const { main, make, collide, close, destroy } = linkedPair();
        make(EDITS.deleteNode.apply);
        await settle();
        collide()(main);
        expect(texts()).toEqual([]);
        close();
        await settle();
        expect(texts()).toEqual([message]);
        destroy();
    });

    test('is shown in main when that window had closed before the collision', async () => {
        const { main, make, collide, close, destroy } = linkedPair();
        make(EDITS.reverse.apply);
        await settle();
        close();
        await settle();
        collide()(main);
        expect(texts()).toEqual([message]);
        destroy();
    });

    describe('with Web Locks', () => {
        beforeEach(() => (navigator.locks = createLockManager()));
        afterEach(() => delete navigator.locks);
        const wait = () => new Promise((resolve) => setTimeout(resolve, 1100));

        test('is shown in main when that window crashes', async () => {
            const { main, make, collide, crash, destroy } = linkedPair();
            main.act();
            await settle();
            make(EDITS.deleteNode.apply);
            await settle();
            collide()(main);
            expect(texts()).toEqual([]);
            crash();
            await wait();
            expect(texts()).toEqual([message]);
            expect(main.sync.peers.has('linked')).toBe(false);
            destroy();
        });

        test('and not again when it was read before a usual close', async () => {
            const { main, linked, make, collide, close, destroy } =
                linkedPair();
            main.act();
            await settle();
            make(EDITS.deleteNode.apply);
            await settle();
            const receiveIn = collide();
            receiveIn(main);
            receiveIn(linked);
            dismissAll();
            // The lock can come before the closing message.
            linked.sync._releaseLinkedLock();
            main.act();
            await settle();
            close();
            await wait();
            expect(texts()).toEqual([]);
            destroy();
        });
    });
});
