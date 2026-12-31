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
    return opened;
}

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
    const rows = await wal.load(assetId);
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
            currentFont: { path: assetId, isCloudBacked: () => true }
        };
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
        await crashMain(linked);
        jest.spyOn(CloudDurableWal.prototype, 'append').mockRejectedValueOnce(
            new Error('The disk is full.')
        );
        linked.sync.claimMainWindow();
        await until(() =>
            document.body.textContent.includes('The disk is full.')
        );
        expect(linked.reload).not.toHaveBeenCalled();
        expect(linked.sync.linkedReadOnly).toBe(true);

        // Trying again works, and keeps the edit.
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
            currentFont: { path: assetId, isCloudBacked: () => true }
        };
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
            currentFont: { path: '/A.babelfont', isCloudBacked: () => false }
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
        const handover = await loadFontHandover();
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
        window.fontManager = undefined;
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
