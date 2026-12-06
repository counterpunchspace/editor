/**
 * Cycle 72 regression tests for Core Collab & WAL:
 * - CL-1 (P0): Overlapping wal.append() + wal.load() must not drop the
 *   in-flight append's in-memory record (or skip unavailable/recovery on IDB
 *   failure) when load() calls _clearRecords(), and must assign a monotonic
 *   seq > loaded maxSeq once _lifecycle.loaded is true (CT-265).
 * - CL-2 (P1): CloudAdapter must retire externally acknowledged WAL
 *   transactions (e.g. peer-tab BroadcastChannel drop or direct wal.acknowledge)
 *   so sendableOutboxPrefix() never wedges on inWal === false (CT-267).
 */
const { IDBFactory } = require('fake-indexeddb');
const Y = require('yjs');
const {
    CloudDurableWal,
    CloudWalPersistError
} = require('../js/cloud-durable-wal.ts');
const { CloudAdapter } = require('../js/cloud-adapter.ts');
const { collaborationMessageKey } = require('../js/collaboration-message.ts');

function makeRecord(documentId, clientTransactionId, bytes, overrides = {}) {
    return {
        assetId: 'asset-1',
        documentId,
        clientTransactionId,
        updateBytes: new Uint8Array(bytes),
        collaborationMessage: null,
        state: 'applied',
        createdAt: 1000,
        attempts: 0,
        ...overrides
    };
}

function envelope(id) {
    return {
        source: 'test',
        messageId: id,
        transactionId: id,
        changes: [],
        metadata: {}
    };
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

class FakeBroadcastChannel {
    static channels = new Map();

    constructor(name) {
        this.name = name;
        this.onmessage = null;
        this._closed = false;
        let peers = FakeBroadcastChannel.channels.get(name);
        if (!peers) {
            peers = new Set();
            FakeBroadcastChannel.channels.set(name, peers);
        }
        peers.add(this);
    }

    postMessage(data) {
        if (this._closed) {
            return;
        }
        const peers = FakeBroadcastChannel.channels.get(this.name);
        if (!peers) {
            return;
        }
        for (const peer of peers) {
            if (
                peer !== this &&
                !peer._closed &&
                typeof peer.onmessage === 'function'
            ) {
                peer.onmessage({ data });
            }
        }
    }

    close() {
        this._closed = true;
        FakeBroadcastChannel.channels.get(this.name)?.delete(this);
    }
}

function cloneForIdb(value) {
    if (value === null || typeof value !== 'object') {
        return value;
    }
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(
            value.buffer.slice(
                value.byteOffset,
                value.byteOffset + value.byteLength
            )
        );
    }
    if (Array.isArray(value)) {
        return value.map(cloneForIdb);
    }
    const out = {};
    for (const [key, item] of Object.entries(value)) {
        out[key] = cloneForIdb(item);
    }
    return out;
}

describe('Cycle 72 Core Collab & WAL fixes (CL-1, CL-2)', () => {
    const originalIndexedDb = global.indexedDB;
    const originalBroadcastChannel = global.BroadcastChannel;
    const originalStructuredClone = global.structuredClone;
    let openedWals = [];
    let openedAdapters = [];

    beforeEach(() => {
        global.indexedDB = new IDBFactory();
        FakeBroadcastChannel.channels.clear();
        global.BroadcastChannel = FakeBroadcastChannel;
        if (typeof global.structuredClone !== 'function') {
            global.structuredClone = cloneForIdb;
        }
        openedWals = [];
        openedAdapters = [];
    });

    afterEach(() => {
        for (const adapter of openedAdapters) {
            adapter.disconnect();
        }
        for (const wal of openedWals) {
            wal.close();
        }
        FakeBroadcastChannel.channels.clear();
        global.indexedDB = originalIndexedDb;
        global.BroadcastChannel = originalBroadcastChannel;
        global.structuredClone = originalStructuredClone;
    });

    function trackWal(wal) {
        openedWals.push(wal);
        return wal;
    }

    function trackAdapter(adapter) {
        openedAdapters.push(adapter);
        return adapter;
    }

    test('CL-1 (IDB error path): append() overlapping load() retains record in memory and enters unavailable recovery on failure', async () => {
        const wal = trackWal(new CloudDurableWal());

        // Hold load()'s DB open until append() has registered its writeVersion
        // and started its IDB write, then let load() finish before append() rejects.
        const origEnsureDb = wal._ensureDb.bind(wal);
        const loadEntered = deferred();
        const releaseLoad = deferred();
        let interceptedLoad = false;
        wal._ensureDb = async (opts) => {
            const db = await origEnsureDb(opts);
            if (!interceptedLoad) {
                interceptedLoad = true;
                loadEntered.resolve();
                await releaseLoad.promise;
            }
            return db;
        };

        const appendEntered = deferred();
        const rejectAppend = deferred();
        const origPut = wal._putRowsWithRetry.bind(wal);
        wal._putRowsWithRetry = async () => {
            appendEntered.resolve();
            await rejectAppend.promise;
            const err = new Error('quota exceeded');
            err.name = 'QuotaExceededError';
            throw err;
        };

        const loadPromise = wal.load('asset-1');
        await loadEntered.promise;

        const appendPromise = wal.append(
            makeRecord('glyph:g1', 'tx-overlap-fail', [1, 2, 3])
        );
        await appendEntered.promise;

        // load() completes first and calls _clearRecords().
        releaseLoad.resolve();
        await loadPromise;
        expect(wal.isLoaded).toBe(true);

        // Now the overlapping append() fails with QuotaExceededError.
        rejectAppend.resolve();
        await expect(appendPromise).rejects.toBeInstanceOf(
            CloudWalPersistError
        );

        // Record must NOT be silently dropped: it must be in _records,
        // _unpersisted, and WAL must be unavailable so recovery persists it.
        const held = wal.getRecord({
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            clientTransactionId: 'tx-overlap-fail'
        });
        expect(held).toBeDefined();
        expect(Array.from(held.updateBytes)).toEqual([1, 2, 3]);
        expect(wal.pendingCount).toBe(1);
        expect(wal.health).toBe('unavailable');
        expect(typeof held.seq).toBe('number');
        expect(held.seq).toBeGreaterThan(0);

        // Recovery writes it to IDB and returns WAL to ready.
        wal._putRowsWithRetry = origPut;
        await expect(wal.recover()).resolves.toBe(true);
        expect(wal.health).toBe('ready');
        wal.close();

        const reopened = trackWal(new CloudDurableWal());
        await reopened.load('asset-1');
        const reloaded = reopened.getRecord({
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            clientTransactionId: 'tx-overlap-fail'
        });
        expect(reloaded).toBeDefined();
        expect(Array.from(reloaded.updateBytes)).toEqual([1, 2, 3]);
    });

    test('CL-1 (IDB success path + seq ordering): append() overlapping load() retains record in memory and orders after loaded rows', async () => {
        // Seed one persisted row in IDB before opening the new WAL.
        const seedWal = trackWal(new CloudDurableWal());
        await seedWal.load('asset-1');
        await seedWal.append(
            makeRecord('glyph:g1', 'tx-old', [10], { createdAt: 1000 })
        );
        const seededOld = seedWal.getRecord({
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            clientTransactionId: 'tx-old'
        });
        expect(seededOld.seq).toBe(1);
        seedWal.close();

        const wal = trackWal(new CloudDurableWal());
        const origEnsureDb = wal._ensureDb.bind(wal);
        const origPut = wal._putRowsWithRetry.bind(wal);
        const loadEntered = deferred();
        const releaseLoad = deferred();
        let interceptedLoad = false;
        wal._ensureDb = async (opts) => {
            const db = await origEnsureDb(opts);
            if (!interceptedLoad) {
                interceptedLoad = true;
                loadEntered.resolve();
                await releaseLoad.promise;
            }
            return db;
        };

        const appendEntered = deferred();
        const releaseAppend = deferred();
        wal._putRowsWithRetry = async (rows, maxAttempts) => {
            appendEntered.resolve();
            await releaseAppend.promise;
            return origPut(rows, maxAttempts);
        };

        const loadPromise = wal.load('asset-1');
        await loadEntered.promise;

        // Same-millisecond append while load() is in flight.
        const appendPromise = wal.append(
            makeRecord('glyph:g1', 'tx-new', [20], { createdAt: 1000 })
        );
        await appendEntered.promise;

        releaseLoad.resolve();
        await loadPromise;

        releaseAppend.resolve();
        await appendPromise;

        const storedNew = wal.getRecord({
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            clientTransactionId: 'tx-new'
        });
        expect(storedNew).toBeDefined();
        expect(Array.from(storedNew.updateBytes)).toEqual([20]);
        expect(wal.pendingCount).toBe(2);
        expect(storedNew.seq).toBeGreaterThan(seededOld.seq);
        expect(
            wal.recordsFor('glyph:g1').map((r) => r.clientTransactionId)
        ).toEqual(['tx-old', 'tx-new']);
    });

    test('CL-2: peer-tab BroadcastChannel WAL drop retires tx1 from CloudAdapter outbox and unblocks tx2', async () => {
        const DOC = 'glyph:g1';
        const walA = trackWal(new CloudDurableWal());
        const walB = trackWal(new CloudDurableWal());
        await walA.load('asset-1');
        await walB.load('asset-1');

        const doc = new Y.Doc();
        doc.getMap('glyph').set('a', 1);
        const u1 = Y.encodeStateAsUpdate(doc);
        const sv1 = Y.encodeStateVector(doc);
        doc.getMap('glyph').set('b', 2);
        const u2 = Y.encodeStateAsUpdate(doc, sv1);

        const env1 = envelope('tx-peer-1');
        const env2 = envelope('tx-peer-2');
        const tx1Id = collaborationMessageKey(env1);
        const tx2Id = collaborationMessageKey(env2);

        const rec1 = makeRecord(DOC, tx1Id, u1, { collaborationMessage: env1 });
        const rec2 = makeRecord(DOC, tx2Id, u2, { collaborationMessage: env2 });
        await walA.append(rec1);
        await walA.append(rec2);
        await walB.load('asset-1');

        const adapter = trackAdapter(
            new CloudAdapter({
                assetId: 'asset-1',
                documentId: DOC,
                wal: walA
            })
        );
        adapter._bridge = {
            markDocumentBroken: jest.fn(),
            getDocumentInstance: (id) => (id === DOC ? doc : null),
            getCollaborationLog: () => [],
            hasResidentGlyphDocument: () => true,
            applyRemoteUpdate: jest.fn(),
            applyDocumentCatchUp: jest.fn(),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };

        // Queue tx1 and tx2 on Tab A's adapter while disconnected, and attach WAL subscription.
        adapter._ensureDurabilitySubscription();
        adapter._enqueueOutboundPacket(u1, env1);
        adapter._enqueueOutboundPacket(u2, env2);
        expect(
            adapter._pendingOutboundPackets.map((p) => p.clientTransactionId)
        ).toEqual([tx1Id, tx2Id]);

        // Tab B acknowledges tx1 and announces the drop over BroadcastChannel.
        await walB.acknowledge(rec1);
        expect(walA.isAcknowledged(rec1)).toBe(true);
        expect(walA.getRecord(rec1)).toBeUndefined();

        // Tab A's adapter must have retired tx1 so only tx2 remains queued.
        expect(
            adapter._pendingOutboundPackets.map((p) => p.clientTransactionId)
        ).toEqual([tx2Id]);

        // When Tab A connects & flushes, tx2 must send cleanly (not wedged on tx1).
        const sentFrames = [];
        adapter._ws = {
            readyState: 1,
            send: (frame) => sentFrames.push(frame),
            close: () => {}
        };
        adapter._transitionInitialSync({ kind: 'synced' });
        adapter.noteOutboundWalReady();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(sentFrames.length).toBeGreaterThan(0);
        expect(adapter._pendingOutboundPackets).toHaveLength(0);
    });

    test('CL-2: _flushPendingOutboundUpdates retires already-acknowledged WAL packet even without prior onChange subscription', async () => {
        const DOC = 'glyph:g2';
        const wal = trackWal(new CloudDurableWal());
        await wal.load('asset-1');

        const doc = new Y.Doc();
        doc.getMap('glyph').set('x', 1);
        const u1 = Y.encodeStateAsUpdate(doc);
        const sv1 = Y.encodeStateVector(doc);
        doc.getMap('glyph').set('y', 2);
        const u2 = Y.encodeStateAsUpdate(doc, sv1);

        const env1 = envelope('tx-direct-1');
        const env2 = envelope('tx-direct-2');
        const tx1Id = collaborationMessageKey(env1);
        const tx2Id = collaborationMessageKey(env2);

        const rec1 = makeRecord(DOC, tx1Id, u1, { collaborationMessage: env1 });
        const rec2 = makeRecord(DOC, tx2Id, u2, { collaborationMessage: env2 });
        await wal.append(rec1);
        await wal.append(rec2);

        const adapter = trackAdapter(
            new CloudAdapter({
                assetId: 'asset-1',
                documentId: DOC,
                wal
            })
        );
        adapter._bridge = {
            markDocumentBroken: jest.fn(),
            getDocumentInstance: (id) => (id === DOC ? doc : null),
            getCollaborationLog: () => [],
            hasResidentGlyphDocument: () => true,
            applyRemoteUpdate: jest.fn(),
            applyDocumentCatchUp: jest.fn(),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };

        // Enqueue both packets without attaching _ensureDurabilitySubscription first.
        adapter._enqueueOutboundPacket(u1, env1);
        adapter._enqueueOutboundPacket(u2, env2);

        // External ack directly on WAL removes rec1 and marks it acknowledged.
        await wal.acknowledge(rec1);

        const sentFrames = [];
        adapter._ws = {
            readyState: 1,
            send: (frame) => sentFrames.push(frame),
            close: () => {}
        };
        adapter._transitionInitialSync({ kind: 'synced' });
        adapter.noteOutboundWalReady();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(sentFrames.length).toBeGreaterThan(0);
        expect(adapter._pendingOutboundPackets).toHaveLength(0);
    });
});
