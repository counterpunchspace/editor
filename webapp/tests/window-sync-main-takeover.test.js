/**
 * A linked window becomes main after main is gone. Nothing that main had not
 * confirmed may get lost: edits on their way, edits still in a field or an
 * open transaction, edits of other linked windows, and in a font that is a
 * file everything that was never saved. The engines, the windows’ channel,
 * the Web Locks and the storage behave as in the browser; only the reload is
 * a stand-in.
 */
global.structuredClone ??= function clone(value) {
    if (value === null || typeof value !== 'object') return value;
    if (ArrayBuffer.isView(value)) return new Uint8Array(value);
    if (Array.isArray(value)) return value.map(clone);
    return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, clone(item)])
    );
};
require('fake-indexeddb/auto');
const { createLockManager } = require('./helpers/lock-manager');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { WindowSync } = require('../js/window-sync');
const { CloudDurableWal } = require('../js/cloud-durable-wal');
const { applyUnsentRowsInOrder } = require('../js/cloud-adapter-wal-restore');
const { collaborationMessageKey } = require('../js/collaboration-message');
const { mergeUpdates } = require('../js/rust-yrs');
const { trackPendingCommit } = require('../js/pending-edits');
const { loadFontHandover } = require('../js/main-takeover');
const { readFontHandover } = require('../js/font-handover');

const MAIN = {
    sessionId: 'takeover',
    isMainWindow: () => true,
    isLinkedWindow: () => false,
    getRoleLabel: () => 'Main'
};
const LINKED = {
    ...MAIN,
    isMainWindow: () => false,
    isLinkedWindow: () => true,
    getRoleLabel: () => 'Linked'
};

const glyph = (name, codepoint) => ({
    name,
    id: `id-${name}`,
    category: 'Base',
    codepoints: [codepoint],
    exported: true,
    layers: [
        {
            id: 'M1',
            width: 300,
            master: { type: 'DefaultForMaster', master: 'M1' },
            shapes: [],
            anchors: [],
            guides: []
        }
    ]
});
const fontJson = () => ({
    upm: 1000,
    version: [1, 0],
    date: '2026-01-01T00:00:00Z',
    note: '',
    names: { family_name: { dflt: 'Takeover' } },
    axes: [],
    instances: [],
    masters: [
        {
            id: 'M1',
            name: { dflt: 'Regular' },
            location: {},
            guides: [],
            metrics: {},
            kerning: {}
        }
    ],
    glyphs: [glyph('a', 97), glyph('b', 98), glyph('c', 99)],
    features: { classes: {}, prefixes: {}, features: [] }
});

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition) {
    for (let i = 0; i < 300 && !condition(); i++) await settle(10);
    if (!condition()) throw new Error(`Waited in vain: ${condition}`);
}

const widths = (engine) =>
    Object.fromEntries(
        engine
            .getFontJsonSnapshot()
            .glyphs.map(({ name, layers }) => [name, layers[0].width])
    );
const setWidth = (engine, name, value) =>
    engine.recordChange(
        ['glyphs', name, 'layers', 'M1'],
        'width',
        widths(engine)[name],
        value
    );

const KEPT_KEYS = ['windowRole', 'cloudPlugin', 'fontManager', 'windowSync'];
const saved = {};
let windows;
let main;
let assetId;
let testCount = 0;

/** Another window on main’s font: its own engine, joined to the channel. */
function openWindow(id, role = LINKED) {
    const engine = new PatchSyncEngine(id);
    if (main) {
        engine.setFontJson(fontJson());
        engine.applyDocumentSetState(main.engine.encodeDocumentSet());
        engine.importChangeLog(main.engine.getChangeLog());
    } else engine.initFromJson(fontJson());
    window.windowRole = role;
    const sync = new WindowSync(engine, `takeover-${testCount}`);
    window.windowRole = LINKED;
    const reload = jest
        .spyOn(sync, '_becomeMainWindow')
        .mockImplementation(() => {});
    const opened = { id, engine, sync, reload };
    windows.push(opened);
    if (role === LINKED) {
        main.sync._peers.add(id);
        announceFontHome();
    }
    return opened;
}

/** Main tells the linked windows where it has the font. */
function announceFontHome(font = window.fontManager?.currentFont) {
    const linkedFont = window.fontManager?.currentFont;
    if (font) window.fontManager.currentFont = font;
    main.asMain(() => main.sync.announceFontHome?.());
    if (font) window.fontManager.currentFont = linkedFont;
}

const pluginNamed = (id) => ({ getId: () => id });
const cloudFont = () => ({
    path: assetId,
    sourcePlugin: pluginNamed('cloud'),
    isCloudBacked: () => true
});
const memoryFont = (path = '/A.babelfont', fields = {}) => ({
    path,
    sourcePlugin: pluginNamed('memory'),
    isCloudBacked: () => false,
    ...fields
});

/** Main takes its messages as main; it never gets those it `ignores`. */
function openMain() {
    main = openWindow('main', MAIN);
    main.ignores = false;
    const handle = main.sync._handleMessage.bind(main.sync);
    const flush = main.sync._flushPendingYjsUpdates.bind(main.sync);
    const asMain = (run) => {
        window.windowRole = MAIN;
        try {
            return run();
        } finally {
            window.windowRole = LINKED;
        }
    };
    main.asMain = asMain;
    main.sync._handleMessage = (message) => {
        if (!main.ignores) asMain(() => handle(message));
    };
    main.sync._flushPendingYjsUpdates = (options) =>
        asMain(() => flush(options));
}

/** Main is gone without a word: its lock is free and it hears nothing. */
async function crashMain(...others) {
    main.ignores = true;
    main.sync._send = () => false;
    main.sync.mainLivenessState.lockRelease();
    await until(() => others.every(({ sync }) => sync.mainMissingLatched));
}

async function takeOver(opened) {
    opened.sync.claimMainWindow();
    await until(() => opened.reload.mock.calls.length);
}

/** What the room gets from this device once the new main is connected. */
async function roomAfterTakeover(roomShards) {
    const room = new PatchSyncEngine('room');
    room.setFontJson(fontJson());
    room.applyDocumentSetState(roomShards);
    const wal = new CloudDurableWal();
    await wal.load(assetId);
    const rows = wal.recordsFor();
    wal.close();
    for (const documentId of new Set(rows.map((row) => row.documentId))) {
        const { waiting } = applyUnsentRowsInOrder(
            rows.filter((row) => row.documentId === documentId),
            {
                documentId,
                doc: () => room.getDocumentInstance(documentId),
                update: (row) => row.updateBytes,
                apply: (row, update) =>
                    room.applyRemoteUpdate(
                        update,
                        undefined,
                        [row.collaborationMessage],
                        documentId,
                        { captureInUndo: false }
                    )
            }
        );
        expect(waiting).toEqual([]);
    }
    return { room, rows };
}

beforeEach(() => {
    for (const key of KEPT_KEYS) saved[key] = window[key];
    for (const level of ['log', 'warn', 'info'])
        jest.spyOn(console, level).mockImplementation(() => {});
    testCount += 1;
    windows = [];
    main = null;
    navigator.locks = createLockManager();
    openMain();
});

afterEach(() => {
    window.windowRole = LINKED;
    for (const { sync, engine } of windows) {
        sync.destroy();
        engine.destroy();
    }
    window.history.replaceState(null, '', '/');
    delete navigator.locks;
    Object.assign(window, saved);
    document.getElementById('linked-make-main-banner')?.remove();
    document.body.innerHTML = '';
    jest.restoreAllMocks();
});

describe('taking over a cloud font', () => {
    let room;

    beforeEach(() => {
        assetId = `asset-${testCount}`;
        window.cloudPlugin = {
            activeAssetId: assetId,
            applyRelayedConnectionState: () => {}
        };
        window.fontManager = {
            currentFont: cloudFont()
        };
        // Main gave a linked window its URL.
        window.history.replaceState(null, '', `/?file=cloud://${assetId}`);
        room = main.engine.encodeDocumentSet();
    });

    test('an edit main never got reaches the room', async () => {
        const linked = openWindow('linked');
        main.ignores = true;
        setWidth(linked.engine, 'a', 410);
        await settle();
        setWidth(linked.engine, 'a', 420);
        await crashMain(linked);
        await takeOver(linked);

        const after = await roomAfterTakeover(room);
        expect(widths(after.room)).toEqual({ a: 420, b: 300, c: 300 });
        after.room.destroy();
    });

    test('an edit main had but didn’t store reaches the room', async () => {
        const linked = openWindow('linked');
        main.sync._peers.add('linked');
        setWidth(main.engine, 'b', 510);
        await until(() => widths(linked.engine).b === 510);
        await crashMain(linked);
        await takeOver(linked);

        const after = await roomAfterTakeover(room);
        expect(widths(after.room).b).toBe(510);
        after.room.destroy();
    });

    test('edits of another linked window reach the room, also those the new main doesn’t hold', async () => {
        const other = openWindow('other');
        main.ignores = true;
        setWidth(other.engine, 'c', 610);
        await settle();
        // Opened later, from what main had: it never saw that edit.
        const linked = openWindow('linked');
        await crashMain(linked, other);
        await takeOver(linked);

        const after = await roomAfterTakeover(room);
        expect(widths(after.room).c).toBe(610);
        after.room.destroy();
    });

    test('an edit made in a field when main went away reaches the room', async () => {
        const linked = openWindow('linked');
        let finish;
        trackPendingCommit(
            new Promise((resolve) => {
                finish = resolve;
            }).then(() => setWidth(linked.engine, 'a', 430))
        );
        await crashMain(linked);
        linked.sync.claimMainWindow();
        await settle();
        expect(linked.reload).not.toHaveBeenCalled();
        finish();
        await until(() => linked.reload.mock.calls.length);

        const after = await roomAfterTakeover(room);
        expect(widths(after.room).a).toBe(430);
        after.room.destroy();
    });

    test('an edit in an open transaction reaches the room', async () => {
        const linked = openWindow('linked');
        linked.engine.beginTransaction('Drag', null, {
            compileChangeSource: 'canvas-pointer',
            compileEditType: 'outline'
        });
        setWidth(linked.engine, 'a', 440);
        await crashMain(linked);
        await takeOver(linked);

        const after = await roomAfterTakeover(room);
        expect(widths(after.room).a).toBe(440);
        after.room.destroy();
        linked.engine.abortTransaction();
        linked.engine.endTransaction();
    });

    test('a window forgets edits once main says that the room has them', async () => {
        const linked = openWindow('linked');
        setWidth(linked.engine, 'a', 410);
        await until(() => widths(main.engine).a === 410);
        room = main.engine.encodeDocumentSet();
        main.sync.broadcastCloudConnectionStatus({
            assetId,
            status: 'connected',
            pendingSyncCount: 0,
            roomHasAllEdits: true
        });
        await settle();
        setWidth(linked.engine, 'a', 420);
        await settle();
        await crashMain(linked);
        await takeOver(linked);

        const after = await roomAfterTakeover(room);
        expect(widths(after.room).a).toBe(420);
        expect(after.rows).toHaveLength(1);
        after.room.destroy();
    });

    test('the window stays as it is when its edits can’t be stored', async () => {
        const linked = openWindow('linked');
        main.ignores = true;
        setWidth(linked.engine, 'a', 410);
        const append = jest
            .spyOn(CloudDurableWal.prototype, 'append')
            .mockRejectedValue(new Error('The disk is full.'));
        await crashMain(linked);
        linked.sync.claimMainWindow();
        await until(
            () => linked.sync.mainLivenessState.kind === 'linked-missing'
        );
        expect(document.body.textContent).toContain('The disk is full.');
        expect(linked.reload).not.toHaveBeenCalled();
        expect(linked.sync.linkedReadOnly).toBe(true);

        // Trying again works, and keeps the edit.
        append.mockRestore();
        await takeOver(linked);
        const after = await roomAfterTakeover(room);
        expect(widths(after.room).a).toBe(410);
        after.room.destroy();
    });
});

describe('main goes away without a takeover', () => {
    let room;

    beforeEach(() => {
        assetId = `asset-${testCount}`;
        window.cloudPlugin = {
            activeAssetId: assetId,
            applyRelayedConnectionState: () => {}
        };
        window.fontManager = {
            currentFont: cloudFont()
        };
        // Main gave a linked window its URL.
        window.history.replaceState(null, '', `/?file=cloud://${assetId}`);
        room = main.engine.encodeDocumentSet();
    });

    const isStored = async () => {
        const after = await roomAfterTakeover(room);
        const { a } = widths(after.room);
        after.room.destroy();
        return a === 410;
    };

    test('main reloads: a linked window closes only once the edits main never got are stored', async () => {
        const linked = openWindow('linked');
        const stored = [];
        linked.sync.onMainWindowClosing(() => stored.push(isStored()));
        main.ignores = true;
        setWidth(linked.engine, 'a', 410);
        await settle();
        main.sync._send({ type: 'main-window-closing' });
        await until(() => stored.length);
        expect(await stored[0]).toBe(true);
    });

    test('main crashes: the edits it never got are stored though nobody takes over', async () => {
        const linked = openWindow('linked');
        main.ignores = true;
        setWidth(linked.engine, 'a', 410);
        await crashMain(linked);
        await settle(50);
        expect(await isStored()).toBe(true);
        expect(linked.reload).not.toHaveBeenCalled();
    });

    test('a linked window closed right after an edit: main gets it and passes it on', async () => {
        const linked = openWindow('linked');
        const relay = jest.spyOn(main.engine, 'relayPeerPacketToCloud');
        setWidth(linked.engine, 'a', 410);
        linked.sync.announceClose();
        linked.sync._channel.close();
        await until(() => widths(main.engine).a === 410);
        expect(relay).toHaveBeenCalledTimes(1);
    });
});

describe('taking over a font that isn’t in the cloud', () => {
    test('keeps the whole font, with the last edits of every window', async () => {
        window.cloudPlugin = undefined;
        window.fontManager = {
            currentFont: memoryFont()
        };
        setWidth(main.engine, 'a', 410);
        const linked = openWindow('linked');
        const other = openWindow('other');
        main.ignores = true;
        setWidth(linked.engine, 'b', 420);
        await settle();
        let finish;
        trackPendingCommit(
            new Promise((resolve) => {
                finish = resolve;
            }).then(() => setWidth(other.engine, 'c', 430))
        );
        await crashMain(linked, other);
        linked.sync.claimMainWindow();
        await settle();
        finish();
        await until(() => linked.reload.mock.calls.length);

        const [handoverId] = linked.reload.mock.calls[0];
        window.history.replaceState(null, '', `/?handover=${handoverId}`);
        const handover = await loadFontHandover('memory://A.babelfont');
        window.history.replaceState(null, '', '/');
        const { fontData } = readFontHandover(handover);
        expect(
            fontData.glyphs.map(({ name, layers }) => [name, layers[0].width])
        ).toEqual([
            ['a', 410],
            ['b', 420],
            ['c', 430]
        ]);
        expect(handover.changeLog).toHaveLength(3);
    });
});

describe('two linked windows offer the takeover', () => {
    beforeEach(() => {
        window.cloudPlugin = undefined;
        window.fontManager = { currentFont: memoryFont() };
    });

    test('one becomes main; the other stays read-only and lets go of its document', async () => {
        const first = openWindow('first');
        const second = openWindow('second');
        const closed = jest.fn();
        second.sync.onMainWindowClosing(closed);
        await crashMain(first, second);
        // The browser takes a moment to leave the page.
        first.reload.mockImplementation(() =>
            first.sync._send({ type: 'claim-main' })
        );
        first.sync.claimMainWindow();
        second.sync.claimMainWindow();
        const readOnly = [];
        for (let i = 0; i < 10; i++) {
            await settle(2);
            readOnly.push(second.sync.linkedReadOnly);
        }
        await until(() => first.reload.mock.calls.length);
        await settle();

        expect(readOnly).not.toContain(false);
        expect(second.reload).not.toHaveBeenCalled();
        expect(closed).toHaveBeenCalledTimes(1);

        // It couldn’t be closed, and the first window reloads now.
        first.sync.destroy();
        await settle();
        second.sync.claimMainWindow();
        await settle();
        expect(second.reload).not.toHaveBeenCalled();
        expect(second.sync.linkedReadOnly).toBe(true);
        expect(document.querySelector('[data-action="make-main"]')).toBeNull();
    });

    test('the other can take over when the first one crashes before it is done', async () => {
        const first = openWindow('first');
        const second = openWindow('second');
        await crashMain(first, second);
        let failFirst;
        trackPendingCommit(
            new Promise((_resolve, reject) => {
                failFirst = reject;
            })
        ).catch(() => {});
        first.sync.claimMainWindow();
        await settle();
        failFirst(new Error('Not now'));
        await until(() => document.body.textContent.includes('Not now'));
        await takeOver(second);
        expect(first.reload).not.toHaveBeenCalled();
    });
});

describe('main saves the font elsewhere, then crashes', () => {
    const saved = {};

    beforeEach(() => {
        saved.pluginRegistry = window.pluginRegistry;
        window.pluginRegistry = { get: pluginNamed };
        assetId = `asset-${testCount}`;
        window.cloudPlugin = {
            activeAssetId: null,
            getCurrentAssetIdForSharing: () => assetId,
            applyRelayedConnectionState: () => {}
        };
    });

    afterEach(() => {
        window.pluginRegistry = saved.pluginRegistry;
    });

    test('from the cloud to a file: the takeover keeps the whole font for that file and sends nothing to the room', async () => {
        window.fontManager = { currentFont: cloudFont() };
        const linked = openWindow('linked');
        setWidth(linked.engine, 'a', 410);
        await settle();
        announceFontHome(
            memoryFont('/B.babelfont', { sourceFileHash: '3:saved' })
        );
        await settle();
        setWidth(linked.engine, 'b', 420);
        await settle();
        expect(linked.sync._unconfirmedEdits).toEqual([]);
        await crashMain(linked);
        await takeOver(linked);

        const [handoverId] = linked.reload.mock.calls[0];
        expect(handoverId).toBeTruthy();
        window.history.replaceState(null, '', `/?handover=${handoverId}`);
        const handover = await loadFontHandover('memory://B.babelfont');
        expect(handover.baseline.sourceFileHash).toBe('3:saved');
        expect(
            readFontHandover(handover).fontData.glyphs.map(
                ({ layers }) => layers[0].width
            )
        ).toEqual([410, 420, 300]);
        const wal = new CloudDurableWal();
        expect(await wal.load(assetId)).toEqual([]);
        wal.close();
    });

    test('from one file to another: linked windows name the new one', async () => {
        window.history.replaceState(null, '', '/?file=memory://A.babelfont');
        window.fontManager = { currentFont: memoryFont() };
        openWindow('linked');
        announceFontHome(memoryFont('/B.babelfont'));
        await settle();
        expect(new URLSearchParams(window.location.search).get('file')).toBe(
            'memory://B.babelfont'
        );
        expect(window.fontManager.currentFont.path).toBe('/B.babelfont');
    });
});

describe('what a takeover can’t keep', () => {
    const goOn = () => document.querySelector('[data-action="go-on"]');

    beforeEach(() => {
        window.cloudPlugin = undefined;
        window.fontManager = { currentFont: memoryFont() };
        const wait = window.setTimeout.bind(window);
        jest.spyOn(window, 'setTimeout').mockImplementation(
            (run, ms, ...rest) => wait(run, ms === 11000 ? 30 : ms, ...rest)
        );
    });

    test('a window that doesn’t answer: the user is told, and decides', async () => {
        const linked = openWindow('linked');
        const other = openWindow('other');
        await crashMain(linked, other);
        other.sync._handleMessage = () => {};
        linked.sync.claimMainWindow();
        await until(goOn);
        expect(document.body.textContent).toContain('doesn’t answer');
        expect(linked.reload).not.toHaveBeenCalled();
        expect(linked.sync.linkedReadOnly).toBe(true);
        goOn().click();
        await until(() => linked.reload.mock.calls.length);
    });

    test('going on without one silent window doesn’t cover the next', async () => {
        const linked = openWindow('linked');
        const first = openWindow('first');
        const second = openWindow('second');
        await crashMain(linked, first, second);
        first.sync._handleMessage = () => {};
        linked.sync.claimMainWindow();
        await until(goOn);
        const told = document.getElementById('linked-make-main-banner');
        expect(told.textContent.match(/doesn’t answer/g)).toHaveLength(1);

        second.sync._handleMessage = () => {};
        goOn().click();
        await until(() => goOn() && !told.isConnected);
        expect(linked.reload).not.toHaveBeenCalled();
        goOn().click();
        await until(() => linked.reload.mock.calls.length);
    });

    test('changes of a glyph this window hasn’t loaded: the user is told, and decides', async () => {
        const linked = openWindow('linked');
        let update;
        main.engine.onLocalUpdate((bytes) => (update = bytes));
        setWidth(main.engine, 'a', 410);
        await settle();
        linked.sync._handleMessage({
            type: 'yjs-update',
            sessionId: 'takeover',
            windowId: 'other',
            serial: 1,
            updates: [{ documentId: 'glyph:id-z', update }]
        });
        await settle();
        expect(linked.sync.heldUntilLoadedCount('glyph:id-z')).toBe(1);
        await crashMain(linked);
        linked.sync.claimMainWindow();
        await until(goOn);
        expect(linked.reload).not.toHaveBeenCalled();
        goOn().click();
        await until(() => linked.reload.mock.calls.length);
    });
});

describe('edits of a cloud font that main hasn’t confirmed', () => {
    let room;

    beforeEach(() => {
        assetId = `asset-${testCount}`;
        window.cloudPlugin = {
            activeAssetId: assetId,
            applyRelayedConnectionState: () => {}
        };
        window.fontManager = { currentFont: cloudFont() };
        window.history.replaceState(null, '', `/?file=cloud://${assetId}`);
        room = main.engine.encodeDocumentSet();
    });

    const roomHasAll = (fields) =>
        main.sync.broadcastCloudConnectionStatus({
            assetId,
            status: 'connected',
            pendingSyncCount: 0,
            roomHasAllEdits: true,
            ...fields
        });

    test('main closes and they can’t be stored: the linked window stays open and says why', async () => {
        const linked = openWindow('linked');
        const closed = jest.fn();
        linked.sync.onMainWindowClosing(closed);
        main.ignores = true;
        setWidth(linked.engine, 'a', 410);
        await settle();
        jest.spyOn(CloudDurableWal.prototype, 'append').mockRejectedValue(
            new Error('The disk is full.')
        );
        main.sync._send({ type: 'main-window-closing' });
        await settle(50);
        expect(closed).not.toHaveBeenCalled();
        expect(document.body.textContent).toContain('The disk is full.');
    });

    test('a message that didn’t go out is not taken for confirmed', async () => {
        const linked = openWindow('linked');
        await settle();
        jest.spyOn(linked.sync._channel, 'postMessage').mockImplementationOnce(
            () => {
                throw new Error('DataCloneError');
            }
        );
        setWidth(linked.engine, 'a', 410);
        await settle();
        setWidth(linked.engine, 'b', 420);
        await until(() => widths(main.engine).b === 420);
        expect(widths(main.engine).a).toBe(300);
        roomHasAll();
        await settle();
        await crashMain(linked);
        await takeOver(linked);

        const after = await roomAfterTakeover(room);
        expect(widths(after.room)).toEqual({ a: 410, b: 420, c: 300 });
        after.room.destroy();
    });

    test.each([
        ['the one that has them all', false],
        ['the one that has only the last', true]
    ])('two windows store them; first %s', async (_name, isLateFirst) => {
        const linked = openWindow('linked');
        main.ignores = true;
        for (const width of [410, 420, 430]) {
            setWidth(linked.engine, 'a', width);
            await settle();
        }
        const late = openWindow('late');
        setWidth(linked.engine, 'a', 440);
        await settle();
        expect(late.sync._unconfirmedEdits).toHaveLength(1);
        const order = isLateFirst ? [late, linked] : [linked, late];
        for (const { sync } of order) await sync._storeUnconfirmedEdits();

        const after = await roomAfterTakeover(room);
        expect(widths(after.room).a).toBe(440);
        after.room.destroy();
    });

    /** Main’s log: it stores a burst of edits as one row with an id of its own. */
    async function openMainLog() {
        const wal = new CloudDurableWal();
        await wal.load(assetId);
        const append = (edits) => {
            const [first] = edits;
            const last = edits[edits.length - 1];
            const message = {
                ...first.envelope,
                localSequence: last.envelope.localSequence
            };
            return wal.append({
                assetId,
                documentId: first.documentId,
                clientTransactionId: collaborationMessageKey(message),
                updateBytes: mergeUpdates(edits.map(({ update }) => update)),
                collaborationMessage: message,
                state: 'applied',
                createdAt: Date.now(),
                attempts: 0
            });
        };
        return { append, close: () => wal.close() };
    }

    test.each([
        ['one window', []],
        ['two windows, first the one that has them all', ['late']],
        ['two windows, first the one that has only the last', ['late', 'first']]
    ])(
        'main has some of them, merged: %s',
        async (_name, [hasLate, isLateFirst]) => {
            const linked = openWindow('linked');
            main.ignores = true;
            const edit = async (width) => {
                setWidth(linked.engine, 'a', width);
                await settle();
            };
            for (const width of [410, 420, 430]) await edit(width);
            const late = hasLate ? openWindow('late') : null;
            late?.engine.applyDocumentSetState(
                linked.engine.encodeDocumentSet()
            );
            for (const width of [440, 450]) await edit(width);
            if (late) {
                // Builds on edits that only the other window has.
                setWidth(late.engine, 'a', 460);
                await settle();
            } else await edit(460);
            const edits = linked.sync._unconfirmedEdits;
            expect(edits).toHaveLength(6);

            const log = await openMainLog();
            await log.append(edits.slice(0, 1));
            const windows = isLateFirst ? [late, linked] : [linked, late];
            await Promise.all([
                log.append(edits.slice(1, 4)),
                windows[0]?.sync._storeUnconfirmedEdits()
            ]);
            await Promise.all([
                windows[1]?.sync._storeUnconfirmedEdits(),
                log.append(edits.slice(4, 6))
            ]);
            log.close();

            const after = await roomAfterTakeover(room);
            expect(widths(after.room).a).toBe(460);
            after.room.destroy();
        }
    );

    test('main lacks what the last of them builds on, and has the last', async () => {
        const linked = openWindow('linked');
        main.ignores = true;
        for (const width of [410, 420, 430]) {
            setWidth(linked.engine, 'a', width);
            await settle();
        }
        const log = await openMainLog();
        await log.append(linked.sync._unconfirmedEdits.slice(1));
        log.close();
        await linked.sync._storeUnconfirmedEdits();
        const after = await roomAfterTakeover(room);
        expect(widths(after.room).a).toBe(430);
        after.room.destroy();
    });

    test('they are stored for the account main sends them for', async () => {
        const linked = openWindow('linked');
        roomHasAll({ userId: 'user-1' });
        main.ignores = true;
        await settle();
        setWidth(linked.engine, 'a', 410);
        await crashMain(linked);
        await takeOver(linked);

        const after = await roomAfterTakeover(room);
        expect(after.rows.map(({ userId }) => userId)).toEqual(['user-1']);
        after.room.destroy();
    });

    test('a long time without an answer doesn’t pile them up', async () => {
        const linked = openWindow('linked');
        const other = openWindow('other');
        main.ignores = true;
        for (let i = 1; i <= 330; i++) {
            setWidth(linked.engine, 'a', 300 + i);
            setWidth(linked.engine, 'b', 400 + i);
            if (i % 10 === 0) await settle(0);
        }
        await until(() => widths(other.engine).a === 630);
        setWidth(other.engine, 'a', 700);
        await until(() => widths(linked.engine).a === 700);
        expect(linked.sync._unconfirmedEdits.length).toBeLessThan(200);

        // Merged edits count as confirmed only once the room has the last.
        const [merged] = linked.sync._unconfirmedEdits;
        linked.sync._handleMessage({
            type: 'cloud-connection-status',
            sessionId: 'takeover',
            windowId: 'main',
            state: { assetId, status: 'connected' },
            confirmed: { linked: merged.serials.linked - 1 }
        });
        expect(linked.sync._unconfirmedEdits[0]).toBe(merged);

        await crashMain(linked, other);
        await takeOver(linked);
        const after = await roomAfterTakeover(room);
        expect(widths(after.room)).toEqual({ a: 700, b: 730, c: 300 });
        after.room.destroy();
    }, 30000);
});

test('edits too large for one message to the room are merged into several', () => {
    const { mergeUnconfirmedEdits } = require('../js/main-takeover');
    const { fitEnvelopeForWal } = require('../js/cloud-envelope-budget');
    const {
        Doc,
        encodeStateVector,
        encodeStateAsUpdate,
        applyUpdate
    } = require('../js/rust-yrs');
    let envelope;
    main.engine.onLocalUpdate((_update, message) => (envelope ??= message));
    setWidth(main.engine, 'a', 410);
    expect(envelope.changes.length).toBeGreaterThan(0);
    const author = new Doc();
    const edits = Array.from({ length: 3000 }, (_, index) => {
        const before = encodeStateVector(author);
        author.getMap('font').set(`key${index}`, index);
        const name = `glyph-with-a-long-name-${index}`;
        return {
            serials: { linked: index + 1 },
            documentId: 'core',
            update: encodeStateAsUpdate(author, before),
            envelope: {
                ...envelope,
                transactionId: `tx${index}`,
                // A deleted glyph is named whatever else is left out.
                changes: [{ path: `glyphs.${name}:`, op: 'delete' }],
                localSequence: index + 1,
                metadata: {
                    ...envelope.metadata,
                    changedGlyphNames: [name],
                    historyItemId: `tx${index}`
                }
            }
        };
    });
    const merged = mergeUnconfirmedEdits(edits);
    const room = new Doc();
    const keys = new Set();
    for (const edit of merged) {
        expect(fitEnvelopeForWal(edit.envelope, 'core').tooLarge).toBeNull();
        keys.add(collaborationMessageKey(edit.envelope));
        applyUpdate(room, edit.update);
    }
    expect(keys.size).toBe(merged.length);
    expect(merged.length).toBeGreaterThan(1);
    expect(merged.length).toBeLessThan(200);
    expect(merged[merged.length - 1].serials).toEqual({ linked: 3000 });
    expect(room.getMap('font').toJSON()).toEqual(
        author.getMap('font').toJSON()
    );
});

test('undo in a linked window takes back its own edit, not main’s of the same number', async () => {
    window.cloudPlugin = undefined;
    window.fontManager = { currentFont: memoryFont() };
    setWidth(main.engine, 'a', 410);
    const linked = openWindow('linked');
    const sent = jest.spyOn(main.sync, '_send');
    await main.asMain(() => main.sync.sendFullStateSnapshot());
    const [begin] = sent.mock.calls.find(
        ([{ type }]) => type === 'full-state-begin'
    );
    linked.engine.importChangeLog(begin.changeLog);
    setWidth(linked.engine, 'b', 420);
    await until(() => widths(main.engine).b === 420);
    linked.engine.undo();
    expect(widths(linked.engine)).toEqual({ a: 410, b: 300, c: 300 });
    await until(() => widths(main.engine).b === 300);
    // The next one is main’s edit, in both windows.
    linked.engine.undo();
    expect(widths(linked.engine).a).toBe(300);
    await until(() => widths(main.engine).a === 300);
    main.asMain(() => main.engine.redo());
    expect(widths(main.engine).a).toBe(410);
});
