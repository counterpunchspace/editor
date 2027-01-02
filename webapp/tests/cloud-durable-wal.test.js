const {
    CloudDurableWal,
    walUpdateBytes
} = require('../js/cloud-durable-wal.ts');

function createIndexedDbMock(options = {}) {
    const records = new Map();
    const control = {
        failPuts: options.failPut === true ? Infinity : 0,
        errorName: options.errorName || 'UnknownError'
    };
    let failPut = false;
    const store = {
        put: jest.fn((value) => {
            if (!failPut) {
                records.set(value.key, value);
            }
        }),
        get: jest.fn((key) => {
            const request = {
                result: records.get(key),
                onerror: null
            };
            Object.defineProperty(request, 'onsuccess', {
                configurable: true,
                set(fn) {
                    this._onsuccess = fn;
                    if (typeof fn === 'function') {
                        fn();
                    }
                },
                get() {
                    return this._onsuccess;
                }
            });
            return request;
        }),
        delete: jest.fn((key) => {
            records.delete(key);
        }),
        getAll: jest.fn(() => {
            const request = {
                result: Array.from(records.values()),
                onerror: null
            };
            Object.defineProperty(request, 'onsuccess', {
                configurable: true,
                set(fn) {
                    this._onsuccess = fn;
                    if (typeof fn === 'function') {
                        fn();
                    }
                },
                get() {
                    return this._onsuccess;
                }
            });
            return request;
        })
    };
    const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore: jest.fn(() => store),
        transaction: jest.fn((_store, mode) => {
            failPut = mode === 'readwrite' && control.failPuts > 0;
            if (failPut) {
                control.failPuts -= 1;
            }
            const error = new Error('write failed');
            error.name = control.errorName;
            const transaction = {
                objectStore: () => store,
                onerror: null,
                onabort: null,
                error: failPut ? error : null
            };
            Object.defineProperty(transaction, 'oncomplete', {
                configurable: true,
                set(fn) {
                    this._oncomplete = fn;
                    if (typeof fn === 'function' && !failPut) {
                        fn();
                    }
                },
                get() {
                    return this._oncomplete;
                }
            });
            if (failPut) {
                queueMicrotask(() => {
                    transaction.onerror?.(transaction.error);
                });
            }
            return transaction;
        }),
        close: jest.fn()
    };
    return {
        records,
        control,
        open: jest.fn(() => {
            const request = {
                result: db,
                onerror: null
            };
            Object.defineProperty(request, 'onsuccess', {
                configurable: true,
                set(fn) {
                    this._onsuccess = fn;
                    if (typeof fn === 'function') {
                        fn();
                    }
                },
                get() {
                    return this._onsuccess;
                }
            });
            Object.defineProperty(request, 'onupgradeneeded', {
                configurable: true,
                set() {},
                get() {
                    return null;
                }
            });
            return request;
        })
    };
}

function sampleRecord(clientTransactionId = 'txn-1') {
    return {
        assetId: 'asset-1',
        documentId: 'font-core',
        clientTransactionId,
        updateBytes: new Uint8Array([97]),
        collaborationMessage: {
            schemaVersion: 1,
            transactionId: clientTransactionId,
            localSequence: 1,
            roomSequence: null,
            baseRevision: null,
            changes: [],
            metadata: {
                editType: 'font',
                changedGlyphNames: [],
                changedLayerIds: [],
                workerReplayTargets: [],
                historyItemId: 'h1',
                historyAction: 'change',
                undoScope: 'font'
            },
            source: 'test',
            label: null,
            summary: '',
            windowId: 'w1',
            timestamp: 1
        },
        createdAt: 1,
        attempts: 0
    };
}

describe('CloudDurableWal', () => {
    const originalIndexedDb = global.indexedDB;

    afterEach(() => {
        global.indexedDB = originalIndexedDb;
    });

    test('refuses writes when IndexedDB is missing', async () => {
        delete global.indexedDB;
        const wal = new CloudDurableWal();
        const records = await wal.load('asset-1');
        expect(records).toEqual([]);
        expect(wal.health).toBe('unavailable');
        await expect(wal.append(sampleRecord())).rejects.toThrow(
            'Cloud write-ahead storage is unavailable'
        );
        wal.close();
    });

    test('verifies a persisted record before treating the WAL as ready', async () => {
        global.indexedDB = createIndexedDbMock();
        const wal = new CloudDurableWal();
        await wal.load('asset-1');
        await wal.append(sampleRecord());
        expect(wal.health).toBe('ready');
        expect(wal.pendingCount).toBe(1);
    });

    test('locks cloud editing when a persist cannot be verified', async () => {
        global.indexedDB = createIndexedDbMock({ failPut: true });
        const wal = new CloudDurableWal();
        await wal.load('asset-1');
        await expect(wal.append(sampleRecord())).rejects.toThrow();
        expect(wal.health).toBe('unavailable');
        wal.close();
    });

    test('retries a transient write failure without losing the row', async () => {
        const idb = createIndexedDbMock();
        global.indexedDB = idb;
        const wal = new CloudDurableWal();
        await wal.load('asset-1');
        idb.control.failPuts = 1;
        await wal.append(sampleRecord());
        expect(wal.health).toBe('ready');
        expect(idb.records.size).toBe(1);
    });

    test('keeps a refused row sendable and heals once IndexedDB writes again', async () => {
        // The IndexedDB mock reports errors via queueMicrotask.
        jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
        try {
            const idb = createIndexedDbMock();
            global.indexedDB = idb;
            const wal = new CloudDurableWal();
            await wal.load('asset-1');
            idb.control.failPuts = 3;
            const appending = wal.append(sampleRecord('txn-lost'));
            const settled = expect(appending).rejects.toThrow(
                'Cloud write-ahead storage is unavailable'
            );
            await jest.advanceTimersByTimeAsync(500);
            await settled;
            expect(wal.health).toBe('unavailable');
            expect(wal.recordsFor('font-core')).toHaveLength(1);
            expect(wal.pendingCount).toBe(1);
            expect(idb.records.size).toBe(0);

            await jest.advanceTimersByTimeAsync(1_000);
            expect(wal.health).toBe('ready');
            expect([...idb.records.keys()]).toEqual([
                'asset-1:font-core:txn-lost'
            ]);
        } finally {
            jest.useRealTimers();
        }
    });

    test('reports a full disk with a clear message and no retry storm', async () => {
        const idb = createIndexedDbMock({ errorName: 'QuotaExceededError' });
        global.indexedDB = idb;
        const wal = new CloudDurableWal();
        await wal.load('asset-1');
        idb.control.failPuts = 1;
        const error = await wal.append(sampleRecord()).catch((e) => e);
        expect(error.quotaExceeded).toBe(true);
        expect(error.message).toContain(
            'browser’s storage for the site is full'
        );
        expect(wal.health).toBe('unavailable');
        expect(await wal.recover()).toBe(true);
        expect(wal.health).toBe('ready');
        expect(idb.records.size).toBe(1);
        wal.close();
    });

    test('keeps records with the same transaction id on different documents', async () => {
        global.indexedDB = createIndexedDbMock();
        const wal = new CloudDurableWal();
        await wal.load('asset-1');
        await wal.append(sampleRecord('shared-txn'));
        await wal.append({
            ...sampleRecord('shared-txn'),
            documentId: 'glyph:aaa',
            updateBytes: new Uint8Array([98])
        });
        expect(wal.pendingCount).toBe(2);
        expect(wal.recordsFor('font-core')).toHaveLength(1);
        expect(wal.recordsFor('glyph:aaa')).toHaveLength(1);
        await wal.acknowledgeMany('asset-1', 'font-core', ['shared-txn']);
        expect(wal.pendingCount).toBe(1);
        expect(wal.pendingCountFor('font-core')).toBe(0);
        expect(wal.pendingCountFor('glyph:aaa')).toBe(1);
        expect(wal.recordsFor('glyph:aaa')[0].clientTransactionId).toBe(
            'shared-txn'
        );
    });

    test('notifies listeners when a document row is stored or dropped', async () => {
        global.indexedDB = createIndexedDbMock();
        const wal = new CloudDurableWal();
        await wal.load('asset-1');
        const seen = [];
        const stop = wal.onChange(() => {
            seen.push(wal.pendingCountFor('font-core'));
        });
        await wal.append(sampleRecord('notify-txn'));
        await wal.acknowledgeMany('asset-1', 'font-core', ['notify-txn']);
        stop();
        await wal.append(sampleRecord('after-stop'));
        expect(seen).toEqual([1, 0]);
        expect(wal.pendingCountFor('font-core')).toBe(1);
    });

    test('1k append throughput stays interactive', async () => {
        global.indexedDB = createIndexedDbMock();
        const wal = new CloudDurableWal();
        await wal.load('asset-1');
        const started = Date.now();
        for (let i = 0; i < 1000; i += 1) {
            await wal.append(sampleRecord(`txn-${i}`));
        }
        expect(Date.now() - started).toBeLessThan(5000);
        expect(wal.pendingCount).toBe(1000);
    });

    test('reloads copied update bytes from a fresh WAL instance', async () => {
        global.indexedDB = createIndexedDbMock();
        const writer = new CloudDurableWal();
        await writer.load('asset-1');
        const updateBytes = new Uint8Array([9, 8, 7, 6]);
        await writer.append({
            ...sampleRecord('reload-txn'),
            updateBytes,
            updateBase64: undefined
        });
        const reader = new CloudDurableWal();
        const loaded = await reader.load('asset-1');
        expect(Array.from(walUpdateBytes(loaded[0]))).toEqual([9, 8, 7, 6]);
    });

    test('decodes legacy ArrayBuffer records after reload', async () => {
        const mock = createIndexedDbMock();
        global.indexedDB = mock;
        const writer = new CloudDurableWal();
        await writer.load('asset-1');
        const bytes = new Uint8Array([1, 2, 3, 4]);
        await writer.append({
            ...sampleRecord('legacy-txn'),
            updateBytes: bytes,
            updateBase64: undefined
        });
        const stored = mock.records.get('asset-1:font-core:legacy-txn');
        stored.updateBytes = bytes.buffer;
        const reader = new CloudDurableWal();
        const loaded = await reader.load('asset-1');
        expect(Array.from(walUpdateBytes(loaded[0]))).toEqual([1, 2, 3, 4]);
    });
});

test('orders replayableRecords by dependsOn', async () => {
    global.indexedDB = createIndexedDbMock();
    const wal = new CloudDurableWal();
    await wal.load('asset-1');
    await wal.append({
        ...sampleRecord('core-rev'),
        dependsOn: ['glyph-a'],
        updateBytes: new Uint8Array([2])
    });
    await wal.append({
        ...sampleRecord('glyph-a'),
        documentId: 'glyph:a',
        updateBytes: new Uint8Array([1])
    });
    const ordered = wal.replayableRecords().map((r) => r.clientTransactionId);
    expect(ordered.indexOf('glyph-a')).toBeLessThan(
        ordered.indexOf('core-rev')
    );
});

test('rejects byte-less appends', async () => {
    global.indexedDB = createIndexedDbMock();
    const wal = new CloudDurableWal();
    await wal.load('asset-1');
    await expect(
        wal.append({
            ...sampleRecord('empty'),
            updateBytes: new Uint8Array()
        })
    ).rejects.toThrow(/update bytes/i);
});

test('acknowledgeMany prevents late append from resurrecting an acked row', async () => {
    global.indexedDB = createIndexedDbMock();
    const wal = new CloudDurableWal();
    await wal.load('asset-1');
    const rec = sampleRecord('ws-acked-tx');
    wal.holdStaged(rec);
    await wal.acknowledgeMany(rec.assetId, rec.documentId, [
        rec.clientTransactionId
    ]);
    expect(wal.isAcknowledged(rec)).toBe(true);
    expect(wal.isHeldStaged(rec)).toBe(false);
    await wal.append(rec);
    expect(wal.pendingCount).toBe(0);
    expect(wal.recordsFor(rec.documentId)).toHaveLength(0);
    wal.close();
});

test('acknowledge drops in-memory-only unpersisted row even when IDB is unavailable', async () => {
    global.indexedDB = undefined;
    const wal = new CloudDurableWal();
    const rec = sampleRecord('mem-only-tx');
    await expect(wal.append(rec)).rejects.toThrow();
    expect(wal.pendingCount).toBe(1);
    expect(wal.health).toBe('unavailable');
    wal.holdStaged(rec);
    await expect(wal.acknowledge(rec)).resolves.toBeUndefined();
    expect(wal.pendingCount).toBe(0);
    expect(wal.isHeldStaged(rec)).toBe(false);
    wal.close();
});

test('_markPersisted only clears keys actually written and preserves concurrent failures', async () => {
    global.indexedDB = createIndexedDbMock();
    const wal = new CloudDurableWal();
    await wal.load('asset-1');
    const rec1 = sampleRecord('tx-1');
    const rec2 = sampleRecord('tx-2');
    // Seed both into _unpersisted; mark only tx-1 as persisted.
    wal._records.set(`asset-1:font-core:tx-1`, rec1);
    wal._records.set(`asset-1:font-core:tx-2`, rec2);
    wal._unpersisted.add(`asset-1:font-core:tx-1`);
    wal._unpersisted.add(`asset-1:font-core:tx-2`);
    wal._unavailableState();
    wal._markPersisted([`asset-1:font-core:tx-1`]);
    expect(wal._unpersisted.has(`asset-1:font-core:tx-1`)).toBe(false);
    expect(wal._unpersisted.has(`asset-1:font-core:tx-2`)).toBe(true);
    expect(wal.health).toBe('unavailable');
    wal._markPersisted([`asset-1:font-core:tx-2`]);
    expect(wal._unpersisted.size).toBe(0);
    expect(wal.health).toBe('ready');
    wal.close();
});

test('acknowledge retires in-memory row and unblocks dependsOn even when IDB delete fails', async () => {
    const idb = createIndexedDbMock();
    global.indexedDB = idb;
    const wal = new CloudDurableWal();
    await wal.load('asset-1');
    const glyphRec = {
        ...sampleRecord('glyph-tx'),
        documentId: 'glyph:a'
    };
    const coreRec = {
        ...sampleRecord('core-tx'),
        documentId: 'font-core',
        dependsOn: ['glyph-tx']
    };
    await wal.append(glyphRec);
    await wal.append(coreRec);
    expect(wal.hasPendingDependencies('font-core', 'core-tx')).toBe(true);

    // Fail both IDB delete attempts; in-memory state must still retire glyph-tx.
    idb.control.failPuts = 2;
    await expect(wal.acknowledge(glyphRec)).rejects.toThrow();
    expect(wal.pendingCountFor('glyph:a')).toBe(0);
    expect(wal.hasPendingDependencies('font-core', 'core-tx')).toBe(false);
    expect(wal._pendingDeletes.size).toBe(1);

    // Recovery deletes the leftover IDB row.
    await expect(wal.recover()).resolves.toBe(true);
    expect(wal._pendingDeletes.size).toBe(0);
    expect(idb.records.has('asset-1:glyph:a:glyph-tx')).toBe(false);
    wal.close();
});

test('load does not resurrect acknowledged rows and preserves concurrent appends', async () => {
    const idb = createIndexedDbMock();
    global.indexedDB = idb;
    const wal = new CloudDurableWal();
    await wal.load('asset-1');
    const acked = sampleRecord('tx-acked');
    const concurrent = sampleRecord('tx-concurrent');
    await wal.append(acked);
    // Simulate a retry load() whose getAll snapshot saw tx-acked before it was
    // acknowledged and missed tx-concurrent appended concurrently.
    const realEnsureDb = wal._ensureDb.bind(wal);
    let releaseLoad;
    jest.spyOn(wal, '_ensureDb').mockImplementationOnce(async () => {
        const db = await realEnsureDb();
        const origTx = db.transaction.bind(db);
        return {
            transaction: (store, mode) => {
                const tx = origTx(store, mode);
                const origStore = tx.objectStore.bind(tx);
                return {
                    objectStore: (name) => {
                        const s = origStore(name);
                        const origGetAll = s.getAll.bind(s);
                        return {
                            getAll: () => {
                                const req = origGetAll();
                                const wrapped = {};
                                req.onsuccess = () => {
                                    wrapped.result = req.result;
                                    releaseLoad = () => wrapped.onsuccess?.();
                                };
                                req.onerror = () => {
                                    wrapped.error = req.error;
                                    wrapped.onerror?.();
                                };
                                return wrapped;
                            }
                        };
                    }
                };
            }
        };
    });

    const loadPromise = wal.load('asset-1');
    await new Promise((r) => setTimeout(r, 10));
    await wal.acknowledge(acked);
    await wal.append(concurrent);
    releaseLoad();
    await loadPromise;

    expect(wal.recordsFor().map((r) => r.clientTransactionId)).toEqual([
        'tx-concurrent'
    ]);
    wal.close();
});

test('append deletes ride-along unpersisted row from IDB if acknowledged while write is in flight', async () => {
    const idb = createIndexedDbMock();
    global.indexedDB = idb;
    const wal = new CloudDurableWal();
    await wal.load('asset-1');

    const recA = sampleRecord('tx-a');
    const recB = sampleRecord('tx-b');

    // Fail all 3 attempts for recA so it stays in _unpersisted.
    idb.control.failPuts = 3;
    await expect(wal.append(recA)).rejects.toThrow();
    expect(wal._unpersisted.has('asset-1:font-core:tx-a')).toBe(true);
    expect(idb.records.has('asset-1:font-core:tx-a')).toBe(false);

    // Intercept _putRowsWithRetry during append(recB) so recA is acknowledged
    // while [recB, recA] are being written to IDB.
    const realPut = wal._putRowsWithRetry.bind(wal);
    let releasePut;
    const putBlocked = new Promise((resolve) => {
        releasePut = resolve;
    });
    jest.spyOn(wal, '_putRowsWithRetry').mockImplementationOnce(
        async (rows) => {
            await realPut(rows);
            await putBlocked;
        }
    );

    const appendB = wal.append(recB);
    await new Promise((r) => setTimeout(r, 10));
    await wal.acknowledge(recA);
    releasePut();
    await appendB;

    expect(idb.records.has('asset-1:font-core:tx-a')).toBe(false);
    expect(idb.records.has('asset-1:font-core:tx-b')).toBe(true);

    const walReloaded = new CloudDurableWal();
    const reloaded = await walReloaded.load('asset-1');
    expect(reloaded.map((r) => r.clientTransactionId)).toEqual(['tx-b']);
    wal.close();
    walReloaded.close();
});

test('recover deletes unpersisted row from IDB if acknowledged mid-write and queues _pendingDeletes on delete failure', async () => {
    const idb = createIndexedDbMock();
    global.indexedDB = idb;
    const wal = new CloudDurableWal();
    await wal.load('asset-1');

    const recA = sampleRecord('tx-recover-a');
    idb.control.failPuts = 3;
    await expect(wal.append(recA)).rejects.toThrow();
    expect(wal._unpersisted.has('asset-1:font-core:tx-recover-a')).toBe(true);

    const realPut = wal._putRowsWithRetry.bind(wal);
    let releasePut;
    const putBlocked = new Promise((resolve) => {
        releasePut = resolve;
    });
    jest.spyOn(wal, '_putRowsWithRetry').mockImplementationOnce(
        async (rows) => {
            await realPut(rows);
            await putBlocked;
        }
    );

    const recoverPromise = wal.recover();
    await new Promise((r) => setTimeout(r, 10));
    await wal.acknowledge(recA);
    // Fail the post-ack cleanup delete so it must fall back to _pendingDeletes.
    idb.control.failPuts = 2;
    releasePut();
    await expect(recoverPromise).resolves.toBe(false);
    expect(wal.health).toBe('unavailable');

    expect(wal._pendingDeletes.has('asset-1:font-core:tx-recover-a')).toBe(
        true
    );
    // Subsequent recover flushes _pendingDeletes and removes the stranded row.
    await expect(wal.recover()).resolves.toBe(true);
    expect(wal._pendingDeletes.size).toBe(0);
    expect(idb.records.has('asset-1:font-core:tx-recover-a')).toBe(false);
    wal.close();
});

test('FG-3: WalLifecycleState stays closed across _ensureDb, load catch, append, and acknowledgeMany', async () => {
    const idb = createIndexedDbMock();
    globalThis.indexedDB = idb;
    const wal = new CloudDurableWal();
    expect(wal.lifecycleState).toEqual({ kind: 'initializing', loaded: false });

    await wal.load('asset-fg3');
    expect(wal.lifecycleState).toEqual({ kind: 'ready', loaded: true });
    expect(wal.health).toBe('ready');
    expect(wal.isLoaded).toBe(true);

    const onChange = jest.fn();
    wal.onChange(onChange);
    wal.close();
    expect(wal.lifecycleState).toEqual({ kind: 'closed', loaded: true });
    expect(wal.health).toBe('unavailable');

    // Direct _ensureDb() after close() rejects immediately.
    await expect(wal._ensureDb()).rejects.toThrow('Cloud WAL is closed');

    // Late append() after close() persists via short-lived handle without leaving closed state.
    const rec = {
        assetId: 'asset-fg3',
        documentId: 'font-core',
        clientTransactionId: 'tx-after-close',
        updateBytes: new Uint8Array([1, 2, 3]),
        createdAt: 100,
        attempts: 0
    };
    await wal.append(rec);
    expect(wal.lifecycleState.kind).toBe('closed');
    expect(idb.records.has('asset-fg3:font-core:tx-after-close')).toBe(true);
    expect(onChange).not.toHaveBeenCalled();

    // Late acknowledgeMany() after close() deletes without leaving closed state.
    await wal.acknowledgeMany('asset-fg3', 'font-core', ['tx-after-close']);
    expect(wal.lifecycleState.kind).toBe('closed');
    expect(idb.records.has('asset-fg3:font-core:tx-after-close')).toBe(false);
    expect(onChange).not.toHaveBeenCalled();

    // load() after close() returns [] and never overwrites closed state.
    await expect(wal.load('asset-fg3')).resolves.toEqual([]);
    expect(wal.lifecycleState.kind).toBe('closed');
});

test('FG-1: zero-IDB-op acknowledgeMany does not flip unavailable WAL to ready, while real IDB delete does (CT-107)', async () => {
    const idb = createIndexedDbMock();
    globalThis.indexedDB = idb;
    const wal = new CloudDurableWal();
    await wal.load('asset-fg1');

    // Simulate IDB failure during append -> row stays unpersisted, health = unavailable.
    idb.control.failPuts = 10;
    const unpersistedRec = {
        assetId: 'asset-fg1',
        documentId: 'font-core',
        clientTransactionId: 'tx-unpersisted',
        updateBytes: new Uint8Array([9, 8, 7]),
        createdAt: 100,
        attempts: 0
    };
    await expect(wal.append(unpersistedRec)).rejects.toThrow();
    expect(wal.health).toBe('unavailable');

    // Acknowledging only the unpersisted row runs zero IDB ops -> must stay unavailable.
    await wal.acknowledgeMany('asset-fg1', 'font-core', ['tx-unpersisted']);
    expect(wal.health).toBe('unavailable');

    // Restore IDB, recover, append a real persisted row, then test real IDB delete restores ready (CT-107).
    idb.control.failPuts = 0;
    await wal.recover();
    expect(wal.health).toBe('ready');

    const persistedRec = {
        assetId: 'asset-fg1',
        documentId: 'font-core',
        clientTransactionId: 'tx-persisted',
        updateBytes: new Uint8Array([4, 5, 6]),
        createdAt: 200,
        attempts: 0
    };
    await wal.append(persistedRec);
    wal._unavailableState();
    await wal.acknowledgeMany('asset-fg1', 'font-core', ['tx-persisted']);
    expect(wal.health).toBe('ready');

    wal.close();
});

test('CL-1: acknowledgeMany deletes previously persisted IDB row even after failed same-key overwrite', async () => {
    const idb = createIndexedDbMock();
    globalThis.indexedDB = idb;
    const wal = new CloudDurableWal();
    await wal.load('asset-cl1');

    const key = 'asset-cl1:font-core:tx-overwrite';
    const first = {
        ...sampleRecord('tx-overwrite'),
        assetId: 'asset-cl1',
        updateBytes: new Uint8Array([1, 2, 3])
    };
    const second = {
        ...sampleRecord('tx-overwrite'),
        assetId: 'asset-cl1',
        updateBytes: new Uint8Array([4, 5, 6])
    };

    await wal.append(first);
    expect(idb.records.has(key)).toBe(true);

    // Subsequent same-key overwrite fails in IDB, marking the key unpersisted
    // while the earlier version remains stored in IndexedDB.
    idb.control.failPuts = 3;
    await expect(wal.append(second)).rejects.toThrow();
    expect(wal._unpersisted.has(key)).toBe(true);
    expect(idb.records.has(key)).toBe(true);

    idb.control.failPuts = 0;
    await wal.acknowledge(second);
    expect(idb.records.has(key)).toBe(false);

    const reloaded = new CloudDurableWal();
    expect(await reloaded.load('asset-cl1')).toEqual([]);
    reloaded.close();
    wal.close();
});

test('CL-1: acknowledgeMany deletes previously persisted IDB row re-marked unpersisted by out-of-order append (CT-268)', async () => {
    const idb = createIndexedDbMock();
    globalThis.indexedDB = idb;
    const wal = new CloudDurableWal();
    await wal.load('asset-cl1-ooo');

    const key = 'asset-cl1-ooo:font-core:tx-ooo';
    const first = {
        ...sampleRecord('tx-ooo'),
        assetId: 'asset-cl1-ooo',
        updateBytes: new Uint8Array([1, 1, 1])
    };
    const second = {
        ...sampleRecord('tx-ooo'),
        assetId: 'asset-cl1-ooo',
        updateBytes: new Uint8Array([2, 2, 2])
    };

    let releaseFirst;
    const firstBlocked = new Promise((resolve) => {
        releaseFirst = resolve;
    });
    const realPut = wal._putRowsWithRetry.bind(wal);
    let callCount = 0;
    wal._putRowsWithRetry = jest.fn(async (rows, attempts) => {
        callCount += 1;
        if (callCount === 1) {
            await firstBlocked;
        }
        return realPut(rows, attempts);
    });

    const firstPromise = wal.append(first);
    await wal.append(second);
    releaseFirst();
    await firstPromise;

    // Out-of-order first append triggered CT-268 supersede -> key is in
    // _unpersisted even though it exists in IndexedDB.
    expect(wal._unpersisted.has(key)).toBe(true);
    expect(idb.records.has(key)).toBe(true);

    await wal.acknowledge(second);
    expect(idb.records.has(key)).toBe(false);

    const reloaded = new CloudDurableWal();
    expect(await reloaded.load('asset-cl1-ooo')).toEqual([]);
    reloaded.close();
    wal.close();
});

test('CL-1: post-close acknowledgeMany deletes previously persisted IDB row even after failed same-key overwrite', async () => {
    const idb = createIndexedDbMock();
    globalThis.indexedDB = idb;
    const wal = new CloudDurableWal();
    await wal.load('asset-cl1-post-close');

    const key = 'asset-cl1-post-close:font-core:tx-post-close';
    const first = {
        ...sampleRecord('tx-post-close'),
        assetId: 'asset-cl1-post-close',
        updateBytes: new Uint8Array([1, 2, 3])
    };
    const second = {
        ...sampleRecord('tx-post-close'),
        assetId: 'asset-cl1-post-close',
        updateBytes: new Uint8Array([4, 5, 6])
    };

    await wal.append(first);
    expect(idb.records.has(key)).toBe(true);

    // Subsequent same-key overwrite fails in IDB, leaving the key in both
    // _unpersisted and IndexedDB.
    idb.control.failPuts = 3;
    await expect(wal.append(second)).rejects.toThrow();
    expect(wal._unpersisted.has(key)).toBe(true);
    expect(idb.records.has(key)).toBe(true);

    idb.control.failPuts = 0;
    wal.close();

    // Late acknowledge after close() must still delete the persisted IDB row.
    await wal.acknowledge(second);
    expect(idb.records.has(key)).toBe(false);

    const reloaded = new CloudDurableWal();
    expect(await reloaded.load('asset-cl1-post-close')).toEqual([]);
    reloaded.close();
});

test('a page that is busy for longer than the open timeout still opens the database', async () => {
    const original = global.indexedDB;
    const db = { close: jest.fn() };
    const request = { result: db };
    global.indexedDB = { open: () => request };
    try {
        const wal = new CloudDurableWal();
        const opened = wal._ensureDb();
        // The page builds a large font.
        const busyUntil = Date.now() + 1700;
        while (Date.now() < busyUntil);
        // After such a pause the page’s timers run first, then the answer.
        const { setImmediate } = require('timers');
        setImmediate(() => setImmediate(() => request.onsuccess()));
        await expect(opened).resolves.toBe(db);
        wal.close();
    } finally {
        global.indexedDB = original;
    }
});
