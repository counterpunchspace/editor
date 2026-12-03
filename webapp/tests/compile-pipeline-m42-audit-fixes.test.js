const { FontCompilation } = require('../js/font-compilation');

describe('Mega-Round 42 compile pipeline audit fixes', () => {
    function createFontCompilationHarness() {
        const fc = new FontCompilation({ connectInterpolation: false });
        const posted = [];
        fc.worker = {
            postMessage: jest.fn((message) => {
                posted.push(message);
            })
        };
        fc.isInitialized = true;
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

    test('M42 #2104.1: unloadWorkerDocuments closes ready gate synchronously via queuedMirrors before awaiting previous', async () => {
        const { fc, posted, replySuccess } = createFontCompilationHarness();

        const seedPromise = fc.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) },
            { documentId: 'glyph:a', bytes: new Uint8Array([4, 5, 6]) }
        ]);
        await Promise.resolve();
        replySuccess(0);
        await seedPromise;
        expect(fc.workerDocCacheState.kind).toBe('ready');
        expect(fc.hasWorkerCacheDocument()).toBe(true);

        // Hold a prior sync open so unloadWorkerDocuments queues behind it.
        let releasePrior;
        fc.trackWorkerDocumentSync(
            new Promise((resolve) => {
                releasePrior = resolve;
            })
        );

        const unloadPromise = fc.unloadWorkerDocuments(['glyph:a']);

        // Immediately after calling unloadWorkerDocuments, the cache must leave
        // 'ready' and track the queued unload so compiles cannot race ahead.
        expect(fc.workerDocCacheState.kind).toBe('mutating');
        expect(fc.workerDocCacheState.queuedMirrors).toBe(1);
        expect(fc.hasWorkerCacheDocument()).toBe(false);

        releasePrior();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(posted).toHaveLength(2);
        expect(posted[1].type).toBe('unloadYdocDocuments');
        expect(posted[1].documentIds).toEqual(['glyph:a']);
        expect(fc.workerDocCacheState.kind).toBe('mutating');
        expect(fc.workerDocCacheState.inFlight).toBe(1);
        expect(fc.workerDocCacheState.queuedMirrors).toBe(0);

        replySuccess(1, { removedCount: 1 });
        await unloadPromise;

        expect(fc.workerDocCacheState.kind).toBe('ready');
        expect(fc.hasWorkerCacheDocument()).toBe(true);
        expect(fc.workerHoldsDocument('glyph:a')).toBe(false);
    });

    test('M42 #2104.1 + #2103.6: unloadWorkerDocuments clears pre-existing pending replaces but skips IDs re-scheduled before send', async () => {
        const { fc, posted, replySuccess } = createFontCompilationHarness();

        const seedPromise = fc.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) },
            { documentId: 'glyph:a', bytes: new Uint8Array([4, 5, 6]) },
            { documentId: 'glyph:b', bytes: new Uint8Array([7, 8, 9]) }
        ]);
        await Promise.resolve();
        replySuccess(0);
        await seedPromise;

        let releasePrior;
        fc.trackWorkerDocumentSync(
            new Promise((resolve) => {
                releasePrior = resolve;
            })
        );

        // Pre-existing queued replace for glyph:b should be cleared by unload.
        fc.pendingWorkerDocumentReplaces.set(
            'glyph:b',
            new Uint8Array([10, 11, 12])
        );

        const unloadPromise = fc.unloadWorkerDocuments(['glyph:a', 'glyph:b']);
        expect(fc.pendingWorkerDocumentReplaces.has('glyph:b')).toBe(false);

        // Re-schedule a replace for glyph:a while unload is waiting on `previous`.
        fc.pendingWorkerDocumentReplaces.set(
            'glyph:a',
            new Uint8Array([20, 21, 22])
        );

        releasePrior();
        await new Promise((resolve) => setTimeout(resolve, 0));

        // Only glyph:b should be unloaded; glyph:a's newer pending replace survives.
        expect(posted).toHaveLength(2);
        expect(posted[1].type).toBe('unloadYdocDocuments');
        expect(posted[1].documentIds).toEqual(['glyph:b']);
        expect(fc.pendingWorkerDocumentReplaces.has('glyph:a')).toBe(true);
        expect(fc.workerHoldsDocument('glyph:a')).toBe(true);
        expect(fc.workerHoldsDocument('glyph:b')).toBe(false);

        replySuccess(1, { removedCount: 1 });
        await unloadPromise;
        fc.pendingWorkerDocumentReplaces.clear();
        expect(fc.workerDocCacheState.kind).toBe('ready');
    });

    test('M42 #2104.2: storeFontJson from ready clears seeded and loadedIds', async () => {
        const { fc, posted, replySuccess } = createFontCompilationHarness();

        const seedPromise = fc.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) },
            { documentId: 'glyph:a', bytes: new Uint8Array([4, 5, 6]) }
        ]);
        await Promise.resolve();
        replySuccess(0);
        await seedPromise;

        expect(fc.workerDocCacheState.kind).toBe('ready');
        expect(fc.hasSeededWorkerDocuments()).toBe(true);
        expect(fc.workerHoldsDocument('glyph:a')).toBe(true);

        const storePromise = fc.sendMessage({
            type: 'storeFontJson',
            babelfontJson: '{"upm":1000}'
        });
        expect(fc.workerDocCacheState.kind).toBe('mutating');
        expect(fc.hasSeededWorkerDocuments()).toBe(false);
        expect(fc.workerHoldsDocument('glyph:a')).toBe(false);

        expect(posted[1].type).toBe('storeFontJson');
        replySuccess(1);
        await storePromise;

        expect(fc.workerDocCacheState.kind).toBe('ready');
        expect(fc.hasSeededWorkerDocuments()).toBe(false);
        expect(fc.workerHoldsDocument('glyph:a')).toBe(false);
    });

    test('M42 #2104.3: auto-compile-manager does not enter failed-latched when compileRequestVersion is null', async () => {
        jest.resetModules();
        jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
        const originalConsoleError = console.error;
        console.error = jest.fn();
        delete window.autoCompileManager;

        try {
            const fontWithoutVersion = {
                needsRecompile: true,
                compileRequestVersion: null
            };
            const recompileEditingFont = jest
                .fn()
                .mockRejectedValueOnce(new Error('transient startup failure'));
            jest.doMock('../js/font-manager', () => ({
                __esModule: true,
                default: {
                    currentFont: fontWithoutVersion,
                    recompileEditingFont
                }
            }));

            const {
                getCompileRunnerState
            } = require('../js/auto-compile-manager');
            jest.runOnlyPendingTimers();
            await window.autoCompileManager.forceTrigger();

            expect(recompileEditingFont).toHaveBeenCalledTimes(1);
            expect(getCompileRunnerState()).toEqual({ kind: 'idle' });
            expect(
                window.autoCompileManager.getStatus()
                    .isCurrentRequestFailureLatched
            ).toBe(false);
        } finally {
            jest.useRealTimers();
            console.error = originalConsoleError;
            delete window.autoCompileManager;
            jest.dontMock('../js/font-manager');
        }
    });
});
