/**
 * @jest-environment node
 *
 * CloudDurableWal against a real IndexedDB implementation (fake-indexeddb),
 * so reopen, delete and upgrade go through actual IDB semantics rather than
 * the synchronous hand mock in cloud-durable-wal.test.js.
 */
const { IDBFactory } = require('fake-indexeddb');
const Y = require('yjs');
const {
    CloudDurableWal,
    walUpdateBytes
} = require('../js/cloud-durable-wal.ts');

function record(clientTransactionId, overrides = {}) {
    return {
        assetId: 'asset-1',
        documentId: 'font-core',
        clientTransactionId,
        updateBytes: new Uint8Array([1, 2, 3]),
        collaborationMessage: null,
        state: 'applied',
        createdAt: 1,
        attempts: 0,
        ...overrides
    };
}

async function reopen(assetId = 'asset-1') {
    const wal = new CloudDurableWal();
    const loaded = await wal.load(assetId);
    return { wal, loaded };
}

describe('CloudDurableWal on IndexedDB', () => {
    const originalIndexedDb = global.indexedDB;
    let opened = [];

    beforeEach(() => {
        global.indexedDB = new IDBFactory();
        opened = [];
    });

    afterEach(() => {
        for (const wal of opened) {
            wal.close();
        }
        global.indexedDB = originalIndexedDb;
    });

    async function open(assetId) {
        const result = await reopen(assetId);
        opened.push(result.wal);
        return result;
    }

    test('an edit confirmed in one tab stops counting as unsent in another tab on the same font', async () => {
        const { wal: first } = await open();
        await first.append(record('shared'));
        const { wal: second } = await open();
        expect(second.pendingCount).toBe(1);
        const changed = new Promise((resolve) => second.onChange(resolve));

        await first.acknowledge(record('shared'));

        await changed;
        expect(second.pendingCount).toBe(0);
    });

    test('a newer editor in another tab can upgrade the database without losing unsent edits', async () => {
        const { wal: writer } = await open();
        await writer.append(record('unsent'));
        // The other tab opens a higher version while this log is still open.
        const upgraded = await new Promise((resolve, reject) => {
            const request = global.indexedDB.open(
                'counterpunch-cloud-outbox',
                99
            );
            request.onblocked = () => reject(new Error('upgrade was blocked'));
            request.onerror = () => reject(request.error);
            request.onsuccess = () => resolve(request.result);
        });
        const rows = await new Promise((resolve, reject) => {
            const request = upgraded
                .transaction(upgraded.objectStoreNames[0], 'readonly')
                .objectStore(upgraded.objectStoreNames[0])
                .getAll();
            request.onerror = () => reject(request.error);
            request.onsuccess = () => resolve(request.result);
        });
        upgraded.close();
        expect(rows.map((row) => row.clientTransactionId)).toEqual(['unsent']);
    });

    test('appended rows survive closing and reopening the log', async () => {
        const { wal: writer } = await open();
        await writer.append(
            record('t1', { updateBytes: new Uint8Array([9, 8, 7]) })
        );
        await writer.append(
            record('t2', { documentId: 'glyph:a', createdAt: 2 })
        );
        writer.close();

        const { wal: reader, loaded } = await open();
        expect(reader.health).toBe('ready');
        expect(loaded.map((row) => row.clientTransactionId).sort()).toEqual([
            't1',
            't2'
        ]);
        expect(reader.pendingCount).toBe(2);
        expect(reader.pendingCountFor('glyph:a')).toBe(1);
        const t1 = loaded.find((row) => row.clientTransactionId === 't1');
        expect(Array.from(walUpdateBytes(t1))).toEqual([9, 8, 7]);
    });

    test('only rows for the loaded asset come back', async () => {
        const { wal: writer } = await open('asset-1');
        await writer.append(record('mine'));
        await writer.append(record('theirs', { assetId: 'asset-2' }));
        writer.close();

        const { loaded } = await open('asset-1');
        expect(loaded.map((row) => row.clientTransactionId)).toEqual(['mine']);
    });

    test('acknowledged rows are gone after reopen', async () => {
        const { wal: writer } = await open();
        await writer.append(record('keep', { createdAt: 1 }));
        await writer.append(record('ack-one', { createdAt: 2 }));
        await writer.append(record('ack-many-1', { createdAt: 3 }));
        await writer.append(record('ack-many-2', { createdAt: 4 }));
        await writer.acknowledge(record('ack-one'));
        await writer.acknowledgeMany('asset-1', 'font-core', [
            'ack-many-1',
            'ack-many-2'
        ]);
        expect(writer.pendingCount).toBe(1);
        writer.close();

        const { wal: reader, loaded } = await open();
        expect(loaded.map((row) => row.clientTransactionId)).toEqual(['keep']);
        expect(reader.pendingCount).toBe(1);
    });

    test('acknowledging one document keeps the same transaction id on another', async () => {
        const { wal: writer } = await open();
        await writer.append(record('shared'));
        await writer.append(record('shared', { documentId: 'glyph:a' }));
        await writer.acknowledgeMany('asset-1', 'font-core', ['shared']);
        writer.close();

        const { loaded } = await open();
        expect(loaded.map((row) => row.documentId)).toEqual(['glyph:a']);
    });

    test('replay after reopen follows creation order and dependsOn', async () => {
        const { wal: writer } = await open();
        await writer.append(record('first', { createdAt: 10 }));
        await writer.append(
            record('core-rev', {
                createdAt: 20,
                dependsOn: ['glyph-edit']
            })
        );
        await writer.append(
            record('glyph-edit', { documentId: 'glyph:a', createdAt: 30 })
        );
        await writer.append(record('last', { createdAt: 40 }));
        writer.close();

        const { wal: reader } = await open();
        expect(
            reader.replayableRecords().map((row) => row.clientTransactionId)
        ).toEqual(['first', 'glyph-edit', 'core-rev', 'last']);
    });

    test('a sent row stays replayable after reopen', async () => {
        const { wal: writer } = await open();
        await writer.append(record('in-flight', { state: 'sent' }));
        writer.close();

        const { wal: reader, loaded } = await open();
        expect(loaded[0].state).toBe('sent');
        expect(
            reader.replayableRecords().map((row) => row.clientTransactionId)
        ).toEqual(['in-flight']);
    });

    test('CT-264: same-ms offline font-core WAL rows with inverted tx ids replay in causal order without ClockGapError', async () => {
        const author = new Y.Doc();
        author.clientID = 2170750552;
        const map = author.getMap('font');
        // Bring client 2170750552 to clock 58 (synced server state).
        for (let i = 0; i < 58; i += 1) {
            map.set(`k${i}`, i);
        }
        const serverState = Y.encodeStateAsUpdate(author);
        const sv58 = Y.encodeStateVector(author);

        // Offline edit 1 (clock 58): glyphOrder update, lexicographically larger txId.
        map.set('glyphOrder', ['a', 'fuzz.waldep']);
        const update58 = Y.encodeStateAsUpdate(author, sv58);
        const sv59 = Y.encodeStateVector(author);

        // Offline edit 2 (clock 59): kern groups update, lexicographically smaller txId.
        map.set('first_kern_groups', { A: ['a'] });
        const update59 = Y.encodeStateAsUpdate(author, sv59);

        const { wal: writer } = await open();
        const sameMs = 1_700_000_000_000;
        await writer.append(
            record('z-first-glyph-order', {
                documentId: 'font-core',
                updateBytes: update58,
                createdAt: sameMs
            })
        );
        await writer.append(
            record('a-second-kern-groups', {
                documentId: 'font-core',
                updateBytes: update59,
                createdAt: sameMs
            })
        );
        writer.close();

        const { wal: reader } = await open();
        const rows = reader.recordsFor('font-core');
        expect(rows.map((r) => r.clientTransactionId)).toEqual([
            'z-first-glyph-order',
            'a-second-kern-groups'
        ]);
        expect(
            reader
                .replayableRecords({ documentId: 'font-core' })
                .map((r) => r.clientTransactionId)
        ).toEqual(['z-first-glyph-order', 'a-second-kern-groups']);
    });

    test('CT-264: monotonic seq preserves append order across clock skew and across reopen', async () => {
        const { wal: writer } = await open();
        await writer.append(
            record('z-first', { documentId: 'font-core', createdAt: 5000 })
        );
        // Wall clock stepped backward on the second edit.
        await writer.append(
            record('a-second', { documentId: 'font-core', createdAt: 4900 })
        );
        writer.close();

        const { wal: reader } = await open();
        expect(
            reader.recordsFor('font-core').map((r) => r.clientTransactionId)
        ).toEqual(['z-first', 'a-second']);

        // Appending a third edit after reopen gets a higher seq than loaded rows.
        await reader.append(
            record('0-third', { documentId: 'font-core', createdAt: 4800 })
        );
        reader.close();

        const { wal: reader2 } = await open();
        expect(
            reader2.recordsFor('font-core').map((r) => r.clientTransactionId)
        ).toEqual(['z-first', 'a-second', '0-third']);
    });

    test('CT-264: legacy v4 WAL rows without seq and with equal createdAt still order by Yjs clock', async () => {
        const author = new Y.Doc();
        author.clientID = 2170750552;
        const map = author.getMap('font');
        map.set('base', 1);
        const serverState = Y.encodeStateAsUpdate(author);
        const sv1 = Y.encodeStateVector(author);
        map.set('step1', 2);
        const u1 = Y.encodeStateAsUpdate(author, sv1);
        const sv2 = Y.encodeStateVector(author);
        map.set('step2', 3);
        const u2 = Y.encodeStateAsUpdate(author, sv2);

        // Seed DB schema via a WAL open, then insert legacy rows without `seq`.
        const { wal: init } = await open();
        init.close();
        const db = await new Promise((resolve, reject) => {
            const req = global.indexedDB.open('counterpunch-cloud-outbox', 4);
            req.onerror = () => reject(req.error);
            req.onsuccess = () => resolve(req.result);
        });
        await new Promise((resolve, reject) => {
            const tx = db.transaction('pending-transactions', 'readwrite');
            const store = tx.objectStore('pending-transactions');
            store.put({
                ...record('z-legacy-1', { updateBytes: u1, createdAt: 1000 }),
                key: 'asset-1:font-core:z-legacy-1'
            });
            store.put({
                ...record('a-legacy-2', { updateBytes: u2, createdAt: 1000 }),
                key: 'asset-1:font-core:a-legacy-2'
            });
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        db.close();

        const { wal: reader } = await open();
        const rows = reader.recordsFor('font-core');
        expect(rows.map((r) => r.clientTransactionId)).toEqual([
            'z-legacy-1',
            'a-legacy-2'
        ]);
    });
});
