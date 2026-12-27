/**
 * @jest-environment jsdom
 */
/**
 * CT-49: the write-ahead log is shared by everyone who signs in on this
 * browser. Unsent edits go out only under the account that made them, and
 * stay on the device for it.
 */
const { IDBFactory } = require('fake-indexeddb');
const Y = require('yjs');
const { CloudDurableWal } = require('../js/cloud-durable-wal.ts');
const { CloudLiveSession } = require('../js/cloud-live-session.ts');

const ASSET = 'asset-ct49';

function cloneForIdb(value) {
    if (value === null || typeof value !== 'object') return value;
    if (ArrayBuffer.isView(value)) return new Uint8Array(value);
    if (Array.isArray(value)) return value.map(cloneForIdb);
    return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, cloneForIdb(item)])
    );
}

function tokenFor(userId, role = 'editor') {
    const payload = Buffer.from(
        JSON.stringify({ userId, role, exp: Date.now() + 900_000 })
    ).toString('base64url');
    return `header.${payload}.signature`;
}

function updateBytes(value) {
    const doc = new Y.Doc();
    doc.getMap('glyph').set('width', value);
    return Y.encodeStateAsUpdate(doc);
}

function row(id, value) {
    return {
        assetId: ASSET,
        documentId: 'glyph:g1',
        clientTransactionId: id,
        attempts: 0,
        updateBytes: updateBytes(value),
        createdAt: 1
    };
}

describe('CT-49: unsent edits stay with the account that made them', () => {
    const originals = {};
    let closers;

    beforeEach(() => {
        originals.indexedDB = global.indexedDB;
        originals.structuredClone = global.structuredClone;
        global.indexedDB = new IDBFactory();
        global.structuredClone ??= cloneForIdb;
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        closers = [];
    });

    afterEach(() => {
        for (const close of closers) close();
        jest.restoreAllMocks();
        global.indexedDB = originals.indexedDB;
        global.structuredClone = originals.structuredClone;
    });

    function openSession(userId, options = {}) {
        const session = new CloudLiveSession({
            assetId: ASSET,
            websiteBaseUrl: 'https://example.test',
            token: userId === null ? 'opaque-token' : tokenFor(userId),
            roomUrl: 'wss://rooms.example/room/asset-ct49',
            bridge: { onLocalUpdate: () => () => {} },
            ...options
        });
        closers.push(() => session.disconnect());
        return session;
    }

    async function unsentIds(session) {
        await session._ensureWalLoaded();
        return session._wal
            .replayableRecords()
            .map((record) => record.clientTransactionId);
    }

    test('another account neither sends nor counts the edits, and the first account still has them', async () => {
        const first = openSession(1);
        await first._ensureWalLoaded();
        await first._wal.append(row('edit-by-1', 500));
        first.disconnect();

        const second = openSession(2);
        expect(await unsentIds(second)).toEqual([]);
        expect(second.pendingSyncCount).toBe(0);
        await second._wal.append(row('edit-by-2', 600));
        expect(await unsentIds(second)).toEqual(['edit-by-2']);
        second.disconnect();

        const firstAgain = openSession(1);
        expect(await unsentIds(firstAgain)).toEqual(['edit-by-1']);
    });

    test('rows of earlier releases carry no account and are still sent', async () => {
        const old = new CloudDurableWal();
        closers.push(() => old.close());
        await old.load(ASSET);
        await old.append(row('edit-of-an-old-release', 500));

        expect(await unsentIds(openSession(2))).toEqual([
            'edit-of-an-old-release'
        ]);
    });

    test('a token without an account sends what is there', async () => {
        const first = openSession(1);
        await first._ensureWalLoaded();
        await first._wal.append(row('edit-by-1', 500));
        first.disconnect();

        expect(await unsentIds(openSession(null))).toEqual(['edit-by-1']);
    });

    test('signing in as somebody else in the same window does not send the first account’s edits', async () => {
        const statuses = [];
        let signedInAs = 2;
        const session = openSession(1, {
            refreshCredentials: async () => ({
                token: tokenFor(signedInAs),
                roomUrl: 'wss://rooms.example/room/asset-ct49'
            }),
            onConnectionStatus: (status, detail) =>
                statuses.push([status, detail])
        });
        await session._ensureWalLoaded();
        await session._wal.append(row('edit-by-1', 500));
        session.markSignedOut();

        await session.resumeAfterSignIn();
        expect(session.sessionLifecycleState.kind).toBe('signed-out');
        expect(session._token).toBe(session._options.token);
        expect(statuses.at(-1)).toEqual([
            'error',
            expect.stringContaining('another account')
        ]);
        expect(session._wal.pendingCount).toBe(1);

        signedInAs = 1;
        await session.resumeAfterSignIn();
        expect(session.sessionLifecycleState.kind).toBe('active');
    });

    test('with nothing unsent, the next account goes on in the same window', async () => {
        const session = openSession(1, {
            refreshCredentials: async () => ({
                token: tokenFor(2),
                roomUrl: 'wss://rooms.example/room/asset-ct49'
            })
        });
        await session._ensureWalLoaded();
        session.markSignedOut();

        await session.resumeAfterSignIn();
        expect(session.sessionLifecycleState.kind).toBe('active');
        await session._wal.append(row('edit-by-2', 600));
        session.disconnect();
        expect(await unsentIds(openSession(1))).toEqual([]);
        expect(await unsentIds(openSession(2))).toEqual(['edit-by-2']);
    });
});
