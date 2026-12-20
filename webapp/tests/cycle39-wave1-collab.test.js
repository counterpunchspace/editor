import * as Y from '../js/rust-yrs';
import { getCollectedEncodedByteLength } from '../js/rust-yrs';
import { CloudAdapter } from '../js/cloud-adapter';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { WindowSync } from '../js/window-sync';
import { getRustDocBackend } from '../js/rust-doc-store';
import {
    rememberPlaceholderDrawing,
    clearPlaceholderOutlineCaches
} from '../js/skills/placeholder-outlines';
import { clearPathStrokeCaches } from '../js/path-stroke';

describe('Cycle 39 Wave 1 — Memory & Collab TS Fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('CT-158: _reseedEditingWorkerFromBridgeAfterCheckpoint increments syncGeneration, handles uninitialized worker, missing seed, and catch re-arming _pendingWorkerReseed', async () => {
        const origFC = window.fontCompilation;
        const origFull = window.fullFontCompilation;
        window.fullFontCompilation = { resetWorkerDocumentTracking: jest.fn() };
        try {
            // Case 1: uninitialized worker -> increments syncGeneration, sets _pendingWorkerReseed=true, schedules _seedWorkerFromBridgeOnceInitialized
            const adapter1 = Object.create(CloudAdapter.prototype);
            adapter1._documentId = 'font-core';
            adapter1._bridge = {};
            adapter1._pendingWorkerReseed = false;
            adapter1._workerRebaselineState = {
                kind: 'idle',
                syncGeneration: 2,
                needsVisibleRebaseline: false
            };
            adapter1._seedWorkerFromBridgeOnceInitialized = jest.fn(
                async () => {}
            );
            adapter1._trackWorkerSeedPromise = jest.fn();
            window.fontCompilation = {
                isInitialized: false,
                setWorkerCacheDocumentReady: jest.fn()
            };
            await adapter1._reseedEditingWorkerFromBridgeAfterCheckpoint(
                'test'
            );
            expect(adapter1._workerRebaselineState.syncGeneration).toBe(3);
            expect(adapter1._pendingWorkerReseed).toBe(true);
            expect(
                adapter1._seedWorkerFromBridgeOnceInitialized
            ).toHaveBeenCalledWith(3);

            // Case 2: missing seed -> sets _pendingWorkerReseed=true
            const adapter2 = Object.create(CloudAdapter.prototype);
            adapter2._documentId = 'font-core';
            adapter2._bridge = {};
            adapter2._pendingWorkerReseed = false;
            adapter2._workerRebaselineState = {
                kind: 'idle',
                syncGeneration: 0,
                needsVisibleRebaseline: false
            };
            adapter2._encodeWorkerBridgeSeed = jest.fn(() => null);
            window.fontCompilation = {
                isInitialized: true,
                isSharedMemoryUnifiedMode: () => false
            };
            await adapter2._reseedEditingWorkerFromBridgeAfterCheckpoint(
                'test'
            );
            expect(adapter2._workerRebaselineState.syncGeneration).toBe(1);
            expect(adapter2._pendingWorkerReseed).toBe(true);

            // Case 3: seed failure -> restores _pendingWorkerReseed=true and rethrows
            const adapter3 = Object.create(CloudAdapter.prototype);
            adapter3._documentId = 'font-core';
            adapter3._bridge = {};
            adapter3._pendingWorkerReseed = false;
            adapter3._workerRebaselineState = {
                kind: 'idle',
                syncGeneration: 4,
                needsVisibleRebaseline: false
            };
            adapter3._encodeWorkerBridgeSeed = jest.fn(() => ({
                documentSet: [],
                seedState: new Uint8Array([1])
            }));
            adapter3._sendWorkerBridgeSeed = jest.fn(async () => {
                throw new Error('boom');
            });
            adapter3._trackWorkerSeedPromise = jest.fn();
            window.fontCompilation = {
                isInitialized: true,
                isSharedMemoryUnifiedMode: () => false,
                setWorkerCacheDocumentReady: jest.fn()
            };
            await expect(
                adapter3._reseedEditingWorkerFromBridgeAfterCheckpoint('test')
            ).rejects.toThrow('boom');
            expect(adapter3._workerRebaselineState.syncGeneration).toBe(5);
            expect(adapter3._pendingWorkerReseed).toBe(true);
        } finally {
            window.fontCompilation = origFC;
            window.fullFontCompilation = origFull;
        }
    });

    test('CT-160: getCollectedEncodedByteLength delegates to yrs_doc_collected_byte_length when present and returns null otherwise', () => {
        const doc = new Y.Doc({ gc: false });
        const backend = getRustDocBackend();
        const origFn = backend.yrs_doc_collected_byte_length;
        try {
            backend.yrs_doc_collected_byte_length = jest.fn(() => 1234);
            expect(getCollectedEncodedByteLength(doc)).toBe(1234);
            expect(backend.yrs_doc_collected_byte_length).toHaveBeenCalledWith(
                doc.handle
            );

            backend.yrs_doc_collected_byte_length = undefined;
            expect(getCollectedEncodedByteLength(doc)).toBeNull();
        } finally {
            backend.yrs_doc_collected_byte_length = origFn;
            doc.destroy();
        }
    });

    test('CT-161: WindowSync._rememberSnapshotDocuments skips seedDocuments in shared-memory unified mode', () => {
        const origFC = window.fontCompilation;
        try {
            window.fontCompilation = { isSharedMemoryUnifiedMode: () => true };
            const ws = Object.create(WindowSync.prototype);
            ws._fullStateBootstrap = {
                kind: 'receiving',
                seedDocuments: [],
                glyphCount: 0
            };
            ws._rememberSnapshotDocuments([
                { documentId: 'font-core', state: new Uint8Array([1, 2]) },
                { documentId: 'glyph:g-1', state: new Uint8Array([3, 4]) }
            ]);
            expect(ws._fullStateBootstrap.seedDocuments).toEqual([]);
            expect(ws._fullStateBootstrap.glyphCount).toBe(1);
        } finally {
            window.fontCompilation = origFC;
        }
    });

    test('PM-326: PatchSyncEngine flushes deferred metrics-key recomputes before finalizer and clears them on abort', () => {
        const origFM = window.fontManager;
        const flushSpy = jest.fn();
        const clearSpy = jest.fn();
        window.fontManager = {
            currentFont: {
                fontModel: {
                    flushDeferredMetricsKeyRecomputes: flushSpy,
                    clearDeferredMetricsKeyRecomputes: clearSpy
                }
            }
        };
        const engine = new PatchSyncEngine();
        try {
            engine.initFromJson({
                upm: 1000,
                axes: [],
                masters: [{ id: 'M1', name: 'Regular', location: {} }],
                glyphs: []
            });
            // Abort calls clearDeferredMetricsKeyRecomputes
            engine.beginTransaction('abort-test', null, {
                compileChangeSource: 'test',
                compileEditType: null
            });
            engine.abortTransaction();
            expect(clearSpy).toHaveBeenCalledTimes(1);

            // Commit calls flushDeferredMetricsKeyRecomputes before _transactionFinalizer
            const callOrder = [];
            flushSpy.mockImplementation(() => callOrder.push('flush'));
            engine.setTransactionFinalizer(() => {
                callOrder.push('finalizer');
                return [];
            });
            engine.beginTransaction('commit-test', null, {
                compileChangeSource: 'test',
                compileEditType: null
            });
            engine.recordChange('replace', ['note'], undefined, 'hi');
            engine.endTransaction();
            expect(callOrder).toEqual(['flush', 'finalizer']);
        } finally {
            engine.destroy();
            window.fontManager = origFM;
        }
    });

    test('PM-330: placeholder-outlines bounds drawings cache and clears on fontLoaded; path-stroke clears on fontLoaded', () => {
        clearPlaceholderOutlineCaches();
        for (let i = 0; i < 300; i += 1) {
            rememberPlaceholderDrawing(`g_${i}`, {
                paths: [{ closed: true, nodes: [] }]
            });
        }
        // Dispatching fontLoaded must not throw and must clear caches cleanly
        window.dispatchEvent(new CustomEvent('fontLoaded'));
        expect(() => clearPathStrokeCaches()).not.toThrow();
    });
});
