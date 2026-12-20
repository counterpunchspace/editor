import * as Y from '../js/rust-yrs';
import { CloudAdapter } from '../js/cloud-adapter';
import { PatchSyncEngine, jsonByteLength } from '../js/patch-sync-engine';
import { CloudDocumentSet } from '../js/filesystem-plugins/cloud-document-set';

describe('Cycle 38 Wave 1 — Collab, Batching & Serialization Purge', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('CT-153: non-framed _completeSyncPageUpdates advances _appliedLogId after bridge apply and BEFORE worker reseed fails', () => {
        const adapter = Object.create(CloudAdapter.prototype);
        adapter._documentId = 'font-core';
        adapter._bridge = {};
        adapter._partedInbound = {
            takeAll: () => null,
            earliestHeldLogId: () => null
        };
        adapter._appliedLogId = 0;
        adapter._pendingWorkerReseed = false;
        adapter._workerRebaselineState = {
            kind: 'idle',
            syncGeneration: 0,
            needsVisibleRebaseline: false
        };
        const callOrder = [];
        adapter._applyServerStateToBridge = jest.fn(() => {
            callOrder.push('bridge');
            return true;
        });
        adapter._advanceAppliedLogIdFromPage = jest.fn(() => {
            callOrder.push('cursor');
        });
        adapter._scheduleWorkerBridgeSyncAfterServerState = jest.fn(() => {
            callOrder.push('reseed');
            return false;
        });
        adapter._markInitialServerStateApplied = jest.fn();
        adapter._finishInitialSyncAfterPages = jest.fn();

        adapter._completeSyncPageUpdates([new Uint8Array([1, 2])], {
            framed: false,
            throughLogId: 77,
            hasMore: false,
            pageMsg: { throughLogId: 77 }
        });
        expect(callOrder).toEqual(['bridge', 'cursor', 'reseed']);
        expect(adapter._finishInitialSyncAfterPages).not.toHaveBeenCalled();
    });

    test('CT-154: runWithBatchedRemoteAfterSync queues _yjsWorkerCallback calls and flushes with synthetic uiBatch when count > 1', () => {
        const engine = new PatchSyncEngine();
        try {
            const received = [];
            engine.setYjsWorkerCallback((update, entries, docId, opts) => {
                received.push({ docId, opts });
            });

            const src1 = new Y.Doc();
            src1.getMap('font').set('note', 'one');
            const u1 = Y.encodeStateAsUpdate(src1);
            src1.destroy();

            const src2 = new Y.Doc();
            src2.getMap('deps').set('a', []);
            const u2 = Y.encodeStateAsUpdate(src2);
            src2.destroy();

            let countDuringBatch = -1;
            engine.runWithBatchedRemoteAfterSync(() => {
                engine.applyRemoteUpdate(
                    u1,
                    [{ path: 'note', op: 'replace', windowId: 'linked-1' }],
                    undefined,
                    'font-core'
                );
                engine.applyRemoteUpdate(
                    u2,
                    [{ path: 'fontDeps', op: 'replace', windowId: 'linked-1' }],
                    undefined,
                    'font-deps'
                );
                countDuringBatch = received.length;
            });

            // Callbacks were queued during the batch and flushed together in finally
            expect(countDuringBatch).toBe(0);
            expect(received).toHaveLength(2);
            expect(received[0].docId).toBe('font-core');
            expect(received[1].docId).toBe('font-deps');
            expect(received[0].opts.origin).toBe('remote');
            expect(received[0].opts.uiBatch).toMatchObject({
                index: 0,
                count: 2
            });
            expect(received[1].opts.uiBatch).toMatchObject({
                id: received[0].opts.uiBatch.id,
                index: 1,
                count: 2
            });
        } finally {
            engine.destroy();
        }
    });

    test('CT-156: jsonByteLength matches TextEncoder(JSON.stringify(v)).byteLength without JSON.stringify', () => {
        const enc = new TextEncoder();
        const samples = [
            null,
            true,
            false,
            0,
            -42.5,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            '',
            'hello',
            'quote"slash\\newline\ntab\tctrl\u0007',
            'café — 日本語 😀',
            '\uD800',
            '\uDC00',
            [],
            [1, 'a', undefined, null, { x: 1, y: undefined }],
            { a: 1, b: ['x', 'y'], nested: { emoji: '🚀', fn: () => {} } },
            { toJSON: () => ({ serialized: true }) }
        ];
        const stringifySpy = jest.spyOn(JSON, 'stringify');
        const actuals = samples.map((v) => jsonByteLength(v));
        expect(stringifySpy).not.toHaveBeenCalled();
        stringifySpy.mockRestore();

        samples.forEach((v, i) => {
            const expected = enc.encode(JSON.stringify(v) ?? '').byteLength;
            expect(actuals[i]).toBe(expected);
        });
        expect(jsonByteLength(undefined)).toBe(0);
    });

    test('CT-156: _notifyWorkerDocumentReplace passes empty Uint8Array when lazyState is enabled', () => {
        const engine = new PatchSyncEngine();
        try {
            const encodeSpy = jest.spyOn(Y, 'encodeStateAsUpdate');
            const received = [];
            engine.setWorkerDocumentReplaceCallback(
                (docId, bytes) => {
                    received.push({ docId, len: bytes.byteLength });
                },
                { lazyState: true }
            );
            engine._notifyWorkerDocumentReplace(['font-core']);
            expect(encodeSpy).not.toHaveBeenCalled();
            expect(received).toEqual([{ docId: 'font-core', len: 0 }]);
        } finally {
            engine.destroy();
        }
    });

    test('CT-156: CloudDocumentSet.initFromFontJson clones without JSON.parse(JSON.stringify(...))', () => {
        const parseSpy = jest.spyOn(JSON, 'parse');
        const ds = new CloudDocumentSet();
        try {
            ds.initFromFontJson({
                upm: 1000,
                axes: [],
                masters: [{ id: 'M1', name: 'Regular', location: {} }],
                glyphs: []
            });
            expect(parseSpy).not.toHaveBeenCalled();
        } finally {
            ds.destroy();
        }
    });
});
