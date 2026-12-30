/**
 * An unsent structural edit that a collaborator’s simultaneous one replaced
 * is still reported after a reload, when only the write-ahead log and the
 * room know of the two (CT-95).
 */
const fs = require('fs');
const path = require('path');
const { IDBFactory } = require('fake-indexeddb');
const {
    EDITS,
    GLYPH,
    SUCCESSIVE_PAIRS,
    clone,
    closeWindows,
    deliver,
    edit,
    glyphState,
    openPair,
    openWindow,
    stored,
    use
} = require('./helpers/structural-edits');
const { canonicalDrawing } = require('../js/collab-trace');
const {
    combineEdits,
    writeCombinedEdits
} = require('../js/structural-edit-combine');
const { CloudAdapter } = require('../js/cloud-adapter');
const { CloudDurableWal } = require('../js/cloud-durable-wal');
const { CloudLiveSession } = require('../js/cloud-live-session');

// jsdom has none. The copies must be of this realm, as in a browser.
global.structuredClone ??= (value) =>
    value instanceof Uint8Array
        ? value.slice()
        : Array.isArray(value)
          ? value.map(global.structuredClone)
          : value && typeof value === 'object'
            ? Object.fromEntries(
                  Object.entries(value).map(([key, entry]) => [
                      key,
                      global.structuredClone(entry)
                  ])
              )
            : value;

const ASSET = 'asset-1';
const outline = (shapes) => canonicalDrawing({ shapes }).shapes;

let reports;
let sessions;
const onLost = ({ detail }) => reports.push(detail);
const originalIndexedDb = global.indexedDB;

beforeEach(() => {
    reports = [];
    sessions = [];
    global.indexedDB = new IDBFactory();
    window.addEventListener('structural-edit-lost', onLost);
});
afterEach(() => {
    window.removeEventListener('structural-edit-lost', onLost);
    for (const session of sessions) session.disconnect();
    closeWindows();
    global.indexedDB = originalIndexedDb;
});

function sessionFor(win) {
    const session = new CloudLiveSession({
        assetId: ASSET,
        websiteBaseUrl: 'https://editor.example',
        token: 'token',
        roomUrl: 'wss://rooms.example/room/asset-1',
        bridge: win.engine,
        bootstrapMode: 'skip'
    });
    session._pumpHttpPublishQueue = jest.fn();
    sessions.push(session);
    return session;
}

/** The window’s edits go to the log unsent, and the window closes. */
async function closeWithUnsentEdits(win) {
    const session = sessionFor(win);
    for (const { update, message, documentId } of win.out.splice(0))
        await session.persistOutgoingUpdate(update, message, documentId);
    session.disconnect();
}

async function storedRows() {
    const wal = new CloudDurableWal();
    await wal.load(ASSET);
    const rows = wal.recordsFor(GLYPH);
    wal.close();
    return rows;
}

/** Glyphs without a socket: the session puts their rows back. */
async function reopenOverHttp(room) {
    const win = openWindow('reopened', room, 777);
    await sessionFor(win)._replayPendingHttpWal({ includeLiveAdapters: true });
    return win;
}

/** Glyphs with a socket: the adapter does, here before the room’s state. */
async function reopenOverSocket(base, state) {
    const win = openWindow('reopened', base, 777);
    const wal = new CloudDurableWal();
    await wal.load(ASSET);
    const adapter = new CloudAdapter({
        assetId: ASSET,
        documentId: GLYPH,
        wal
    });
    adapter._bridge = win.engine;
    await adapter._restorePersistentOutboxIntoBridge();
    adapter._applyServerStateToBridge(state);
    adapter.disconnect();
    wal.close();
    return win;
}

const ways = [
    ['over HTTP', (base, b) => reopenOverHttp(b.engine.encodeDocumentSet())],
    ['over a socket', (base, b) => reopenOverSocket(base, glyphState(b))]
];

describe.each(ways)('offline edit, reload, reconnect %s', (way, reopen) => {
    const isOverSocket = way === 'over a socket';
    test('a lost edit is reported with its outline', async () => {
        const [a, b] = openPair(false);
        const base = a.engine.encodeDocumentSet();
        edit(a, EDITS.addContour.apply);
        edit(a, EDITS.deleteNode.apply);
        const mine = stored(a).shapes;
        await closeWithUnsentEdits(a);
        edit(b, EDITS.insertNode.apply);
        await reopen(base, b);

        expect(reports).toHaveLength(1);
        expect(reports[0]).toMatchObject({
            windowId: 'A',
            drawingId: 'M1',
            cause: 'collaborator'
        });
        expect(outline(reports[0].shapes)).toEqual(outline(mine));
    });

    test('and can be combined when it is known in every station', async () => {
        const open = async (stations, name = 'addContour') => {
            reports = [];
            const [a, b] = openPair(false);
            const base = a.engine.encodeDocumentSet();
            for (const id of stations) edit(a, EDITS[name].apply, id);
            await closeWithUnsentEdits(a);
            for (const id of ['M1', 'M2']) edit(b, EDITS.insertNode.apply, id);
            return reopen(base, b);
        };
        const win = await open(['M1', 'M2']);
        use(win);
        writeCombinedEdits(
            win.model.findGlyph('A'),
            combineEdits(reports).drawings
        );
        for (const id of ['M1', 'M2'])
            for (const name of ['addContour', 'insertNode'])
                expect(EDITS[name].present(stored(win, id))).toBe(true);

        // Where the points of a contour were when its author changed it, the
        // log doesn’t say.
        global.indexedDB = new IDBFactory();
        use(await open(['M1', 'M2'], 'splitCurve'));
        expect(reports).toHaveLength(2);
        const { drawings } = combineEdits(reports);
        expect(!!drawings).toBe(isOverSocket);

        global.indexedDB = new IDBFactory();
        // Whether the other edit reached Bold at the same time is unknown.
        use(await open(['M1']));
        expect(reports).toHaveLength(1);
        expect(combineEdits(reports).drawings).toBeNull();
    });

    test('an edit that wins is not', async () => {
        const [a, b] = openPair(true);
        const base = a.engine.encodeDocumentSet();
        edit(a, EDITS.addContour.apply);
        await closeWithUnsentEdits(a);
        edit(b, EDITS.insertNode.apply);
        const win = await reopen(base, b);
        expect(EDITS.addContour.present(stored(win))).toBe(true);
        expect(reports).toEqual([]);
    });

    test('nor is one the room already has and others built on', async () => {
        const [a, b] = openPair(false);
        const base = a.engine.encodeDocumentSet();
        edit(a, EDITS.insertNode.apply);
        const sent = a.out.slice();
        await closeWithUnsentEdits(a);
        a.out.push(...sent);
        deliver(a, b);
        edit(b, EDITS.deleteContour.apply);
        await reopen(base, b);
        expect(reports).toEqual([]);
    });

    test.each([
        ['which it acknowledged', true],
        ['whose acknowledgement was lost', false]
    ])('one after an edit the room has, %s', async (_title, acknowledged) => {
        const [a, b] = openPair(false);
        const base = a.engine.encodeDocumentSet();
        edit(a, EDITS.smooth.apply);
        const first = a.out.slice();
        if (acknowledged) a.out.length = 0;
        edit(a, EDITS.addContour.apply);
        const mine = stored(a).shapes;
        await closeWithUnsentEdits(a);
        a.out.push(...first);
        deliver(a, b);
        edit(b, EDITS.insertNode.apply);
        const win = await reopen(base, b);
        expect(EDITS.addContour.present(stored(win))).toBe(false);
        expect(reports).toHaveLength(1);
        expect(outline(reports[0].shapes)).toEqual(outline(mine));
    });

    test('every pair of edits comes back, the first acknowledged', async () => {
        for (const [first, second] of SUCCESSIVE_PAIRS) {
            global.indexedDB = new IDBFactory();
            const [a, b] = openPair(true);
            const base = a.engine.encodeDocumentSet();
            edit(a, EDITS[first].apply);
            deliver(a, b);
            edit(a, EDITS[second].apply);
            const mine = stored(a);
            await closeWithUnsentEdits(a);
            const win = await reopen(base, b);
            expect(stored(win)).toEqual(mine);
            closeWindows();
        }
        expect(reports).toEqual([]);
    }, 60000);

    test.each([
        ['unsent', false],
        ['sent, their acknowledgements lost', true]
    ])('nor is an edit undone before the reload, %s', async (_title, sent) => {
        const [a, b] = openPair(false);
        const base = a.engine.encodeDocumentSet();
        edit(a, EDITS.insertNode.apply);
        expect(a.engine.undo('A', 'M1')).not.toBeNull();
        const packets = sent ? a.out.slice() : [];
        await closeWithUnsentEdits(a);
        edit(b, EDITS.addContour.apply);
        const rows = await storedRows();
        // Without the structure the first was written over, this could not
        // be told from a lost edit.
        expect(rows.map((row) => row.structuralBases?.length)).toEqual([1, 1]);
        a.out.push(...packets);
        deliver(a, b);
        expect(reports).toEqual([]);
        await reopen(base, b);
        expect(reports).toEqual([]);
    });
});

test('an edit in a drawing its author then deleted is not lost', async () => {
    const [a, b] = openPair(true);
    edit(a, EDITS.insertNode.apply, 'M2');
    edit(a, () => a.model.findGlyph('A').removeDrawing(1));
    const packets = a.out.slice();
    await closeWithUnsentEdits(a);
    a.out.push(...packets);
    deliver(a, b);
    await reopenOverHttp(b.engine.encodeDocumentSet());
    expect(reports).toEqual([]);
});

test('the log keeps bases for structural edits only', async () => {
    const [a] = openPair(true);
    edit(a, EDITS.movePoint.apply);
    edit(a, EDITS.moveComponent.apply);
    edit(a, EDITS.insertNode.apply);
    await closeWithUnsentEdits(a);
    expect(
        (await storedRows()).map((row) => row.structuralBases?.length ?? 0)
    ).toEqual([0, 0, 1]);
});

test('a log row that v0.5.0 wrote is read, restored and reported', async () => {
    const file = JSON.parse(
        fs.readFileSync(
            path.join(
                __dirname,
                'fixtures/legacy-rooms/v0.5.0.unsent-structural-edit.json'
            ),
            'utf8'
        )
    );
    const bytes = (base64) => new Uint8Array(Buffer.from(base64, 'base64'));
    await new Promise((resolve, reject) => {
        const request = indexedDB.open(
            'counterpunch-cloud-outbox',
            file.databaseVersion
        );
        request.onerror = reject;
        request.onupgradeneeded = () =>
            request.result.createObjectStore('pending-transactions', {
                keyPath: 'key'
            });
        request.onsuccess = () => {
            const transaction = request.result.transaction(
                'pending-transactions',
                'readwrite'
            );
            for (const row of file.rows)
                transaction.objectStore('pending-transactions').put({
                    ...clone(row),
                    updateBytes: bytes(row.updateBytes)
                });
            transaction.oncomplete = () => {
                request.result.close();
                resolve();
            };
        };
    });
    const win = await reopenOverHttp(
        file.room.map((shard) => ({ ...shard, bytes: bytes(shard.bytes) }))
    );
    expect(EDITS.insertNode.present(stored(win))).toBe(true);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ windowId: file.author });
    expect(outline(reports[0].shapes)).toEqual(outline(file.outline));
    use(win);
});
