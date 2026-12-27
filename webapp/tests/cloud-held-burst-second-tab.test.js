/**
 * CT-46: a second tab on the same cloud font reads the shared write-ahead
 * log while this tab holds an edit burst. It sends the ticks it found; the
 * acknowledgement it gets must retire those bytes only, never the ticks
 * made since.
 */
const { IDBFactory } = require('fake-indexeddb');
const Y = require('../js/rust-yrs.ts');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { CloudAdapter } = require('../js/cloud-adapter.ts');
const { CloudLiveSession } = require('../js/cloud-live-session.ts');
const {
    CloudDurableWal,
    CloudWalPersistError
} = require('../js/cloud-durable-wal.ts');
const { collaborationMessageKey } = require('../js/collaboration-message');

const ASSET = 'asset-ct46';
const DOC = 'glyph:g1';

class FakeBroadcastChannel {
    static channels = new Map();
    constructor(name) {
        this.name = name;
        this.onmessage = null;
        const peers = FakeBroadcastChannel.channels.get(name) ?? new Set();
        FakeBroadcastChannel.channels.set(name, peers.add(this));
    }
    postMessage(data) {
        for (const peer of FakeBroadcastChannel.channels.get(this.name)) {
            if (peer !== this) peer.onmessage?.({ data });
        }
    }
    close() {
        FakeBroadcastChannel.channels.get(this.name)?.delete(this);
    }
}

function cloneForIdb(value) {
    if (value === null || typeof value !== 'object') return value;
    if (ArrayBuffer.isView(value)) return new Uint8Array(value);
    if (Array.isArray(value)) return value.map(cloneForIdb);
    return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, cloneForIdb(item)])
    );
}

const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

describe('CT-46: a held burst and a second tab on the same font', () => {
    const originals = {};
    let doc;
    let engine;
    let session;
    let adapter;
    let sent;
    let sequence;
    let closers;

    beforeEach(() => {
        originals.indexedDB = global.indexedDB;
        originals.BroadcastChannel = global.BroadcastChannel;
        originals.structuredClone = global.structuredClone;
        originals.cloudPlugin = window.cloudPlugin;
        originals.fontManager = window.fontManager;
        global.indexedDB = new IDBFactory();
        global.BroadcastChannel = FakeBroadcastChannel;
        global.structuredClone ??= cloneForIdb;
        FakeBroadcastChannel.channels.clear();
        closers = [];
        sequence = 0;
        doc = new Y.Doc();
        sent = [];
        engine = new PatchSyncEngine('tab-a');
        session = new CloudLiveSession({
            assetId: ASSET,
            websiteBaseUrl: 'https://site.test',
            token: 'token',
            roomUrl: `wss://rooms.test/${ASSET}`,
            bridge: {
                onLocalUpdate() {},
                offLocalUpdate() {},
                markDocumentBroken: jest.fn(),
                getDocumentInstance: () => doc,
                getCollaborationLog: () => [],
                hasResidentGlyphDocument: () => true,
                applyRemoteUpdate() {}
            },
            bootstrapMode: 'skip'
        });
        window.fontManager = { currentFont: { isCloudBacked: () => true } };
        window.cloudPlugin = {
            persistOutgoingCloudUpdate: (...args) =>
                session.persistOutgoingUpdate(...args),
            stageHeldCloudUpdate: (...args) => session.stageHeldUpdate(...args),
            dropStagedCloudUpdate: (...args) =>
                session.dropStagedUpdate(...args),
            relayPeerWindowUpdateToCloud: (...args) =>
                session.relayForwardedUpdate(...args)
        };
    });

    afterEach(() => {
        for (const close of closers) close();
        session.disconnect();
        adapter?.disconnect();
        adapter = null;
        engine.destroy();
        window.cloudPlugin = originals.cloudPlugin;
        window.fontManager = originals.fontManager;
        global.indexedDB = originals.indexedDB;
        global.BroadcastChannel = originals.BroadcastChannel;
        global.structuredClone = originals.structuredClone;
    });

    function openSocket() {
        adapter = new CloudAdapter({
            assetId: ASSET,
            documentId: DOC,
            wal: session._wal
        });
        adapter._bridge = session._options.bridge;
        adapter._ws = {
            readyState: 1,
            send: (frame) => sent.push(frame),
            close() {}
        };
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._ensureDurabilitySubscription();
        session._transportStates.set(DOC, { kind: 'socket', adapter });
        engine.onLocalUpdate(
            (update, message) => adapter.sendForwardedUpdate(update, message),
            { cloud: true }
        );
    }

    /** One tick of a held burst: x goes to `value`. */
    async function tick(value, kind = 'local', windowId = 'tab-a') {
        const before = Y.encodeStateVector(doc);
        doc.getMap('glyph').set('x', value);
        sequence += 1;
        engine._cloudHold.submit(
            {
                kind,
                burstKey: 'nudge',
                documentId: DOC,
                update: Y.encodeStateAsUpdate(doc, before),
                envelope: {
                    schemaVersion: 1,
                    windowId,
                    transactionId: String(sequence),
                    timestamp: 1000 + sequence,
                    localSequence: sequence,
                    roomSequence: null,
                    baseRevision: null,
                    source: 'test',
                    label: 'Nudge',
                    summary: 'Nudge',
                    changes: [],
                    metadata: { historyAction: 'change', historyItemId: 'h' }
                },
                entries: []
            },
            sequence
        );
        await Promise.all(engine._heldStageChains.values());
        await settle(5);
    }

    async function openSecondTab() {
        const wal = new CloudDurableWal();
        closers.push(() => wal.close());
        await wal.load(ASSET);
        return wal;
    }

    /** The second tab sends what it loaded and gets it acknowledged. */
    async function sendFrom(wal, room, rows = wal.replayableRecords()) {
        for (const row of rows) {
            Y.applyUpdate(room, row.updateBytes);
            await wal.acknowledge(row);
        }
        await settle(10);
        return rows;
    }

    async function rowsOnDisk() {
        const wal = await openSecondTab();
        return wal.replayableRecords();
    }

    async function finishBurst() {
        await engine.flushPendingCloudSends();
        await settle();
    }

    const xOf = (room) => room.getMap('glyph').get('x');

    test('the ticks made after the second tab sent the first one still go out', async () => {
        openSocket();
        const room = new Y.Doc();
        await tick(1);
        expect(await sendFrom(await openSecondTab(), room)).toHaveLength(1);
        await tick(2);
        await tick(3);
        await finishBurst();

        expect(sent).toHaveLength(1);
        const [row] = session._wal.recordsFor(DOC);
        Y.applyUpdate(room, row.updateBytes);
        expect(xOf(room)).toBe(3);
        expect(session.pendingSyncCount).toBe(1);
    });

    test('a late acknowledgement of an earlier tick leaves the merged burst alone', async () => {
        openSocket();
        const room = new Y.Doc();
        await tick(1);
        const second = await openSecondTab();
        const rows = second.replayableRecords();
        await tick(2);
        await finishBurst();
        await sendFrom(second, room, rows);

        const pending = await rowsOnDisk();
        expect(pending).toHaveLength(1);
        Y.applyUpdate(room, pending[0].updateBytes);
        expect(xOf(room)).toBe(2);
    });

    test('a burst the second tab sent in full is not sent again, and nothing stays pending', async () => {
        openSocket();
        const room = new Y.Doc();
        await tick(1);
        await tick(2);
        await sendFrom(await openSecondTab(), room);
        expect(xOf(room)).toBe(2);
        await finishBurst();
        await settle();
        expect(session.pendingSyncCount).toBe(0);
        expect(adapter.unacknowledgedOutboundPackets()).toHaveLength(0);
        expect(await rowsOnDisk()).toHaveLength(0);
    });

    test('a tab that dies after the second tab’s send leaves the later ticks on the device', async () => {
        const room = new Y.Doc();
        await tick(1);
        await sendFrom(await openSecondTab(), room);
        await tick(2);
        // No flush: the tab is gone. The next open sends what is left.
        const rows = await rowsOnDisk();
        expect(rows).toHaveLength(1);
        await sendFrom(await openSecondTab(), room);
        expect(xOf(room)).toBe(2);
        expect(await rowsOnDisk()).toHaveLength(0);
    });

    test('the HTTP outbox sends the merged run after the second tab sent its first tick', async () => {
        const room = new Y.Doc();
        await tick(1, 'relay', 'linked');
        await sendFrom(await openSecondTab(), room);
        await tick(2, 'relay', 'linked');
        session._publishHttpHead = () => new Promise(() => {});
        await finishBurst();

        const outbox = session._outboxOfState(
            session._transportStates.get(DOC)
        );
        expect(outbox.packets).toHaveLength(1);
        Y.applyUpdate(room, outbox.packets[0].update);
        expect(xOf(room)).toBe(2);
        expect(await rowsOnDisk()).toHaveLength(1);
    });

    test('the second tab keeps the copy it holds when this tab’s burst grows or ends', async () => {
        // Its own next edit builds on that copy: dropped, the room would
        // refuse the edit as a gap until this tab sent the burst.
        await tick(1);
        const second = await openSecondTab();
        await tick(2);
        expect(second.pendingCount).toBe(1);
        const third = await openSecondTab();
        engine._cloudHold.submit(
            {
                ...engine._cloudHold.packets[0],
                burstKey: null,
                envelope: {
                    ...engine._cloudHold.packets[0].envelope,
                    localSequence: 99
                }
            },
            99
        );
        await settle();
        expect(second.pendingCount).toBe(1);
        expect(third.pendingCount).toBe(1);
        expect(await rowsOnDisk()).toHaveLength(1);
    });

    test('every length of a held run has its own transaction id, across windows too', async () => {
        const ids = [];
        const stage = session.stageHeldUpdate.bind(session);
        session.stageHeldUpdate = (update, envelope, ...rest) => {
            ids.push(collaborationMessageKey(envelope));
            return stage(update, envelope, ...rest);
        };
        await tick(1, 'relay', 'linked-1');
        sequence -= 1;
        await tick(2, 'relay', 'linked-2');
        await tick(3, 'relay', 'linked-1');
        expect(new Set(ids).size).toBe(3);
        expect(await rowsOnDisk()).toHaveLength(1);
        await finishBurst();
        const [row] = await rowsOnDisk();
        expect(row.clientTransactionId).toBe(ids[2]);
    });

    test('a refused write keeps the earlier ticks on the device until the longer run is stored', async () => {
        await tick(1);
        const wal = session._wal;
        const put = wal._putRows.bind(wal);
        wal._putRows = async () => {
            throw Object.assign(new Error('full'), {
                name: 'QuotaExceededError'
            });
        };
        const [first] = wal.recordsFor(DOC);
        await expect(
            session.stageHeldUpdate(
                Y.encodeStateAsUpdate(doc),
                { ...first.collaborationMessage, localSequence: 7 },
                DOC,
                first.clientTransactionId
            )
        ).rejects.toBeInstanceOf(CloudWalPersistError);
        expect(wal.recordsFor(DOC)).toHaveLength(1);
        expect((await rowsOnDisk())[0].clientTransactionId).toBe(
            first.clientTransactionId
        );

        wal._putRows = put;
        expect(await wal.recover()).toBe(true);
        const rows = await rowsOnDisk();
        expect(rows).toHaveLength(1);
        expect(rows[0].clientTransactionId).not.toBe(first.clientTransactionId);
        expect(rows[0].seq).toBe(first.seq);
    });
});
