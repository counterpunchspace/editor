/**
 * @jest-environment node
 *
 * Cycle 71 regression tests for CloudDurableWal (CL-1):
 * - Case A: ride-along / recovery write of stale rec1_v1 must not clear
 *   _unpersisted when rec1_v2 (same key) failed while the write was in flight.
 * - Case B: ride-along / recovery write of stale rec1_v1 committing after
 *   rec1_v2 succeeded must re-mark key1 unpersisted and schedule recovery so
 *   rec1_v2 is rewritten to IndexedDB.
 * - Case C: overlapping same-key append() calls must not clobber the newer
 *   in-memory record or leave the stale bytes in IndexedDB.
 */
const { IDBFactory } = require('fake-indexeddb');
const {
    CloudDurableWal,
    CloudWalPersistError
} = require('../js/cloud-durable-wal.ts');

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

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('CloudDurableWal Cycle 71 fixes (CL-1)', () => {
    const originalIndexedDb = global.indexedDB;
    let realIndexedDb;
    let opened = [];

    beforeEach(() => {
        realIndexedDb = new IDBFactory();
        global.indexedDB = realIndexedDb;
        opened = [];
    });

    afterEach(() => {
        for (const wal of opened) {
            wal.close();
        }
        global.indexedDB = originalIndexedDb;
    });

    function track(wal) {
        opened.push(wal);
        return wal;
    }

    test('CL-1 Case A (ride-along append): stale rec1_v1 write does not clear _unpersisted after rec1_v2 fails', async () => {
        const wal = track(new CloudDurableWal());
        await wal.load('asset-1');

        const origPut = wal._putRowsWithRetry.bind(wal);

        // Step 1: rec1_v1 fails to persist -> held in _unpersisted.
        wal._putRowsWithRetry = async () => {
            const err = new Error('quota exceeded');
            err.name = 'QuotaExceededError';
            throw err;
        };
        await expect(
            wal.append(makeRecord('glyph:g1', 'tx-burst', [1]))
        ).rejects.toBeInstanceOf(CloudWalPersistError);
        expect(wal.health).toBe('unavailable');

        // Step 2: concurrent append(rec2) on doc2 rides rec1_v1 along (deferred).
        const rideAlongGate = deferred();
        let rideAlongStarted = deferred();
        wal._putRowsWithRetry = async (rows, maxAttempts) => {
            if (rows.some((r) => r.documentId === 'glyph:g2')) {
                rideAlongStarted.resolve();
                await rideAlongGate.promise;
                return origPut(rows, maxAttempts);
            }
            const err = new Error('quota exceeded for larger merged burst');
            err.name = 'QuotaExceededError';
            throw err;
        };

        const p2 = wal.append(makeRecord('glyph:g2', 'tx-other', [9]));
        await rideAlongStarted.promise;

        // Step 3: while p2 is in flight, doc1 updates tx-burst to merged rec1_v2 and fails.
        await expect(
            wal.append(makeRecord('glyph:g1', 'tx-burst', [1, 2, 3]))
        ).rejects.toBeInstanceOf(CloudWalPersistError);

        // Step 4: p2 finishes persisting [rec2, stale rec1_v1].
        rideAlongGate.resolve();
        await p2;

        // WAL must remain unavailable with tx-burst still unpersisted so rec1_v2 is not lost.
        expect(wal.health).toBe('unavailable');
        expect(
            Array.from(
                wal.getRecord({
                    assetId: 'asset-1',
                    documentId: 'glyph:g1',
                    clientTransactionId: 'tx-burst'
                }).updateBytes
            )
        ).toEqual([1, 2, 3]);

        // Step 5: recovery persists rec1_v2 and returns WAL to ready.
        wal._putRowsWithRetry = origPut;
        await expect(wal.recover()).resolves.toBe(true);
        expect(wal.health).toBe('ready');
        wal.close();

        // Reload must see rec1_v2 ([1, 2, 3]), not stale rec1_v1 ([1]).
        const reopened = track(new CloudDurableWal());
        await reopened.load('asset-1');
        const loaded = reopened.getRecord({
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            clientTransactionId: 'tx-burst'
        });
        expect(Array.from(loaded.updateBytes)).toEqual([1, 2, 3]);
    });

    test('CL-1 Case A (recover): stale rec1_v1 recovery does not clear _unpersisted after rec1_v2 fails', async () => {
        const wal = track(new CloudDurableWal());
        await wal.load('asset-1');

        const origPut = wal._putRowsWithRetry.bind(wal);

        wal._putRowsWithRetry = async () => {
            const err = new Error('quota exceeded');
            err.name = 'QuotaExceededError';
            throw err;
        };
        await expect(
            wal.append(makeRecord('glyph:g1', 'tx-burst', [1]))
        ).rejects.toBeInstanceOf(CloudWalPersistError);

        const recoverGate = deferred();
        const recoverStarted = deferred();
        let callIndex = 0;
        wal._putRowsWithRetry = async (rows, maxAttempts) => {
            callIndex += 1;
            if (callIndex === 1) {
                recoverStarted.resolve();
                await recoverGate.promise;
                return origPut(rows, maxAttempts);
            }
            const err = new Error('quota exceeded');
            err.name = 'QuotaExceededError';
            throw err;
        };

        const recPromise = wal.recover();
        await recoverStarted.promise;

        await expect(
            wal.append(makeRecord('glyph:g1', 'tx-burst', [1, 2, 3]))
        ).rejects.toBeInstanceOf(CloudWalPersistError);

        recoverGate.resolve();
        await expect(recPromise).resolves.toBe(false);
        expect(wal.health).toBe('unavailable');

        wal._putRowsWithRetry = origPut;
        await expect(wal.recover()).resolves.toBe(true);
        wal.close();

        const reopened = track(new CloudDurableWal());
        await reopened.load('asset-1');
        const loaded = reopened.getRecord({
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            clientTransactionId: 'tx-burst'
        });
        expect(Array.from(loaded.updateBytes)).toEqual([1, 2, 3]);
    });

    test('CL-1 Case B: stale ride-along committing after rec1_v2 succeeded re-marks key unpersisted for recovery', async () => {
        const wal = track(new CloudDurableWal());
        await wal.load('asset-1');

        const origPut = wal._putRowsWithRetry.bind(wal);

        // Step 1: rec1_v1 fails -> _unpersisted has tx-burst.
        wal._putRowsWithRetry = async () => {
            throw new Error('transient write fail');
        };
        await expect(
            wal.append(makeRecord('glyph:g1', 'tx-burst', [1]))
        ).rejects.toBeInstanceOf(CloudWalPersistError);

        // Step 2: append(rec2) starts riding stale rec1_v1 along (deferred before IDB commit).
        const rideAlongGate = deferred();
        const rideAlongStarted = deferred();
        wal._putRowsWithRetry = async (rows, maxAttempts) => {
            if (rows.some((r) => r.documentId === 'glyph:g2')) {
                rideAlongStarted.resolve();
                await rideAlongGate.promise;
            }
            return origPut(rows, maxAttempts);
        };

        const p2 = wal.append(makeRecord('glyph:g2', 'tx-other', [9]));
        await rideAlongStarted.promise;

        // Step 3: rec1_v2 succeeds in IDB first.
        await wal.append(makeRecord('glyph:g1', 'tx-burst', [1, 2, 3]));
        expect(wal.health).toBe('ready');

        // Step 4: stale ride-along commits to IDB AFTER rec1_v2, overwriting IDB with [1].
        rideAlongGate.resolve();
        await p2;

        // WAL must detect the stale overwrite, mark tx-burst unpersisted, and go unavailable.
        expect(wal.health).toBe('unavailable');

        // Step 5: recovery rewrites rec1_v2 ([1, 2, 3]) to IDB.
        wal._putRowsWithRetry = origPut;
        await expect(wal.recover()).resolves.toBe(true);
        expect(wal.health).toBe('ready');
        wal.close();

        const reopened = track(new CloudDurableWal());
        await reopened.load('asset-1');
        const loaded = reopened.getRecord({
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            clientTransactionId: 'tx-burst'
        });
        expect(Array.from(loaded.updateBytes)).toEqual([1, 2, 3]);
    });

    test('CL-1 Case C: overlapping same-key append() does not clobber newer record in memory or IDB', async () => {
        const wal = track(new CloudDurableWal());
        await wal.load('asset-1');

        const origPut = wal._putRowsWithRetry.bind(wal);
        const v1Gate = deferred();
        const v1Started = deferred();
        let firstCall = true;
        wal._putRowsWithRetry = async (rows, maxAttempts) => {
            if (firstCall) {
                firstCall = false;
                v1Started.resolve();
                await v1Gate.promise;
            }
            return origPut(rows, maxAttempts);
        };

        const p1 = wal.append(makeRecord('glyph:g1', 'tx-burst', [1]));
        await v1Started.promise;

        // Newer append for the same key completes first.
        await wal.append(makeRecord('glyph:g1', 'tx-burst', [1, 2, 3]));

        // Older append finishes later (overwriting IDB with [1]).
        v1Gate.resolve();
        await p1;

        // In-memory record must still be [1, 2, 3] and WAL must schedule recovery.
        expect(
            Array.from(
                wal.getRecord({
                    assetId: 'asset-1',
                    documentId: 'glyph:g1',
                    clientTransactionId: 'tx-burst'
                }).updateBytes
            )
        ).toEqual([1, 2, 3]);
        expect(wal.health).toBe('unavailable');

        wal._putRowsWithRetry = origPut;
        await expect(wal.recover()).resolves.toBe(true);
        wal.close();

        const reopened = track(new CloudDurableWal());
        await reopened.load('asset-1');
        const loaded = reopened.getRecord({
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            clientTransactionId: 'tx-burst'
        });
        expect(Array.from(loaded.updateBytes)).toEqual([1, 2, 3]);
    });

    test('CT-2: ACK-before-IDB-put-completes cleans up _latestWriteVersion on resolve and reject', async () => {
        const wal = track(new CloudDurableWal());
        await wal.load('asset-1');

        const origPut = wal._putRowsWithRetry.bind(wal);
        const putGate = deferred();
        const putStarted = deferred();
        wal._putRowsWithRetry = async (rows, maxAttempts) => {
            putStarted.resolve();
            await putGate.promise;
            return origPut(rows, maxAttempts);
        };

        const appendPromise = wal.append(
            makeRecord('glyph:g1', 'tx-ack-early', [1, 2])
        );
        await putStarted.promise;
        expect(wal._latestWriteVersion.size).toBe(1);

        // ACK arrives while IDB put is still in flight (record not in _records yet).
        await wal.acknowledge({
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            clientTransactionId: 'tx-ack-early'
        });
        expect(wal._latestWriteVersion.size).toBe(0);

        putGate.resolve();
        await appendPromise;
        expect(wal._latestWriteVersion.size).toBe(0);

        // Also verify rejection path after early ACK.
        const failGate = deferred();
        const failStarted = deferred();
        wal._putRowsWithRetry = async () => {
            failStarted.resolve();
            await failGate.promise;
            throw new Error('IDB failure');
        };

        const failAppend = wal.append(
            makeRecord('glyph:g2', 'tx-ack-fail', [3, 4])
        );
        await failStarted.promise;
        await wal.acknowledge({
            assetId: 'asset-1',
            documentId: 'glyph:g2',
            clientTransactionId: 'tx-ack-fail'
        });
        failGate.resolve();
        await failAppend;
        expect(wal._latestWriteVersion.size).toBe(0);
    });

    test('CT-2: _clearRecords() clears _latestWriteVersion', async () => {
        const wal = track(new CloudDurableWal());
        await wal.load('asset-1');

        await wal.append(makeRecord('glyph:g1', 'tx-clear', [7]));
        expect(wal._latestWriteVersion.size).toBe(1);

        wal._clearRecords();
        expect(wal._latestWriteVersion.size).toBe(0);
    });
});
