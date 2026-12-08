const { FontCompilation } = require('../js/font-compilation');

describe('FontCompilation.replaceWorkerDocuments epoch/replaceEpoch fence', () => {
    function createHarness({ initialized = true } = {}) {
        const fc = new FontCompilation({ connectInterpolation: false });
        const posted = [];
        fc.worker = {
            postMessage: jest.fn((message) => {
                posted.push(message);
            })
        };
        fc.isInitialized = initialized;

        const replySuccess = (index, extra = {}) => {
            const msg = posted[index];
            fc.handleWorkerMessage({
                data: {
                    id: msg.id,
                    type: msg.type,
                    success: true,
                    ...extra
                }
            });
        };

        return { fc, posted, replySuccess };
    }

    function createDeferred() {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => {
            resolve = res;
            reject = rej;
        });
        return { promise, resolve, reject };
    }

    test('skips sendMessage and leaves new epoch clean when resetWorkerDocumentTracking() runs while awaiting ensureInitialized()', async () => {
        const { fc, posted } = createHarness({ initialized: false });
        const initGate = createDeferred();
        fc.initialize = jest.fn(() => initGate.promise);
        const sendSpy = jest.spyOn(fc, 'sendMessage');
        const poisonSpy = jest.spyOn(fc, 'poisonWorkerDocCache');

        const replacePromise = fc.replaceWorkerDocuments([
            { documentId: 'glyph:a', bytes: new Uint8Array([1, 2, 3]) }
        ]);

        // Font switch bumps epoch while replaceWorkerDocuments is suspended on ensureInitialized().
        fc.resetWorkerDocumentTracking();
        const stateAfterReset = { ...fc.workerDocCacheState };
        expect(stateAfterReset.epoch).toBe(1);

        fc.isInitialized = true;
        initGate.resolve(true);
        await replacePromise;

        expect(sendSpy).not.toHaveBeenCalled();
        expect(posted).toHaveLength(0);
        expect(poisonSpy).not.toHaveBeenCalled();
        expect(fc.workerDocCacheState).toEqual(stateAfterReset);
    });

    test('skips sendMessage when replaceEpoch bumps (rebaseline) while awaiting ensureInitialized()', async () => {
        const { fc, posted, replySuccess } = createHarness({
            initialized: false
        });
        const initGate = createDeferred();
        fc.initialize = jest.fn(() => initGate.promise);
        const sendSpy = jest.spyOn(fc, 'sendMessage');

        const replacePromise = fc.replaceWorkerDocuments([
            { documentId: 'glyph:stale', bytes: new Uint8Array([1, 2, 3]) }
        ]);

        // A font-core rebaseline via seedWorkerDocumentSet() bumps replaceEpoch synchronously
        // before ensureInitialized() resolves.
        const seedPromise = fc.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([9, 8, 7]) }
        ]);
        expect(fc.workerDocCacheState.replaceEpoch).toBe(1);

        fc.isInitialized = true;
        initGate.resolve(true);

        await replacePromise;
        // Only the seedYdoc message from seedWorkerDocumentSet should be posted, not replaceYdocDocuments.
        await Promise.resolve();
        expect(posted.map((m) => m.type)).toEqual(['seedYdoc']);
        expect(
            sendSpy.mock.calls.some(
                ([msg]) => msg?.type === 'replaceYdocDocuments'
            )
        ).toBe(false);

        replySuccess(0);
        await seedPromise;
        expect(fc.workerDocCacheState.kind).toBe('ready');
        expect(fc.workerHoldsDocument('glyph:stale')).toBe(false);
    });

    test('does not poison the new epoch when sendMessage resolves with { error } after epoch bumps in flight', async () => {
        const { fc, replySuccess } = createHarness({ initialized: true });

        // Seed epoch 0 to ready.
        const initialSeed = fc.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) }
        ]);
        await Promise.resolve();
        replySuccess(0);
        await initialSeed;
        expect(fc.workerDocCacheState.kind).toBe('ready');

        // Intercept sendMessage so replaceWorkerDocuments suspends on an in-flight RPC
        // that eventually resolves with `{ error }` after a font switch.
        const rpcGate = createDeferred();
        const origSendMessage = fc.sendMessage.bind(fc);
        jest.spyOn(fc, 'sendMessage').mockImplementation((msg, ...rest) => {
            if (msg?.type === 'replaceYdocDocuments') {
                return rpcGate.promise;
            }
            return origSendMessage(msg, ...rest);
        });
        const poisonSpy = jest.spyOn(fc, 'poisonWorkerDocCache');

        const replacePromise = fc.replaceWorkerDocuments([
            { documentId: 'glyph:old', bytes: new Uint8Array([4, 5, 6]) }
        ]);
        await Promise.resolve();

        // Font switch bumps epoch and seeds the new font cleanly.
        fc.resetWorkerDocumentTracking();
        const newSeed = fc.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([7, 8, 9]) }
        ]);
        await Promise.resolve();
        replySuccess(1);
        await newSeed;
        expect(fc.workerDocCacheState.kind).toBe('ready');
        const newEpoch = fc.workerDocCacheState.epoch;

        // Stale in-flight replaceYdocDocuments now returns an error payload.
        rpcGate.resolve({ error: 'stale worker error' });
        await expect(replacePromise).rejects.toThrow(
            /Failed to replace worker Yjs documents: stale worker error/
        );

        expect(poisonSpy).not.toHaveBeenCalled();
        expect(fc.workerDocCacheState.epoch).toBe(newEpoch);
        expect(fc.workerDocCacheState.kind).toBe('ready');
    });

    test('does not poison the new replaceEpoch when sendMessage resolves with { error } after rebaseline in flight', async () => {
        const { fc, replySuccess } = createHarness({ initialized: true });

        const initialSeed = fc.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) }
        ]);
        await Promise.resolve();
        replySuccess(0);
        await initialSeed;

        const rpcGate = createDeferred();
        const origSendMessage = fc.sendMessage.bind(fc);
        jest.spyOn(fc, 'sendMessage').mockImplementation((msg, ...rest) => {
            if (msg?.type === 'replaceYdocDocuments') {
                return rpcGate.promise;
            }
            return origSendMessage(msg, ...rest);
        });
        const poisonSpy = jest.spyOn(fc, 'poisonWorkerDocCache');

        const replacePromise = fc.replaceWorkerDocuments([
            { documentId: 'glyph:old', bytes: new Uint8Array([4, 5, 6]) }
        ]);
        await Promise.resolve();

        // Rebaseline bumps replaceEpoch within the same epoch.
        const rebaselineSeed = fc.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([7, 8, 9]) }
        ]);
        await Promise.resolve();
        replySuccess(1);
        await rebaselineSeed;
        expect(fc.workerDocCacheState.kind).toBe('ready');
        const newReplaceEpoch = fc.workerDocCacheState.replaceEpoch;

        rpcGate.resolve({ error: 'stale rebaseline error' });
        await expect(replacePromise).rejects.toThrow(
            /Failed to replace worker Yjs documents: stale rebaseline error/
        );

        expect(poisonSpy).not.toHaveBeenCalled();
        expect(fc.workerDocCacheState.replaceEpoch).toBe(newReplaceEpoch);
        expect(fc.workerDocCacheState.kind).toBe('ready');
    });

    test('normal non-superseded path posts replaceYdocDocuments and poisons cache on { error }', async () => {
        const { fc, posted, replySuccess } = createHarness({
            initialized: true
        });

        const seedPromise = fc.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) }
        ]);
        await Promise.resolve();
        replySuccess(0);
        await seedPromise;

        // 1. Successful replace posts replaceYdocDocuments and keeps cache ready.
        const okReplace = fc.replaceWorkerDocuments([
            { documentId: 'glyph:a', bytes: new Uint8Array([4, 5, 6]) }
        ]);
        await Promise.resolve();
        expect(posted).toHaveLength(2);
        expect(posted[1].type).toBe('replaceYdocDocuments');
        replySuccess(1);
        await okReplace;
        expect(fc.workerDocCacheState.kind).toBe('ready');
        expect(fc.workerHoldsDocument('glyph:a')).toBe(true);

        // 2. Error response on non-superseded replace poisons the current epoch.
        jest.spyOn(fc, 'sendMessage').mockResolvedValueOnce({
            error: 'corrupt shard'
        });
        const poisonSpy = jest.spyOn(fc, 'poisonWorkerDocCache');

        await expect(
            fc.replaceWorkerDocuments([
                { documentId: 'glyph:b', bytes: new Uint8Array([7, 8, 9]) }
            ])
        ).rejects.toThrow(
            /Failed to replace worker Yjs documents: corrupt shard/
        );

        expect(poisonSpy).toHaveBeenCalledWith('corrupt shard');
        expect(fc.workerDocCacheState.kind).toBe('poisoned');
    });

    describe('ensureWorkerHoldsDocument flushes queued scheduleReplaceWorkerDocument (P1)', () => {
        test('flushes queued replace for an already-loaded glyph shard before returning', async () => {
            const { fc, posted, replySuccess } = createHarness({
                initialized: true
            });

            const seedPromise = fc.seedWorkerDocumentSet([
                { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) },
                { documentId: 'glyph:a', bytes: new Uint8Array([4, 5, 6]) }
            ]);
            replySuccess(0);
            await seedPromise;
            expect(fc.workerHoldsDocument('glyph:a')).toBe(true);

            const checkpointBytes = new Uint8Array([10, 11, 12]);
            const liveBytes = new Uint8Array([20, 21, 22]);
            fc.scheduleReplaceWorkerDocument(
                'glyph:a',
                checkpointBytes,
                () => liveBytes
            );
            expect(fc.hasQueuedWorkerDocumentReplace('glyph:a')).toBe(true);

            const ensurePromise = fc.ensureWorkerHoldsDocument('glyph:a');
            // Wait a microtask for ensureInitialized() inside replaceWorkerDocuments.
            await Promise.resolve();
            expect(posted).toHaveLength(2);
            expect(posted[1].type).toBe('replaceYdocDocuments');
            expect(posted[1].documents).toEqual([
                { documentId: 'glyph:a', state: liveBytes }
            ]);
            expect(fc.hasQueuedWorkerDocumentReplace('glyph:a')).toBe(false);

            replySuccess(1);
            await ensurePromise;
            await fc.awaitWorkerDocumentReadyForCompile();
            // No duplicate replaceYdocDocuments was posted by the background flush.
            expect(posted).toHaveLength(2);
        });

        test.each([['font-core'], [undefined]])(
            'flushes queued font-core replace when called with documentId=%p',
            async (documentId) => {
                const { fc, posted, replySuccess } = createHarness({
                    initialized: true
                });

                const seedPromise = fc.seedWorkerDocumentSet([
                    {
                        documentId: 'font-core',
                        bytes: new Uint8Array([1, 2, 3])
                    }
                ]);
                replySuccess(0);
                await seedPromise;

                const checkpointBytes = new Uint8Array([30, 31, 32]);
                fc.scheduleReplaceWorkerDocument('font-core', checkpointBytes);
                expect(fc.hasQueuedWorkerDocumentReplace('font-core')).toBe(
                    true
                );

                const ensurePromise = fc.ensureWorkerHoldsDocument(documentId);
                await Promise.resolve();
                expect(posted).toHaveLength(2);
                expect(posted[1].type).toBe('replaceYdocDocuments');
                expect(posted[1].documents).toEqual([
                    { documentId: 'font-core', state: checkpointBytes }
                ]);
                expect(fc.hasQueuedWorkerDocumentReplace('font-core')).toBe(
                    false
                );

                replySuccess(1);
                await ensurePromise;
                await fc.awaitWorkerDocumentReadyForCompile();
                expect(posted).toHaveLength(2);
            }
        );

        test('flushes queued replace for an unloaded glyph shard without sending a second replace', async () => {
            const { fc, posted, replySuccess } = createHarness({
                initialized: true
            });

            const seedPromise = fc.seedWorkerDocumentSet([
                { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) }
            ]);
            replySuccess(0);
            await seedPromise;
            expect(fc.workerHoldsDocument('glyph:new')).toBe(false);

            const queuedBytes = new Uint8Array([40, 41, 42]);
            fc.scheduleReplaceWorkerDocument('glyph:new', queuedBytes);
            const fallbackReader = jest.fn(() => new Uint8Array([99, 99]));

            const ensurePromise = fc.ensureWorkerHoldsDocument(
                'glyph:new',
                fallbackReader
            );
            await Promise.resolve();
            expect(posted).toHaveLength(2);
            expect(posted[1].type).toBe('replaceYdocDocuments');
            expect(posted[1].documents).toEqual([
                { documentId: 'glyph:new', state: queuedBytes }
            ]);
            expect(fallbackReader).not.toHaveBeenCalled();

            replySuccess(1);
            await ensurePromise;
            expect(fc.workerHoldsDocument('glyph:new')).toBe(true);
            await fc.awaitWorkerDocumentReadyForCompile();
            expect(posted).toHaveLength(2);
        });
    });
});
