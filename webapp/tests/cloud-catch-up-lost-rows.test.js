/**
 * A collaborator’s edit of a glyph without a socket always arrives, also when
 * it reaches the room in the middle of something this window does: sending an
 * edit in parts, or loading the glyph. Real engines, a real live session and
 * a room log kept as the room worker keeps it.
 */
jest.mock('../js/generated/collab-protocol-limits', () => ({
    ...jest.requireActual('../js/generated/collab-protocol-limits'),
    // Small edits go out in parts here, as edits over 1 MiB do in the app.
    MAX_YJS_PACKET_BYTES: 8192
}));
// The test setup has loaded modules with the real limit.
jest.resetModules();

const { webcrypto } = require('crypto');
const { IDBFactory } = require('fake-indexeddb');
Object.defineProperty(global, 'crypto', {
    value: webcrypto,
    configurable: true
});
const {
    GLYPH,
    closeWindows,
    edit,
    openPair,
    openWindow,
    path,
    stored
} = require('./helpers/structural-edits');
const { CloudLiveSession } = require('../js/cloud-live-session');
const {
    loadedDocumentLogCursor,
    rememberLoadedDocumentLogCursor,
    resetGlyphLogCursors
} = require('../js/cloud-adapter-support');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const Y = require('../js/rust-yrs');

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

const frame = (type, logId, payload = new Uint8Array()) => {
    const out = new Uint8Array(16 + payload.byteLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, type);
    view.setUint32(8, logId);
    view.setUint32(12, payload.byteLength);
    out.set(payload, 16);
    return out;
};

const rowFrame = (logId, update) => {
    const payload = new Uint8Array(12 + update.byteLength);
    new DataView(payload.buffer).setUint32(4, 1);
    payload.set(update, 12);
    return frame(2, logId, payload);
};

const answer = (status, headers, body) => ({
    ok: status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
    text: async () => JSON.stringify(body),
    clone() {
        return this;
    },
    arrayBuffer: async () => new Uint8Array(body).buffer
});
const json = (status, body) =>
    answer(status, { 'content-type': 'application/json' }, body);
const binary = (bytes, headers) =>
    answer(
        200,
        { 'content-type': 'application/octet-stream', ...headers },
        bytes
    );

/** One glyph room: its log, its receipts and its HTTP answers. */
class GlyphRoom {
    constructor(state) {
        this.rows = [state];
        this.receipts = new Map();
        this.onPost = async () => null;
        this.onGet = async () => null;
    }
    append(update) {
        this.rows.push(update.slice());
        return this.rows.length;
    }
    state() {
        const doc = new Y.Doc();
        for (const row of this.rows) Y.applyUpdate(doc, row);
        const bytes = Y.encodeStateAsUpdate(doc);
        doc.destroy();
        return binary(bytes, {
            'X-Checkpoint-Log-Id': String(this.rows.length)
        });
    }
    async fetch(url, options) {
        if (options?.method === 'POST') {
            const body = JSON.parse(options.body);
            const refusal = await this.onPost(body);
            if (refusal) return refusal;
            const id = body.clientTransactionId;
            if (!this.receipts.has(id))
                this.receipts.set(
                    id,
                    this.append(
                        Uint8Array.from(Buffer.from(body.update, 'base64'))
                    )
                );
            // A resent transaction names the row it took the first time.
            return json(200, {
                ok: true,
                durable: true,
                clientTransactionId: id,
                seq: body.seq,
                lastLogId: this.receipts.get(id)
            });
        }
        const refusal = await this.onGet(url);
        if (refusal) return refusal;
        const { pathname, searchParams } = new URL(url);
        if (!pathname.endsWith('/live')) return this.state();
        const after = Number(searchParams.get('afterLogId') || 0);
        const through = this.rows.length;
        return binary(
            Buffer.concat([
                frame(
                    1,
                    0,
                    Uint8Array.from(
                        Buffer.from(
                            JSON.stringify({
                                hasMore: false,
                                throughLogId: through,
                                lastLogId: through
                            })
                        )
                    )
                ),
                ...this.rows
                    .slice(after)
                    .map((update, index) =>
                        rowFrame(after + index + 1, update)
                    ),
                frame(3, through)
            ])
        );
    }
}

const originalFetch = global.fetch;
const originalIndexedDb = global.indexedDB;
let sessions;

beforeEach(() => {
    sessions = [];
    global.indexedDB = new IDBFactory();
    resetGlyphLogCursors();
});
afterEach(() => {
    for (const session of sessions) session.disconnect();
    closeWindows();
    global.fetch = originalFetch;
    global.indexedDB = originalIndexedDb;
});

function sessionFor(win) {
    const session = new CloudLiveSession({
        assetId: 'asset-1',
        websiteBaseUrl: 'https://editor.example',
        token: 'token',
        roomUrl: 'https://rooms.example/room/asset-1',
        bridge: win.engine,
        bootstrapMode: 'skip'
    });
    session._bindDependentPublishHook();
    sessions.push(session);
    return session;
}

const nodeX = (win, id) =>
    stored(win)
        .shapes.flatMap(({ nodes = [] }) => nodes)
        .find((node) => node.id === id).x;

const moveNode = (win, index, x) => {
    edit(win, (drawing) => {
        path(drawing, 'q').nodes[index].x = x;
    });
    return win.out.splice(0).map(({ update }) => update);
};

/** Enough new points for several parts. */
const largeEdit = (win) =>
    edit(win, (drawing) => {
        const contour = path(drawing, 'p');
        for (let index = 0; index < 85; index += 1)
            contour.insertNode(1, 10 + index, 7 * index, 'Line');
    });

describe('a collaborator’s row between the parts of this window’s edit', () => {
    test.each([
        ['mine wins', true],
        ['theirs wins', false]
    ])(
        'arrives (%s)',
        async (_title, mineWins) => {
            const [mine, theirs] = openPair(mineWins);
            const room = new GlyphRoom(mine.engine.encodeDocumentState(GLYPH));
            global.fetch = (url, options) => room.fetch(url, options);
            rememberLoadedDocumentLogCursor(mine.engine, GLYPH, 1, 'test');
            const session = sessionFor(mine);

            let posts = 0;
            room.onPost = async () => {
                posts += 1;
                if (posts !== 2) return null;
                // The room is busy after the first part. Meanwhile the glyph is
                // caught up, as after a reconnect, and then a collaborator moves
                // a point.
                await session.catchUpDocuments([GLYPH], {
                    matchCoreRevision: false
                });
                expect(loadedDocumentLogCursor(mine.engine, GLYPH)).toBe(2);
                for (const update of moveNode(theirs, 1, 477))
                    room.append(update);
                return json(503, { code: 'spool_busy', retryable: true });
            };
            largeEdit(mine);
            await session.flushPendingHttpPublishes();
            expect(posts).toBeGreaterThan(2);
            await new Promise((resolve) => setTimeout(resolve, 300));
            expect(nodeX(mine, 'q1')).toBe(477);
        },
        30000
    );
});

describe('a collaborator’s change of several glyphs while the glyph loads', () => {
    const GLYPH_ID = GLYPH.slice('glyph:'.length);
    const settled = () => new Promise((resolve) => setTimeout(resolve, 50));

    test.each([
        ['mine wins', true],
        ['theirs wins', false]
    ])('is fetched (%s)', async (_title, mineWins) => {
        const [theirs] = openPair(!mineWins);
        const documents = theirs.engine.encodeDocumentSet();
        const room = new GlyphRoom(theirs.engine.encodeDocumentState(GLYPH));
        global.fetch = (url, options) => room.fetch(url, options);
        const mine = openWindow(
            'mine',
            documents.filter(({ documentId }) => documentId !== GLYPH)
        );
        expect(mine.engine.hasResidentGlyphDocument(GLYPH)).toBe(false);
        const session = sessionFor(mine);
        const plugin = new CloudPlugin('https://editor.example');
        plugin._liveSession = session;
        plugin._startTrackingActiveAssetSize('asset-1', mine.engine);
        plugin._liveSession = session;
        mine.engine.applyGlyphRevisionFeed([], { initial: true });

        // The room answers with the glyph as it is; then a collaborator’s
        // change of this glyph and another one is stored. The feed names this
        // glyph first, so its revision is held for the other’s.
        let feed = null;
        room.onGet = async () => {
            if (feed) return null;
            const before = room.state();
            for (const update of moveNode(theirs, 1, 477)) room.append(update);
            feed = [
                { glyphId: GLYPH_ID, revision: 'B:5/5-6' },
                { glyphId: 'id-other', revision: 'B:6/5-6' }
            ];
            mine.engine.applyGlyphRevisionFeed([feed[0]]);
            return before;
        };
        plugin._enqueueGlyphCatchUp([GLYPH_ID], { includeUnloaded: true });
        await settled();
        expect(mine.engine.hasResidentGlyphDocument(GLYPH)).toBe(true);
        expect(nodeX(mine, 'q1')).toBe(450);

        mine.engine.applyGlyphRevisionFeed([feed[1]]);
        await settled();
        plugin._stopTrackingActiveAssetSize();
        expect(nodeX(mine, 'q1')).toBe(477);
    });
});

describe('a collaborator’s row just before this window’s own', () => {
    test('is fetched once the room answers again', async () => {
        const [mine, theirs] = openPair(true);
        const room = new GlyphRoom(mine.engine.encodeDocumentState(GLYPH));
        global.fetch = (url, options) => room.fetch(url, options);
        rememberLoadedDocumentLogCursor(mine.engine, GLYPH, 1, 'test');
        const session = sessionFor(mine);
        // One catch-up gives up after eight answers like this one.
        let gets = 0;
        room.onGet = async () =>
            (gets += 1) <= 8 ? json(503, { error: 'busy' }) : null;

        for (const update of moveNode(theirs, 1, 477)) room.append(update);
        moveNode(mine, 2, 520);
        await session.flushPendingHttpPublishes();
        const until = Date.now() + 15000;
        while (nodeX(mine, 'q1') !== 477 && Date.now() < until)
            await new Promise((resolve) => setTimeout(resolve, 100));

        expect(gets).toBeGreaterThanOrEqual(8);
        expect(nodeX(mine, 'q1')).toBe(477);
    }, 30000);
});

describe('an unsent edit on top of one the glyph was loaded without', () => {
    test('waits for the room’s rows and is then shown', async () => {
        // Two tabs of one user. The second loads the glyph; then the first
        // makes an edit the room takes, and one more that is still unsent
        // when the second reads the shared write-ahead log. The feed has not
        // named the taken edit yet.
        const [first] = openPair(true);
        const room = new GlyphRoom(first.engine.encodeDocumentState(GLYPH));
        global.fetch = async (url, options) =>
            url.includes('glyph') ? room.fetch(url, options) : json(404, {});
        const taken = () => {
            const [row] = first.out.splice(0);
            room.append(row.update);
            return row.message.glyphRevision;
        };
        edit(first, (drawing) => {
            path(drawing, 'q').nodes[1].x = 470;
        });
        const revision = taken();
        const second = openWindow('second', first.engine.encodeDocumentSet());
        rememberLoadedDocumentLogCursor(second.engine, GLYPH, 2, 'test');
        second.engine.applyGlyphRevisionFeed(
            [{ glyphId: GLYPH.slice('glyph:'.length), revision }],
            { initial: true }
        );
        edit(first, (drawing) => {
            path(drawing, 'q').nodes[2].x = 520;
        });
        taken();
        edit(first, (drawing) => {
            path(drawing, 'q').nodes[1].x = 477;
        });
        const [unsent] = first.out.splice(0);
        const wal = sessionFor(first);
        await wal.persistOutgoingUpdate(
            unsent.update,
            unsent.message,
            unsent.documentId
        );
        wal.disconnect();

        const session = sessionFor(second);
        // No sockets here: the barrier goes on to what comes over HTTP.
        jest.spyOn(session, '_waitForLiveTransportSynced').mockResolvedValue();
        await session._completeSessionReadyBarrier();

        expect(second.engine.isDocumentIdBroken(GLYPH)).toBe(false);
        expect(nodeX(second, 'q1')).toBe(477);
        expect(nodeX(second, 'q2')).toBe(520);
        expect(room.rows).toHaveLength(4);
    }, 60000);
});
