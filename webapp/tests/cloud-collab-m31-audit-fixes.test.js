/**
 * Mega-Round 31 Collab / Network / Storage / WAL / Live-Session / Client Persistence
 * audit tests (#1443.1 - #1443.8).
 */
import * as Y from 'yjs';
import { CloudAdapter } from '../js/cloud-adapter';
import { CloudLiveSession } from '../js/cloud-live-session';
import {
    assertAndAssembleContiguousTailFrames,
    assertContiguousTailFrames,
    CloudProtocolError
} from '../js/cloud-adapter-support';
import {
    applyUnsentRowsInOrder,
    classifyUnsentRow,
    unsentRowIsIntegrated
} from '../js/cloud-adapter-wal-restore';
import {
    assertUpdateIntegrates,
    ClockGapError
} from '../js/yjs-update-integrity';
import {
    computeSparseHydrationPartition,
    planCompileHydration
} from '../js/filesystem-plugins/cloud-font-deps';
import { DiskPlugin } from '../js/filesystem-plugins/plugins/disk-plugin';

function makeTailPayload(chunkIndex, totalChunks, txnId, blobBytes) {
    const txnBytes = new TextEncoder().encode(txnId);
    const out = new Uint8Array(12 + txnBytes.length + blobBytes.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, chunkIndex, false);
    view.setUint32(4, totalChunks, false);
    view.setUint32(8, txnBytes.length, false);
    out.set(txnBytes, 12);
    out.set(blobBytes, 12 + txnBytes.length);
    return out;
}

describe('Mega-Round 31 collab/storage audit fixes (#1443.1 - #1443.8)', () => {
    describe('#1443.1: waitUntilDurable resolves on terminal WebSocket close', () => {
        const OriginalWebSocket = globalThis.WebSocket;

        afterEach(() => {
            globalThis.WebSocket = OriginalWebSocket;
        });

        test('flushes durable waiters when ws.onclose hits a terminal close code', async () => {
            let lastWs = null;
            class FakeWebSocket {
                static OPEN = 1;
                static CLOSED = 3;
                readyState = 1;
                binaryType = 'blob';
                sent = [];
                constructor() {
                    lastWs = this;
                }
                send(data) {
                    this.sent.push(data);
                }
                close() {
                    this.readyState = 3;
                }
            }
            globalThis.WebSocket = FakeWebSocket;

            const fakeWal = {
                pendingCountFor: () => 1,
                onChange: () => () => {},
                replayableRecords: () => [],
                close: () => {}
            };
            const adapter = new CloudAdapter({
                assetId: 'asset-1',
                documentId: 'font-core',
                websiteBaseUrl: 'https://example.test',
                wal: fakeWal
            });

            await adapter._openWebSocket('tok', 'wss://rooms.example.test/r');
            expect(lastWs).not.toBeNull();

            const waiter = adapter.waitUntilDurable();
            let settled = false;
            void waiter.then(() => {
                settled = true;
            });
            await Promise.resolve();
            expect(settled).toBe(false);

            // Terminal close (4009 = upgrade-required) must resolve waitUntilDurable.
            lastWs.onclose({
                code: 4009,
                reason: 'upgrade-required',
                wasClean: true
            });

            await expect(waiter).resolves.toBeUndefined();
            expect(adapter.getAccessSnapshot().reconnectForbidden).toBe(true);
            adapter.disconnect();
        });
    });

    describe('#1443.2: session-ready barrier aborts cleanly on sign-out / access revocation', () => {
        test('markAccessRevoked wakes _waitForLiveTransportSynced and prevents degraded connected status', async () => {
            const statuses = [];
            const session = new CloudLiveSession({
                assetId: 'asset-revoked',
                websiteBaseUrl: 'https://example.test',
                token: 'tok',
                roomUrl: 'wss://rooms.example.test/r',
                bridge: {
                    onLocalUpdate: () => () => {},
                    layoutDocumentIds: () => []
                },
                readyBarrierTimeoutMs: 30_000,
                onConnectionStatus: (status, detail) => {
                    statuses.push({ status, detail });
                }
            });

            session._desiredDocumentIds.add('font-core');
            session._desiredDocumentIds.add('font-deps');

            const barrierPromise = session._runSessionReadyBarrier();
            // Revoke access immediately while waiting for transports.
            session.markAccessRevoked('Subscription lapsed');

            await expect(barrierPromise).resolves.toBeUndefined();
            expect(
                statuses.some(
                    (s) =>
                        s.status === 'connected' ||
                        /Degraded/.test(s.detail ?? '')
                )
            ).toBe(false);
            expect(session._degradedBarrierTimer).toBeNull();
            session.disconnect();
        });

        test('signed-out credential refresh wakes _waitForLiveTransportSynced and does not report connected', async () => {
            const statuses = [];
            const signOutErr = new Error('room-token request failed: 401');
            const session = new CloudLiveSession({
                assetId: 'asset-signedout',
                websiteBaseUrl: 'https://example.test',
                token: 'tok',
                roomUrl: 'wss://rooms.example.test/r',
                bridge: {
                    onLocalUpdate: () => () => {},
                    layoutDocumentIds: () => []
                },
                refreshCredentials: async () => {
                    throw signOutErr;
                },
                readyBarrierTimeoutMs: 30_000,
                onConnectionStatus: (status, detail) => {
                    statuses.push({ status, detail });
                }
            });

            session._desiredDocumentIds.add('font-core');
            const barrierPromise = session._runSessionReadyBarrier();

            await expect(
                session._refreshCredentialsOnce({ force: true })
            ).rejects.toThrow('room-token request failed: 401');

            await expect(barrierPromise).resolves.toBeUndefined();
            expect(statuses.some((s) => s.status === 'connected')).toBe(false);
            expect(session._degradedBarrierTimer).toBeNull();
            session.disconnect();
        });
    });

    describe('#1443.3: concurrent _connectDocument disconnects superseded adapter', () => {
        test('second _connectDocument supersedes first without leaking the earlier CloudAdapter', async () => {
            const created = [];
            const connectSpy = jest
                .spyOn(CloudAdapter.prototype, 'connectWithCredentials')
                .mockImplementation(function () {
                    let resolveConnect;
                    const promise = new Promise((resolve) => {
                        resolveConnect = resolve;
                    });
                    created.push({
                        adapter: this,
                        resolve: resolveConnect
                    });
                    return promise;
                });
            const disconnectSpy = jest.spyOn(
                CloudAdapter.prototype,
                'disconnect'
            );

            const session = new CloudLiveSession({
                assetId: 'asset-dup',
                websiteBaseUrl: 'https://example.test',
                token: 'tok',
                roomUrl: 'wss://rooms.example.test/r',
                bridge: {
                    onLocalUpdate: () => () => {},
                    layoutDocumentIds: () => []
                }
            });

            try {
                session._desiredDocumentIds.add('font-core');
                const p1 = session._connectDocument('font-core');
                const p2 = session._connectDocument('font-core');

                expect(created).toHaveLength(2);
                // First connecting adapter was disconnected immediately when superseded.
                expect(disconnectSpy).toHaveBeenCalledTimes(1);

                // Simulate both completing connect + connected status.
                created[1].adapter._setStatus('connected');
                created[1].resolve();
                await p2;
                created[0].adapter._setStatus('connected');
                created[0].resolve();
                await p1;

                expect(session._adapters.get('font-core')).toBe(
                    created[1].adapter
                );
                expect(created[0].adapter).not.toBe(
                    session._adapters.get('font-core')
                );
            } finally {
                session.disconnect();
                connectSpy.mockRestore();
                disconnectSpy.mockRestore();
            }
        });
    });

    describe('#1443.4: DiskPlugin.watch() generation guard prevents leaked FileSystemObserver', () => {
        const OriginalObserver = window.FileSystemObserver;

        afterEach(() => {
            window.FileSystemObserver = OriginalObserver;
        });

        test('disconnects stale observer when detachDocument runs while observe() is pending', async () => {
            const observers = [];
            class FakeFileSystemObserver {
                disconnected = false;
                constructor(cb) {
                    this.cb = cb;
                    observers.push(this);
                }
                observe() {
                    return new Promise((resolve) => {
                        this.resolveObserve = resolve;
                    });
                }
                disconnect() {
                    this.disconnected = true;
                }
            }
            window.FileSystemObserver = FakeFileSystemObserver;

            const plugin = new DiskPlugin();
            const fakeHandle = { kind: 'directory', name: 'font.ufo' };
            const docA = {
                id: 'a',
                name: 'font.ufo',
                kind: 'directory',
                handle: fakeHandle,
                parent: null
            };
            const events = [];
            const onDiskChanged = (e) => events.push(e.detail);
            window.addEventListener('diskFilesChanged', onDiskChanged);

            try {
                plugin.attachDocument(docA);
                expect(observers).toHaveLength(1);
                const firstObserver = observers[0];

                // Detach before observe() resolves.
                plugin.detachDocument();
                firstObserver.resolveObserve();
                await Promise.resolve();
                await Promise.resolve();

                expect(firstObserver.disconnected).toBe(true);
                // Even if the stale callback fires, it must be ignored.
                firstObserver.cb([{ relativePathComponents: ['a.glif'] }]);
                expect(events).toHaveLength(0);
            } finally {
                window.removeEventListener('diskFilesChanged', onDiskChanged);
            }
        });
    });

    describe('#1443.5: cloud-font-deps direct edge traversal and single-pass inversion', () => {
        test('computeSparseHydrationPartition and planCompileHydration match expected working/hidden sets', () => {
            const edges = {
                // adieresis uses a (component) and dieresiscomb (component)
                'adieresis': { a: 'component', dieresiscomb: 'component' },
                // a.wide inherits sidebearings from a (metrics-key) and uses a.part (component)
                'a.wide': { 'a': 'metrics-key', 'a.part': 'component' },
                // a.wide.acute is a composite of a.wide and acutecomb
                'a.wide.acute': {
                    'a.wide': 'component',
                    'acutecomb': 'component'
                },
                // a inherits sidebearings from n (metrics-key); n inherits from o (metrics-key)
                'a': { n: 'metrics-key' },
                'n': { o: 'metrics-key' }
            };
            const catalog = [
                { glyphId: 'a', name: 'a' },
                { glyphId: 'adieresis', name: 'adieresis' },
                { glyphId: 'dieresiscomb', name: 'dieresiscomb' },
                { glyphId: 'a.wide', name: 'a.wide' },
                { glyphId: 'a.part', name: 'a.part' },
                { glyphId: 'a.wide.acute', name: 'a.wide.acute' },
                { glyphId: 'acutecomb', name: 'acutecomb' },
                { glyphId: 'n', name: 'n' },
                { glyphId: 'o', name: 'o' }
            ];

            const partition = computeSparseHydrationPartition({
                seedIds: ['a'],
                edges,
                catalog
            });
            expect(new Set(partition.workingIds)).toEqual(
                new Set(['a', 'adieresis', 'dieresiscomb'])
            );
            expect(new Set(partition.hiddenIds)).toEqual(
                new Set([
                    'n',
                    'o',
                    'a.wide',
                    'a.part',
                    'a.wide.acute',
                    'acutecomb'
                ])
            );

            const compilePlan = planCompileHydration({
                seedIds: ['adieresis'],
                catalogIds: catalog.map((c) => c.glyphId),
                edges,
                catalog
            });
            expect(compilePlan.workingIds).toEqual(['adieresis']);
            expect(new Set(compilePlan.hiddenIds)).toEqual(
                new Set(['a', 'dieresiscomb', 'n', 'o'])
            );
        });
    });

    describe('#1443.6: yjs-update-integrity zero-alloc dep check & WAL restore single-decode', () => {
        test('preserves causal-gap rejection (PM-116) and skips integrated rows without state-vector encode', () => {
            const author = new Y.Doc();
            const updates = [];
            author.on('update', (u) => updates.push(u));

            const m = author.getMap('glyph');
            author.transact(() => m.set('name', 'A'));
            author.transact(() => m.set('width', 600));
            author.transact(() => m.set('width', 650));

            const receiver = new Y.Doc();
            Y.applyUpdate(receiver, updates[0]);

            // Update 2 depends on update 1 -> must report ClockGapError / waiting.
            expect(() =>
                assertUpdateIntegrates(receiver, updates[2], 'glyph:g1')
            ).toThrow(ClockGapError);
            const waiting = classifyUnsentRow(receiver, updates[2], 'glyph:g1');
            expect(waiting.verdict).toBe('waiting');
            expect(waiting.gap).toBeInstanceOf(ClockGapError);

            // Update 0 is already integrated; update 1 is applicable.
            expect(unsentRowIsIntegrated(receiver, updates[0])).toBe(true);
            expect(unsentRowIsIntegrated(receiver, updates[1])).toBe(false);

            const encodeSpy = jest.spyOn(Y, 'encodeStateVector');
            try {
                const res = applyUnsentRowsInOrder(updates, {
                    documentId: 'glyph:g1',
                    doc: () => receiver,
                    update: (u) => u,
                    apply: (_row, u) => Y.applyUpdate(receiver, u)
                });
                expect(res.skipped).toEqual([updates[0]]);
                expect(res.applied).toEqual([updates[1], updates[2]]);
                expect(res.waiting).toEqual([]);
                expect(encodeSpy).not.toHaveBeenCalled();
            } finally {
                encodeSpy.mockRestore();
                author.destroy();
                receiver.destroy();
            }
        });
    });

    describe('#1443.7: deduplicated assertContiguousTailFrames preserves CT-91/CT-115/CT-130 semantics', () => {
        test('accepts contiguous chunked frames and rejects gaps, missing chunks, and optional payloads', () => {
            const p0 = makeTailPayload(0, 2, 'tx1', new Uint8Array([1, 2]));
            const p1 = makeTailPayload(1, 2, 'tx1', new Uint8Array([3, 4]));
            const frames = [
                { type: 2, logId: 1, payload: p0 },
                { type: 2, logId: 2, payload: p1 }
            ];
            expect(() =>
                assertContiguousTailFrames('font-core', frames, 0, 2)
            ).not.toThrow();
            expect(
                assertAndAssembleContiguousTailFrames('font-core', frames, 0, 2)
            ).toEqual([new Uint8Array([1, 2, 3, 4])]);

            // Optional payload still accepted by assertContiguousTailFrames.
            expect(() =>
                assertContiguousTailFrames(
                    'font-core',
                    [{ type: 2, logId: 1 }],
                    0,
                    1
                )
            ).not.toThrow();

            // Missing chunk throws CloudProtocolError in both.
            expect(() =>
                assertContiguousTailFrames('font-core', [frames[0]], 0, 1)
            ).toThrow(CloudProtocolError);
            expect(() =>
                assertAndAssembleContiguousTailFrames(
                    'font-core',
                    [frames[0]],
                    0,
                    1
                )
            ).toThrow(CloudProtocolError);
        });
    });

    describe('#1443.8: blobQueue non-Blob error containment & _requestGlyphRevisions send-throw recovery', () => {
        const OriginalWebSocket = globalThis.WebSocket;

        afterEach(() => {
            globalThis.WebSocket = OriginalWebSocket;
        });

        test('_requestGlyphRevisions resets _glyphRevisionRequestInFlight when ws.send throws', () => {
            const adapter = new CloudAdapter({
                assetId: 'asset-rev',
                documentId: 'font-core',
                websiteBaseUrl: 'https://example.test'
            });
            adapter._ws = {
                readyState: 1,
                send: () => {
                    throw new Error('socket closing');
                }
            };
            const warnSpy = jest
                .spyOn(console, 'warn')
                .mockImplementation(() => {});
            try {
                expect(() => adapter._requestGlyphRevisions()).not.toThrow();
                expect(adapter._glyphRevisionRequestInFlight).toBe(false);
            } finally {
                warnSpy.mockRestore();
                adapter._ws = null;
                adapter.disconnect();
            }
        });

        test('non-Blob frame queued behind Blob catches synchronous errors via _failDocument', async () => {
            let lastWs = null;
            class FakeWebSocket {
                static OPEN = 1;
                readyState = 1;
                binaryType = 'blob';
                constructor() {
                    lastWs = this;
                }
                send() {}
                close() {}
            }
            globalThis.WebSocket = FakeWebSocket;

            const adapter = new CloudAdapter({
                assetId: 'asset-blob',
                documentId: 'font-core',
                websiteBaseUrl: 'https://example.test'
            });
            await adapter._openWebSocket('tok', 'wss://rooms.example.test/r');

            const failSpy = jest
                .spyOn(adapter, '_failDocument')
                .mockImplementation(() => {});
            const handleSpy = jest
                .spyOn(adapter, '_handleMessage')
                .mockImplementation(() => {
                    throw new Error('boom in text handler');
                });

            try {
                const fakeBlob = new Blob([new Uint8Array(0)]);
                // jsdom's Blob may lack arrayBuffer(); ensure it resolves asynchronously.
                fakeBlob.arrayBuffer = () =>
                    Promise.resolve(new ArrayBuffer(0));

                lastWs.onmessage({ data: fakeBlob });
                lastWs.onmessage({ data: '{"type":"pong"}' });

                await new Promise((r) => setTimeout(r, 20));
                expect(failSpy).toHaveBeenCalledWith(
                    expect.objectContaining({
                        message: 'boom in text handler'
                    }),
                    'protocol-error'
                );
            } finally {
                handleSpy.mockRestore();
                failSpy.mockRestore();
                adapter.disconnect();
            }
        });
    });
});
