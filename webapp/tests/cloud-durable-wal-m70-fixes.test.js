/**
 * @jest-environment node
 *
 * Cycle 70 regression tests for CloudDurableWal:
 * - CL-1: pre-load append() seq collision with prior-session IDB rows after load() retry
 * - CL-2: _cleanupAckedWrittenKeys() leaking a second written key acked during cleanup delete
 */
const { IDBFactory } = require('fake-indexeddb');
const {
    CloudDurableWal,
    CloudWalPersistError
} = require('../js/cloud-durable-wal.ts');

function makeRecord(clientTransactionId, overrides = {}) {
    return {
        assetId: 'asset-1',
        documentId: 'font-core',
        clientTransactionId,
        updateBytes: new Uint8Array([1, 2, 3]),
        collaborationMessage: null,
        state: 'applied',
        createdAt: 1000,
        attempts: 0,
        ...overrides
    };
}

function makeFailingIndexedDb(
    error = new Error('IDB temporarily unavailable')
) {
    return {
        open() {
            const req = {};
            queueMicrotask(() => {
                req.error = error;
                req.onerror?.();
            });
            return req;
        }
    };
}

describe('CloudDurableWal Cycle 70 fixes (CL-1, CL-2)', () => {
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

    test('CL-1a: pre-load unpersisted append() is rebased after prior-session rows when load() retry succeeds', async () => {
        const session1 = track(new CloudDurableWal());
        await session1.load('asset-1');
        await session1.append(makeRecord('A', { createdAt: 1000 }));
        await session1.append(makeRecord('B', { createdAt: 1000 }));
        await session1.append(makeRecord('C', { createdAt: 1000 }));
        session1.close();

        // Session 2: IDB is temporarily unavailable on startup load() and during edit D.
        global.indexedDB = makeFailingIndexedDb();
        const session2 = track(new CloudDurableWal());
        await expect(session2.load('asset-1')).rejects.toThrow(
            'IDB temporarily unavailable'
        );
        await expect(
            session2.append(makeRecord('D', { createdAt: 2000 }))
        ).rejects.toBeInstanceOf(CloudWalPersistError);

        // IDB becomes available again and load() retry succeeds.
        global.indexedDB = realIndexedDb;
        await session2.load('asset-1');

        expect(
            session2.recordsFor('font-core').map((r) => r.clientTransactionId)
        ).toEqual(['A', 'B', 'C', 'D']);

        // Persisting D via recover() and reopening preserves the rebased order.
        await expect(session2.recover()).resolves.toBe(true);
        session2.close();

        const session3 = track(new CloudDurableWal());
        await session3.load('asset-1');
        expect(
            session3.recordsFor('font-core').map((r) => r.clientTransactionId)
        ).toEqual(['A', 'B', 'C', 'D']);
    });

    test('CL-1b: pre-load append() that succeeds before load() does not persist a colliding seq=1', async () => {
        const session1 = track(new CloudDurableWal());
        await session1.load('asset-1');
        await session1.append(makeRecord('A', { createdAt: 1000 }));
        await session1.append(makeRecord('B', { createdAt: 1000 }));
        await session1.append(makeRecord('C', { createdAt: 1000 }));
        session1.close();

        // Session 2: initial load() fails, then IDB recovers before load() retries
        // so append(D) writes directly to IDB while isLoaded === false.
        global.indexedDB = makeFailingIndexedDb();
        const session2 = track(new CloudDurableWal());
        await expect(session2.load('asset-1')).rejects.toThrow(
            'IDB temporarily unavailable'
        );

        global.indexedDB = realIndexedDb;
        await session2.append(makeRecord('D', { createdAt: 2000 }));
        await session2.load('asset-1');

        expect(
            session2.recordsFor('font-core').map((r) => r.clientTransactionId)
        ).toEqual(['A', 'B', 'C', 'D']);
    });

    test('CL-2a: append() cleans up K2 if K2 is acknowledged while K1 cleanup delete is in flight', async () => {
        const wal = track(new CloudDurableWal());
        await wal.load('asset-1');

        // Put K1 into _unpersisted by failing IDB writes once.
        const origPut = wal._putRowsWithRetry.bind(wal);
        wal._putRowsWithRetry = async () => {
            throw new Error('transient write fail');
        };
        await expect(
            wal.append(makeRecord('K1', { createdAt: 1000 }))
        ).rejects.toBeInstanceOf(CloudWalPersistError);

        // Next append(K2) writes [K2, K1]; ack K1 during the put, and ack K2
        // while _deleteKeysWithRetry([K1]) is in flight.
        wal._putRowsWithRetry = async (rows, maxAttempts) => {
            const p = origPut(rows, maxAttempts);
            await wal.acknowledge(makeRecord('K1'));
            return p;
        };
        const origDelete = wal._deleteKeysWithRetry.bind(wal);
        let ackedK2 = false;
        wal._deleteKeysWithRetry = async (keys) => {
            if (!ackedK2 && keys.includes('asset-1:font-core:K1')) {
                ackedK2 = true;
                await wal.acknowledge(makeRecord('K2'));
            }
            return origDelete(keys);
        };

        await wal.append(makeRecord('K2', { createdAt: 1001 }));
        expect(wal.pendingCount).toBe(0);
        wal.close();

        const reopened = track(new CloudDurableWal());
        const loaded = await reopened.load('asset-1');
        expect(loaded.map((r) => r.clientTransactionId)).toEqual([]);
    });

    test('CL-2b: recover() cleans up K2 if K2 is acknowledged while K1 cleanup delete is in flight', async () => {
        const wal = track(new CloudDurableWal());
        await wal.load('asset-1');

        const origPut = wal._putRowsWithRetry.bind(wal);
        wal._putRowsWithRetry = async () => {
            throw new Error('transient write fail');
        };
        await expect(
            wal.append(makeRecord('K1', { createdAt: 1000 }))
        ).rejects.toBeInstanceOf(CloudWalPersistError);
        await expect(
            wal.append(makeRecord('K2', { createdAt: 1001 }))
        ).rejects.toBeInstanceOf(CloudWalPersistError);

        wal._putRowsWithRetry = async (rows, maxAttempts) => {
            const p = origPut(rows, maxAttempts);
            await wal.acknowledge(makeRecord('K1'));
            return p;
        };
        const origDelete = wal._deleteKeysWithRetry.bind(wal);
        let ackedK2 = false;
        wal._deleteKeysWithRetry = async (keys) => {
            if (!ackedK2 && keys.includes('asset-1:font-core:K1')) {
                ackedK2 = true;
                await wal.acknowledge(makeRecord('K2'));
            }
            return origDelete(keys);
        };

        await wal.recover();
        expect(wal.pendingCount).toBe(0);
        wal.close();

        const reopened = track(new CloudDurableWal());
        const loaded = await reopened.load('asset-1');
        expect(loaded.map((r) => r.clientTransactionId)).toEqual([]);
    });
});
