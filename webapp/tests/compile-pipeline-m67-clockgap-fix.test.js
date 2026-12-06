import { FontCompilation } from '../js/font-compilation';

describe('CW-211: seedWorkerDocumentSet / seedWorkerYDocFromState synchronous seeding gate', () => {
    const flushMicrotasks = () =>
        new Promise((resolve) => setTimeout(resolve, 0));

    function createDeferredWorker() {
        const posted = [];
        const pending = [];
        const worker = {
            postMessage: jest.fn((msg) => {
                posted.push(msg);
                pending.push(msg);
            }),
            terminate: jest.fn()
        };
        return {
            worker,
            posted,
            pending,
            resolveNext(compiler, extra = {}) {
                const msg = pending.shift();
                if (!msg) {
                    throw new Error('No pending worker message to resolve');
                }
                compiler.handleWorkerMessage({
                    data: {
                        id: msg.id,
                        type: msg.type,
                        success: true,
                        ...extra
                    }
                });
                return msg;
            }
        };
    }

    test('buffers mirrorYjsUpdate arriving while seedWorkerDocumentSet awaits worker initialization and delivers it after seedYdoc resolves', async () => {
        const compiler = new FontCompilation();
        const { worker, posted, resolveNext } = createDeferredWorker();

        let resolveInit;
        const initPromise = new Promise((resolve) => {
            resolveInit = resolve;
        }).then(() => {
            compiler.worker = worker;
            compiler.isInitialized = true;
            return true;
        });
        compiler.initialize = jest.fn(() => initPromise);

        const seedDocs = [
            { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) }
        ];
        const seedPromise = compiler.seedWorkerDocumentSet(seedDocs);

        // Immediately after calling seedWorkerDocumentSet (while initialize()
        // is still in flight), state must already be 'seeding' so updates
        // arriving on font-core are queued behind the seed rather than dropped.
        expect(compiler.workerDocCacheState.kind).toBe('seeding');
        expect(compiler.hasSeededWorkerDocuments()).toBe(true);

        const update1 = new Uint8Array([10, 11]);
        const update2 = new Uint8Array([20, 21]);
        const mirror1 = compiler.mirrorYjsUpdate({
            documentId: 'font-core',
            update: update1
        });
        const mirror2 = compiler.mirrorYjsUpdate({
            documentId: 'font-core',
            update: update2
        });

        // Nothing posted yet while worker is still initializing.
        expect(posted).toHaveLength(0);

        // Finish worker initialization -> seedYdoc must be posted first.
        resolveInit();
        await flushMicrotasks();
        expect(posted.map((m) => m.type)).toEqual(['seedYdoc']);

        // While seedYdoc is still in flight, neither applyYjsUpdate may be posted.
        const update3 = new Uint8Array([30, 31]);
        const mirror3 = compiler.mirrorYjsUpdate({
            documentId: 'font-core',
            update: update3
        });
        await Promise.resolve();
        expect(posted.map((m) => m.type)).toEqual(['seedYdoc']);

        // Resolve seedYdoc -> mirror1, mirror2, mirror3 must run in exact FIFO order.
        resolveNext(compiler);
        await seedPromise;

        await flushMicrotasks();
        expect(posted.map((m) => m.type)).toEqual([
            'seedYdoc',
            'applyYjsUpdate'
        ]);
        expect(Array.from(posted[1].update)).toEqual([10, 11]);
        resolveNext(compiler);
        await mirror1;

        await flushMicrotasks();
        expect(posted.map((m) => m.type)).toEqual([
            'seedYdoc',
            'applyYjsUpdate',
            'applyYjsUpdate'
        ]);
        expect(Array.from(posted[2].update)).toEqual([20, 21]);
        resolveNext(compiler);
        await mirror2;

        await flushMicrotasks();
        expect(posted.map((m) => m.type)).toEqual([
            'seedYdoc',
            'applyYjsUpdate',
            'applyYjsUpdate',
            'applyYjsUpdate'
        ]);
        expect(Array.from(posted[3].update)).toEqual([30, 31]);
        resolveNext(compiler);
        await mirror3;

        expect(compiler.workerDocCacheState.kind).toBe('ready');
    });

    test('buffers mirrorYjsUpdate on an already-initialized worker even when skipInitAwait is omitted', async () => {
        const compiler = new FontCompilation();
        const { worker, posted, resolveNext } = createDeferredWorker();
        compiler.worker = worker;
        compiler.isInitialized = true;

        // First seed leaves the worker ready; then a second seed without
        // skipInitAwait must transition synchronously so an immediate update
        // is not applied before seedYdoc and overwritten by the stale snapshot.
        const seed1 = compiler.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) }
        ]);
        expect(posted.map((m) => m.type)).toEqual(['seedYdoc']);
        resolveNext(compiler);
        await seed1;
        expect(compiler.workerDocCacheState.kind).toBe('ready');

        const seed2 = compiler.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([4, 5, 6]) }
        ]);
        expect(compiler.workerDocCacheState.kind).toBe('seeding');
        expect(posted.map((m) => m.type)).toEqual(['seedYdoc', 'seedYdoc']);

        const mirror = compiler.mirrorYjsUpdate({
            documentId: 'font-core',
            update: new Uint8Array([7, 8])
        });
        await Promise.resolve();
        // Still waiting for seed2's seedYdoc to resolve.
        expect(posted.map((m) => m.type)).toEqual(['seedYdoc', 'seedYdoc']);

        resolveNext(compiler);
        await seed2;
        await flushMicrotasks();
        expect(posted.map((m) => m.type)).toEqual([
            'seedYdoc',
            'seedYdoc',
            'applyYjsUpdate'
        ]);
        expect(Array.from(posted[2].update)).toEqual([7, 8]);
        resolveNext(compiler);
        await mirror;
        expect(compiler.workerDocCacheState.kind).toBe('ready');
    });

    test('discards queued updates and superseded seed when clearCache or a newer seedWorkerDocumentSet arrives during initialization', async () => {
        const compiler = new FontCompilation();
        const { worker, posted, resolveNext } = createDeferredWorker();

        let resolveInit;
        const initPromise = new Promise((resolve) => {
            resolveInit = resolve;
        }).then(() => {
            compiler.worker = worker;
            compiler.isInitialized = true;
            return true;
        });
        compiler.initialize = jest.fn(() => initPromise);

        // Start seed1 while uninitialized and queue an update behind it.
        const seed1 = compiler.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([1, 1, 1]) }
        ]);
        const staleMirror = compiler.mirrorYjsUpdate({
            documentId: 'font-core',
            update: new Uint8Array([9, 9])
        });

        // Supersede seed1 with seed2 before initialization finishes.
        const seed2 = compiler.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([2, 2, 2]) }
        ]);
        const freshMirror = compiler.mirrorYjsUpdate({
            documentId: 'font-core',
            update: new Uint8Array([8, 8])
        });

        resolveInit();
        await seed1;
        await staleMirror;
        await flushMicrotasks();

        // Only seed2's seedYdoc should have been posted; seed1 and staleMirror
        // must be discarded cleanly.
        expect(posted.map((m) => m.type)).toEqual(['seedYdoc']);
        expect(Array.from(posted[0].documents[0].state)).toEqual([2, 2, 2]);

        resolveNext(compiler);
        await seed2;
        await flushMicrotasks();

        expect(posted.map((m) => m.type)).toEqual([
            'seedYdoc',
            'applyYjsUpdate'
        ]);
        expect(Array.from(posted[1].update)).toEqual([8, 8]);
        resolveNext(compiler);
        await freshMirror;

        // Now verify clearCache discards queued updates during seeding.
        const seed3 = compiler.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([3, 3, 3]) }
        ]);
        const droppedMirror = compiler.mirrorYjsUpdate({
            documentId: 'font-core',
            update: new Uint8Array([7, 7])
        });
        const clearPromise = compiler.sendMessage({ type: 'clearCache' });

        // Resolve seed3 then clearCache.
        resolveNext(compiler);
        resolveNext(compiler);
        await seed3;
        await clearPromise;
        await droppedMirror;

        // droppedMirror must NOT have posted an applyYjsUpdate after clearCache.
        expect(posted.map((m) => m.type)).toEqual([
            'seedYdoc',
            'applyYjsUpdate',
            'seedYdoc',
            'clearCache'
        ]);
    });

    test('buffers mirrorYjsUpdate arriving while seedWorkerYDocFromState awaits worker initialization', async () => {
        const compiler = new FontCompilation();
        const { worker, posted, resolveNext } = createDeferredWorker();

        let resolveInit;
        const initPromise = new Promise((resolve) => {
            resolveInit = resolve;
        }).then(() => {
            compiler.worker = worker;
            compiler.isInitialized = true;
            return true;
        });
        compiler.initialize = jest.fn(() => initPromise);

        const seedPromise = compiler.seedWorkerYDocFromState(
            new Uint8Array([1, 2, 3])
        );
        expect(compiler.workerDocCacheState.kind).toBe('seeding');

        const mirror = compiler.mirrorYjsUpdate({
            documentId: 'font-core',
            update: new Uint8Array([4, 5])
        });

        resolveInit();
        await flushMicrotasks();
        expect(posted.map((m) => m.type)).toEqual(['seedYdoc']);

        resolveNext(compiler);
        await seedPromise;
        await flushMicrotasks();
        expect(posted.map((m) => m.type)).toEqual([
            'seedYdoc',
            'applyYjsUpdate'
        ]);
        expect(Array.from(posted[1].update)).toEqual([4, 5]);
        resolveNext(compiler);
        await mirror;
        expect(compiler.workerDocCacheState.kind).toBe('ready');
    });
});
