/**
 * Cycle 45 Compile Pipeline Audit Regression Tests (CM-3, CM-4, CM-5).
 *
 *  - CM-3: FontCompilation.performInitialize attaches error listener during
 *          prestartedReadyPromise adoption and never overwrites `{ kind: 'failed' }`
 *          with `{ kind: 'ready' }` on a terminated worker.
 *  - CM-4: FontCompilation unifies queued shard replaces + readers behind one map,
 *          and fontc-worker.ts models message dispatch as explicit WorkerDispatchState
 *          preserving CW-92 zero-microtask idle fast path & CW-48 trace cleanup.
 *  - CM-5: mirrorYjsUpdate and unloadWorkerDocuments share
 *          enqueueSerializedWorkerDocumentMutation with synchronous-catch poisoning.
 */

jest.mock('../js/font-interpolation', () => ({
    fontInterpolation: {
        setWorker: jest.fn(),
        handleWorkerMessage: jest.fn()
    }
}));

jest.mock('../js/editor-health-monitor', () => ({
    editorHealth: {
        noteWorkerMessage: jest.fn()
    }
}));

const { FontCompilation } = require('../js/font-compilation');
const { fontInterpolation } = require('../js/font-interpolation');

describe('Cycle 45 Compile Audit Fixes (CM-3, CM-4, CM-5)', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        delete window.__fontcWorker;
        delete window.__fontcWorkerReadyPromise;
    });

    test('CM-3: worker error during prestartedReadyPromise adoption keeps runtime failed and skips interpolation wiring', async () => {
        const listeners = new Map();
        const prestartedWorker = {
            onmessage: null,
            onerror: null,
            terminate: jest.fn(),
            postMessage: jest.fn(),
            addEventListener: jest.fn((event, fn) => {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(fn);
            }),
            removeEventListener: jest.fn((event, fn) => {
                listeners.get(event)?.delete(fn);
            })
        };

        // Prestarted promise resolves true on microtask, but worker crashes first.
        let resolvePrestarted;
        const prestartedReadyPromise = new Promise((resolve) => {
            resolvePrestarted = resolve;
        });
        window.__fontcWorker = prestartedWorker;
        window.__fontcWorkerReadyPromise = prestartedReadyPromise;

        const origSab = global.SharedArrayBuffer;
        global.SharedArrayBuffer = function MockSAB() {};
        const errSpy = jest
            .spyOn(console, 'error')
            .mockImplementation(() => undefined);
        try {
            const compiler = new FontCompilation({
                connectInterpolation: true
            });
            const initPromise = compiler.initialize();
            // Flush serviceWorker check so performInitialize attaches listeners.
            await Promise.resolve();
            await Promise.resolve();

            // Simulate worker crash before prestartedReadyPromise resolves.
            const crashEvent = { message: 'prestarted crash' };
            prestartedWorker.onerror?.(crashEvent);
            for (const fn of listeners.get('error') || []) {
                fn(crashEvent);
            }
            resolvePrestarted(true);

            const ready = await initPromise;
            expect(ready).toBe(false);
            expect(compiler.workerRuntimeState.kind).toBe('failed');
            expect(compiler.isInitialized).toBe(false);
            expect(prestartedWorker.terminate).toHaveBeenCalled();
            expect(fontInterpolation.setWorker).not.toHaveBeenCalled();
        } finally {
            errSpy.mockRestore();
            global.SharedArrayBuffer = origSab;
        }
    });

    test('CM-3: handleWorkerError racing an already-resolved prestartedReadyPromise cannot flip failed back to ready', async () => {
        const prestartedWorker = {
            onmessage: null,
            onerror: null,
            terminate: jest.fn(),
            postMessage: jest.fn(),
            addEventListener: jest.fn(),
            removeEventListener: jest.fn()
        };
        window.__fontcWorker = prestartedWorker;
        // Already resolved before initialize() runs, and error fires synchronously
        // via onerror without firing addEventListener('error').
        window.__fontcWorkerReadyPromise = Promise.resolve(true);

        const origSab = global.SharedArrayBuffer;
        global.SharedArrayBuffer = function MockSAB() {};
        const errSpy = jest
            .spyOn(console, 'error')
            .mockImplementation(() => undefined);
        try {
            const compiler = new FontCompilation({
                connectInterpolation: true
            });
            const initPromise = compiler.initialize();
            // Trigger onerror as soon as performInitialize assigns it.
            await Promise.resolve();
            if (typeof prestartedWorker.onerror === 'function') {
                prestartedWorker.onerror({ message: 'late crash' });
            }
            const ready = await initPromise;
            expect(ready).toBe(false);
            expect(compiler.workerRuntimeState.kind).toBe('failed');
            expect(fontInterpolation.setWorker).not.toHaveBeenCalled();
        } finally {
            errSpy.mockRestore();
            global.SharedArrayBuffer = origSab;
        }
    });

    test('CM-4: unified queued shard-replace helpers keep bytes and readers in lockstep', () => {
        const compiler = new FontCompilation({ connectInterpolation: false });
        const readerA = () => new Uint8Array([9, 9]);
        compiler.enqueueWorkerDocumentReplace(
            'glyph:a',
            new Uint8Array([1, 2, 3]),
            readerA
        );
        expect(compiler.hasQueuedWorkerDocumentReplace('glyph:a')).toBe(true);
        expect(compiler._queuedWorkerDocumentReplaces.size).toBe(1);
        expect(
            compiler._queuedWorkerDocumentReplaces.get('glyph:a')?.reader
        ).toBe(readerA);

        // Overwriting without a reader drops the old reader atomically.
        compiler.enqueueWorkerDocumentReplace(
            'glyph:a',
            new Uint8Array([4, 5, 6])
        );
        expect(
            Boolean(
                compiler._queuedWorkerDocumentReplaces.get('glyph:a')?.reader
            )
        ).toBe(false);

        // Dropping removes both bytes and reader atomically.
        compiler.enqueueWorkerDocumentReplace(
            'glyph:b',
            new Uint8Array([7, 8]),
            readerA
        );
        compiler.dropQueuedWorkerDocumentReplace('glyph:b');
        expect(compiler.hasQueuedWorkerDocumentReplace('glyph:b')).toBe(false);
        expect(
            Boolean(
                compiler._queuedWorkerDocumentReplaces.get('glyph:b')?.reader
            )
        ).toBe(false);

        compiler.clearQueuedWorkerDocumentReplaces();
        expect(compiler._queuedWorkerDocumentReplaces.size).toBe(0);
        expect(
            Array.from(compiler._queuedWorkerDocumentReplaces.values()).filter(
                (e) => Boolean(e.reader)
            ).length
        ).toBe(0);
    });

    test('CM-5: unloadWorkerDocuments poisons workerDocCacheState synchronously on rejection via shared serialized helper', async () => {
        const compiler = new FontCompilation({ connectInterpolation: false });
        const posted = [];
        compiler.worker = {
            postMessage: jest.fn((msg) => {
                posted.push(msg);
            })
        };
        compiler.isInitialized = true;

        const seedPromise = compiler.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) },
            { documentId: 'glyph:a', bytes: new Uint8Array([4, 5, 6]) }
        ]);
        await Promise.resolve();
        compiler.handleWorkerMessage({
            data: { id: posted[0].id, type: 'seedYdoc', success: true }
        });
        await seedPromise;
        expect(compiler.workerDocCacheState.kind).toBe('ready');

        const unloadPromise = compiler.unloadWorkerDocuments(['glyph:a']);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(posted).toHaveLength(2);
        expect(posted[1].type).toBe('unloadYdocDocuments');

        compiler.handleWorkerMessage({
            data: {
                id: posted[1].id,
                type: 'unloadYdocDocuments',
                error: 'simulated unload failure'
            }
        });

        await expect(unloadPromise).rejects.toThrow('simulated unload failure');
        expect(compiler.workerDocCacheState.kind).toBe('poisoned');
        expect(compiler.hasWorkerCacheDocument()).toBe(false);
    });

    test('CM-4: fontc-worker WorkerDispatchState preserves idle sync fast path and FIFO async queueing', async () => {
        let resolveInit;
        const initMock = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveInit = resolve;
                })
        );
        const posted = [];
        const origPostMessage = self.postMessage;
        const origSab = global.SharedArrayBuffer;
        global.SharedArrayBuffer = function MockSAB() {};
        self.postMessage = jest.fn((msg) => posted.push(msg));
        try {
            let workerMod;
            jest.isolateModules(() => {
                jest.doMock('../wasm-dist/babelfont_fontc_web.js', () => ({
                    __esModule: true,
                    default: initMock,
                    version: () => 'test-ver',
                    reset_ydoc_set: jest.fn()
                }));
                workerMod = require('../js/fontc-worker');
            });

            expect(workerMod.getWorkerDispatchState().kind).toBe('idle');

            // 1. Synchronous pre-init message (clearCache) completes with zero queueing and returns to idle.
            self.onmessage({ data: { type: 'clearCache', id: 1 } });
            expect(workerMod.getWorkerDispatchState().kind).toBe('idle');
            expect(posted.map((m) => m.id)).toEqual([1]);

            // 2. Async init suspends -> state transitions to 'queued', and subsequent message waits in FIFO order.
            const initPromise = self.onmessage({ data: { type: 'init' } });
            expect(workerMod.getWorkerDispatchState().kind).toBe('queued');

            const clearAfterInit = self.onmessage({
                data: { type: 'clearCache', id: 2 }
            });
            expect(posted.map((m) => m.id)).toEqual([1]);

            resolveInit();
            await initPromise;
            await clearAfterInit;
            // Let tail.finally transition state back to idle.
            await Promise.resolve();
            await Promise.resolve();
            expect(workerMod.getWorkerDispatchState().kind).toBe('idle');
            expect(posted.map((m) => m.type)).toEqual([
                'clearCache',
                'ready',
                'clearCache'
            ]);
            expect(globalThis.__cpPerfTraceContext).toBeUndefined();
        } finally {
            self.postMessage = origPostMessage;
            global.SharedArrayBuffer = origSab;
        }
    });
});
