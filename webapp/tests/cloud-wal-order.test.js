/**
 * Several windows write to one write-ahead log, each what it knows of. A row
 * can then stand before one it builds on; the room refuses it, and restoring
 * stops at it. Loading the log puts the rows in an order in which each fits.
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
const Y = require('yjs');
const { inCausalOrder } = require('../js/cloud-wal-order.ts');
const { CloudDurableWal } = require('../js/cloud-durable-wal.ts');
const { classifyUnsentRow } = require('../js/cloud-adapter-wal-restore.ts');

const DOC = 'glyph:a';
const row = (id, updateBytes, fields = {}) => ({
    assetId: 'asset',
    documentId: DOC,
    clientTransactionId: id,
    updateBytes,
    createdAt: 1000,
    attempts: 0,
    ...fields
});
const ids = (rows) => rows.map((each) => each.clientTransactionId);

/** Copies of one document; `edit` returns the update, in all copies by then. */
function openCopies(count) {
    const copies = Array.from({ length: count }, (_, index) => {
        const copy = new Y.Doc();
        copy.clientID = 100 + index;
        return copy;
    });
    const edit = (index, key, value) => {
        const copy = copies[index];
        const before = Y.encodeStateVector(copy);
        if (value === null) copy.getMap('glyph').delete(key);
        else copy.getMap('glyph').set(key, value);
        const update = Y.encodeStateAsUpdate(copy, before);
        for (const other of copies)
            if (other !== copy) Y.applyUpdate(other, update);
        return update;
    };
    return { copies, edit };
}

/** What the room does: it takes a row only on top of all it builds on. */
function applyInOrder(room, rows) {
    for (const { clientTransactionId, updateBytes } of rows) {
        const { gap } = classifyUnsentRow(room, updateBytes, DOC);
        if (gap) throw new Error(`${clientTransactionId}: ${gap.message}`);
        Y.applyUpdate(room, updateBytes);
    }
    return room.getMap('glyph').toJSON();
}

test('a merged row that builds on a later one goes after it', () => {
    const { edit } = openCopies(1);
    const [t1, t2, t3, t4] = [1, 2, 3, 4].map((n) => edit(0, 'width', n));
    const rows = [
        row('merged', Y.mergeUpdates([t2, t3, t4])),
        row('t1', t1),
        row('t2', t2),
        row('t3', t3),
        row('t4', t4)
    ];
    expect(ids(inCausalOrder(rows))).toEqual([
        't1',
        'merged',
        't2',
        't3',
        't4'
    ]);
});

test('an edit made on top of another client’s goes after it', () => {
    const { edit } = openCopies(2);
    const first = edit(0, 'width', 1);
    const onTop = edit(1, 'width', 2);
    const rows = [row('on top', onTop), row('first', first)];
    expect(ids(inCausalOrder(rows))).toEqual(['first', 'on top']);
});

test('rows that fit stay as they are, also on edits only the room has', () => {
    const { edit } = openCopies(2);
    edit(0, 'width', 1);
    edit(1, 'width', 2);
    const rows = [
        row('b', edit(1, 'height', 3)),
        row('a', edit(0, 'width', 4)),
        row('other document', edit(0, 'width', 5), { documentId: 'core' }),
        row('unreadable', new Uint8Array([255, 1, 2])),
        row('gone', edit(1, 'height', null))
    ];
    expect(inCausalOrder(rows)).toEqual(rows);
});

test('any order of any edits ends in one that the room takes', () => {
    let seed = 7;
    const random = (below) => {
        seed = (seed * 48271) % 2147483647;
        return seed % below;
    };
    for (let round = 0; round < 60; round++) {
        const { copies, edit } = openCopies(3);
        const room = new Y.Doc();
        const inRoom = random(6);
        for (let n = 0; n < inRoom; n++)
            Y.applyUpdate(room, edit(random(3), `key${random(3)}`, n));
        const updates = Array.from({ length: 10 }, (_, n) =>
            edit(random(3), `key${random(3)}`, random(5) ? { value: n } : null)
        );
        const rows = updates.map((update, n) => row(`t${n}`, update));
        const start = random(8);
        rows.push(
            row('merged', Y.mergeUpdates(updates.slice(start, start + 3)))
        );
        const shuffled = rows
            .map((each) => [random(1000), each])
            .sort(([a], [b]) => a - b)
            .map(([, each]) => each);
        expect(applyInOrder(room, inCausalOrder(shuffled))).toEqual(
            copies[0].getMap('glyph').toJSON()
        );
    }
});

test('a long log in order stays fast', () => {
    const { edit } = openCopies(1);
    const rows = Array.from({ length: 3000 }, (_, n) =>
        row(`t${n}`, edit(0, 'width', n))
    );
    const start = performance.now();
    expect(ids(inCausalOrder(rows))).toEqual(ids(rows));
    expect(performance.now() - start).toBeLessThan(3000);
});

test('edits of two windows that built on each other in turn stay fast', () => {
    const { edit } = openCopies(2);
    const updates = Array.from({ length: 2000 }, (_, n) =>
        row(`t${n}`, edit(n % 2, 'width', n))
    );
    const rows = [1, 0].flatMap((window) =>
        updates.filter((_, n) => n % 2 === window)
    );
    const start = performance.now();
    expect(ids(inCausalOrder(rows))).toEqual(ids(updates));
    expect(performance.now() - start).toBeLessThan(3000);
});

test('a row that deletes what another row makes later goes after it', () => {
    const { edit } = openCopies(2);
    const made = [edit(0, 'width', 1), edit(0, 'height', 2)];
    const own = edit(1, 'depth', 3);
    const deleted = edit(1, 'height', null);
    const rows = [
        row('merged', Y.mergeUpdates([own, deleted])),
        row('own', own),
        row('deleted', deleted),
        row('made 0', made[0]),
        row('made 1', made[1])
    ];
    const ordered = inCausalOrder(rows);
    expect(applyInOrder(new Y.Doc(), ordered)).toEqual({ width: 1, depth: 3 });
});

test('the log itself keeps what it holds; new rows go after the reordered ones', async () => {
    const { edit } = openCopies(1);
    const [t1, t2, t3] = [1, 2, 3].map((n) => edit(0, 'width', n));
    const written = new CloudDurableWal();
    await written.load('asset');
    await written.append(row('t2', t2));
    await written.append(row('t1', t1));
    written.close();

    for (const isAgain of [false, true]) {
        const wal = new CloudDurableWal();
        await wal.load('asset');
        if (!isAgain) await wal.append(row('t3', t3));
        expect(ids(wal.recordsFor())).toEqual(['t1', 't2', 't3']);
        expect(ids(wal.replayableRecords())).toEqual(['t1', 't2', 't3']);
        wal.close();
    }
});

test('a row that another document’s row waits for doesn’t overtake its own document’s', async () => {
    const { edit } = openCopies(1);
    const wal = new CloudDurableWal();
    await wal.load('asset-2');
    const append = (id, update, fields) =>
        wal.append(row(id, update, { assetId: 'asset-2', ...fields }));
    await append('core', edit(0, 'other', 0), {
        documentId: 'core',
        dependsOn: ['t2']
    });
    await append('t1', edit(0, 'width', 1));
    await append('t2', edit(0, 'width', 2));
    expect(ids(wal.replayableRecords())).toEqual(['t1', 't2', 'core']);
    wal.close();
});
