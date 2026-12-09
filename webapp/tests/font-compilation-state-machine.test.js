const {
    FontCompilation,
    fontCompilation,
    requestOpenFontConversion,
    requestOpenFontSparse
} = require('../js/font-compilation');

describe('FontCompilation WorkerDocCacheState state machine', () => {
    function createHarness() {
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
        const replyError = (index, error) => {
            const msg = posted[index];
            fc.handleWorkerMessage({
                data: {
                    id: msg.id,
                    type: msg.type,
                    error
                }
            });
        };
        return { fc, posted, replySuccess, replyError };
    }

    test('starts unseeded and transitions seeding -> mutating -> ready across seed and queued mirror', async () => {
        const { fc, posted, replySuccess } = createHarness();

        expect(fc.workerDocCacheState).toEqual({
            kind: 'unseeded',
            epoch: 0,
            replaceEpoch: 0
        });
        expect(fc.hasWorkerCacheDocument()).toBe(false);
        expect(fc.hasSeededWorkerDocuments()).toBe(false);

        const seedPromise = fc.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) },
            { documentId: 'glyph:a', bytes: new Uint8Array([4, 5, 6]) }
        ]);
        await Promise.resolve();
        expect(fc.workerDocCacheState.kind).toBe('seeding');
        expect(fc.workerDocCacheState.replaceEpoch).toBe(1);
        expect(fc.workerDocCacheState.inFlight).toBe(1);
        expect(fc.hasSeededWorkerDocuments()).toBe(true);
        expect(fc.hasWorkerCacheDocument()).toBe(false);

        // Queue a mirror update while seeding is in flight.
        const mirrorPromise = fc.mirrorYjsUpdate({
            documentId: 'glyph:a',
            update: new Uint8Array([7, 8, 9]),
            changedGlyphs: ['a']
        });
        expect(fc.workerDocCacheState.kind).toBe('seeding');
        expect(fc.workerDocCacheState.queuedMirrors).toBe(1);

        // Seed resolves while mirror is still queued: transitions to mutating, NOT ready.
        replySuccess(0);
        await seedPromise;
        expect(fc.workerDocCacheState.kind).toBe('mutating');
        expect(fc.hasWorkerCacheDocument()).toBe(false);
        expect(fc.hasSeededWorkerDocuments()).toBe(true);
        expect(fc.workerHoldsDocument('font-core')).toBe(true);
        expect(fc.workerHoldsDocument('glyph:a')).toBe(true);

        // Let queued mirror post applyYjsUpdate and resolve.
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(posted).toHaveLength(2);
        expect(posted[1].type).toBe('applyYjsUpdate');
        expect(fc.workerDocCacheState.kind).toBe('mutating');

        replySuccess(1, { result: '{"changedGlyphs":["a"]}' });
        await mirrorPromise;

        expect(fc.workerDocCacheState.kind).toBe('ready');
        expect(fc.workerDocCacheState.seeded).toBe(true);
        expect(fc.hasWorkerCacheDocument()).toBe(true);
        expect(fc.hasSeededWorkerDocuments()).toBe(true);
    });

    test('trackWorkerDocumentSync rejection transitions to poisoned and sibling applyYjsUpdate resolving does NOT reopen ready', async () => {
        const { fc, posted, replySuccess } = createHarness();

        const seedPromise = fc.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) },
            { documentId: 'glyph:a', bytes: new Uint8Array([4, 5, 6]) }
        ]);
        await Promise.resolve();
        replySuccess(0);
        await seedPromise;
        expect(fc.workerDocCacheState.kind).toBe('ready');

        // Start a tracked sync alongside a sibling applyYjsUpdate in the same epoch/replaceEpoch.
        let rejectTracked;
        const trackedSync = new Promise((_, reject) => {
            rejectTracked = reject;
        });
        fc.trackWorkerDocumentSync(trackedSync);

        const siblingUpdate = fc.sendMessage({
            type: 'applyYjsUpdate',
            documentId: 'glyph:a',
            update: new Uint8Array([9, 9, 9]),
            changedGlyphs: ['a']
        });
        expect(fc.workerDocCacheState.kind).toBe('mutating');
        expect(fc.workerDocCacheState.inFlight).toBe(1);

        // Tracked sync rejects first -> MUST transition to poisoned (not merely ready=false).
        const failure = new Error('tracked sync failed');
        rejectTracked(failure);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(fc.workerDocCacheState.kind).toBe('poisoned');
        expect(fc.workerDocCacheState.reason).toBe(failure);
        expect(fc.hasWorkerCacheDocument()).toBe(false);
        expect(fc.hasSeededWorkerDocuments()).toBe(false);

        // Sibling applyYjsUpdate resolves afterward -> MUST remain poisoned and NOT reopen ready.
        expect(posted[1].type).toBe('applyYjsUpdate');
        replySuccess(1, { result: '{"changedGlyphs":["a"]}' });
        await siblingUpdate;

        expect(fc.workerDocCacheState.kind).toBe('poisoned');
        expect(fc.workerDocCacheState.inFlight).toBe(0);
        expect(fc.hasWorkerCacheDocument()).toBe(false);
        expect(fc.hasWorkerCacheDocument()).toBe(false);
        expect(fc.hasSeededWorkerDocuments()).toBe(false);
    });

    test('trackWorkerDocumentSync rejection prevents sibling replaceYdocDocuments from reopening ready', async () => {
        const { fc, posted, replySuccess } = createHarness();

        const seedPromise = fc.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) }
        ]);
        await Promise.resolve();
        replySuccess(0);
        await seedPromise;

        let rejectTracked;
        const trackedSync = new Promise((_, reject) => {
            rejectTracked = reject;
        });
        fc.trackWorkerDocumentSync(trackedSync);

        const siblingReplace = fc.sendMessage({
            type: 'replaceYdocDocuments',
            documents: [
                { documentId: 'glyph:b', state: new Uint8Array([5, 6, 7]) }
            ]
        });
        expect(fc.workerDocCacheState.kind).toBe('mutating');

        rejectTracked(new Error('bootstrap sync failed'));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(fc.workerDocCacheState.kind).toBe('poisoned');

        expect(posted[1].type).toBe('replaceYdocDocuments');
        replySuccess(1);
        await siblingReplace;

        expect(fc.workerDocCacheState.kind).toBe('poisoned');
        expect(fc.hasWorkerCacheDocument()).toBe(false);
        expect(fc.workerHoldsDocument('glyph:b')).toBe(false);
    });

    test('CW-142: stale pre-seedYdoc rejection does NOT poison post-seedYdoc state', async () => {
        const { fc, posted, replySuccess, replyError } = createHarness();

        const firstSeed = fc.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) },
            { documentId: 'glyph:a', bytes: new Uint8Array([4, 5, 6]) }
        ]);
        await Promise.resolve();
        replySuccess(0);
        await firstSeed;
        expect(fc.workerDocCacheState.kind).toBe('ready');

        // Start a pre-seed tracked sync and a pre-seed applyYjsUpdate.
        let rejectOldTracked;
        const oldTracked = new Promise((_, reject) => {
            rejectOldTracked = reject;
        });
        fc.trackWorkerDocumentSync(oldTracked);

        const staleUpdate = fc.sendMessage({
            type: 'applyYjsUpdate',
            documentId: 'glyph:a',
            update: new Uint8Array([1, 1, 1]),
            changedGlyphs: ['a']
        });

        // Start a newer seedYdoc (bumps replaceEpoch).
        const secondSeed = fc.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([7, 8, 9]) },
            { documentId: 'glyph:a', bytes: new Uint8Array([10, 11, 12]) }
        ]);
        await Promise.resolve();
        expect(fc.workerDocCacheState.kind).toBe('seeding');
        expect(fc.workerDocCacheState.replaceEpoch).toBe(2);

        // Both pre-seed operations reject before the new seed resolves.
        rejectOldTracked(new Error('stale tracked sync error'));
        replyError(1, 'ClockGapError: document glyph:a: stale update');
        await expect(staleUpdate).rejects.toThrow('ClockGapError');
        await new Promise((resolve) => setTimeout(resolve, 0));

        // Post-seed state must still be seeding, NOT poisoned.
        expect(fc.workerDocCacheState.kind).toBe('seeding');
        expect(fc.hasSeededWorkerDocuments()).toBe(true);

        // New seed resolves cleanly -> ready with loaded documents.
        expect(posted[2].type).toBe('seedYdoc');
        replySuccess(2);
        await secondSeed;

        expect(fc.workerDocCacheState.kind).toBe('ready');
        expect(fc.hasWorkerCacheDocument()).toBe(true);
        expect(fc.hasSeededWorkerDocuments()).toBe(true);
        expect(fc.workerHoldsDocument('glyph:a')).toBe(true);
    });

    test('CW-143: unloadWorkerDocuments stays serialized behind pendingWorkerDocumentSync', async () => {
        const { fc, posted, replySuccess } = createHarness();

        const seedPromise = fc.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) },
            { documentId: 'glyph:a', bytes: new Uint8Array([4, 5, 6]) }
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

        const mirrorPromise = fc.mirrorYjsUpdate({
            documentId: 'glyph:a',
            update: new Uint8Array([2, 3, 4]),
            changedGlyphs: ['a']
        });
        const unloadPromise = fc.unloadWorkerDocuments(['glyph:a']);

        // Neither applyYjsUpdate nor unloadYdocDocuments may jump ahead of prior sync.
        expect(posted).toHaveLength(1);
        expect(fc.workerHoldsDocument('glyph:a')).toBe(true);

        releasePrior();
        await new Promise((resolve) => setTimeout(resolve, 0));

        // applyYjsUpdate goes first.
        expect(posted).toHaveLength(2);
        expect(posted[1].type).toBe('applyYjsUpdate');
        expect(fc.workerHoldsDocument('glyph:a')).toBe(true);

        replySuccess(1, { result: '{"changedGlyphs":["a"]}' });
        await mirrorPromise;
        await new Promise((resolve) => setTimeout(resolve, 0));

        // unloadYdocDocuments goes second.
        expect(posted).toHaveLength(3);
        expect(posted[2].type).toBe('unloadYdocDocuments');
        expect(posted[2].documentIds).toEqual(['glyph:a']);
        expect(fc.workerHoldsDocument('glyph:a')).toBe(false);
        expect(fc.workerDocCacheState.kind).toBe('mutating');

        replySuccess(2, { removedCount: 1 });
        await unloadPromise;

        expect(fc.workerDocCacheState.kind).toBe('ready');
        expect(fc.hasWorkerCacheDocument()).toBe(true);
        expect(fc.workerHoldsDocument('font-core')).toBe(true);
        expect(fc.workerHoldsDocument('glyph:a')).toBe(false);
    });

    test('clearCache and resetWorkerDocumentTracking transition cleanly to unseeded with bumped epoch', async () => {
        const { fc, replySuccess } = createHarness();

        const seedPromise = fc.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) },
            { documentId: 'glyph:a', bytes: new Uint8Array([4, 5, 6]) }
        ]);
        await Promise.resolve();
        replySuccess(0);
        await seedPromise;
        expect(fc.workerDocCacheState.kind).toBe('ready');
        const readyEpoch = fc.workerDocCacheState.epoch;
        const readyReplaceEpoch = fc.workerDocCacheState.replaceEpoch;

        // clearCache transitions synchronously to unseeded with bumped epoch & replaceEpoch.
        const clearPromise = fc.sendMessage({ type: 'clearCache' });
        expect(fc.workerDocCacheState).toEqual({
            kind: 'unseeded',
            epoch: readyEpoch + 1,
            replaceEpoch: readyReplaceEpoch + 1
        });
        expect(fc.hasWorkerCacheDocument()).toBe(false);
        expect(fc.hasSeededWorkerDocuments()).toBe(false);
        expect(fc.workerHoldsDocument('font-core')).toBe(false);

        replySuccess(1);
        await clearPromise;
        expect(fc.workerDocCacheState.kind).toBe('unseeded');

        // Poison the cache, then verify resetWorkerDocumentTracking returns to unseeded with bumped epoch.
        fc.setWorkerCacheDocumentReady(false);
        expect(fc.workerDocCacheState.kind).toBe('poisoned');
        const poisonedEpoch = fc.workerDocCacheState.epoch;
        const poisonedReplaceEpoch = fc.workerDocCacheState.replaceEpoch;

        fc.resetWorkerDocumentTracking();
        expect(fc.workerDocCacheState).toEqual({
            kind: 'unseeded',
            epoch: poisonedEpoch + 1,
            replaceEpoch: poisonedReplaceEpoch + 1
        });
        expect(fc.hasWorkerCacheDocument()).toBe(false);
        expect(fc.hasSeededWorkerDocuments()).toBe(false);
    });

    test('CW-254: ownsLocalSparseFontCache: false omits preserveLocalFont even when isLocalSparseFont() is true', async () => {
        const previousFontManager = window.fontManager;
        window.fontManager = {
            isLocalSparseFont: jest.fn(() => true)
        };
        try {
            const fc = new FontCompilation({
                connectInterpolation: false,
                ownsLocalSparseFontCache: false
            });
            const posted = [];
            fc.worker = {
                postMessage: jest.fn((message) => {
                    posted.push(message);
                })
            };
            fc.isInitialized = true;

            const seedPromise = fc.seedWorkerDocumentSet([
                { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) },
                { documentId: 'glyph:a', bytes: new Uint8Array([4, 5, 6]) }
            ]);
            await Promise.resolve();
            expect(posted).toHaveLength(1);
            expect(posted[0].type).toBe('seedYdoc');
            expect(posted[0].preserveLocalFont).toBeUndefined();

            fc.handleWorkerMessage({
                data: { id: posted[0].id, type: posted[0].type, success: true }
            });
            await seedPromise;

            const replacePromise = fc.replaceWorkerDocuments([
                { documentId: 'glyph:a', bytes: new Uint8Array([7, 8, 9]) }
            ]);
            await Promise.resolve();
            expect(posted).toHaveLength(2);
            expect(posted[1].type).toBe('replaceYdocDocuments');
            expect(posted[1].preserveLocalFont).toBeUndefined();

            fc.handleWorkerMessage({
                data: { id: posted[1].id, type: posted[1].type, success: true }
            });
            await replacePromise;
        } finally {
            window.fontManager = previousFontManager;
        }
    });

    test('CW-254: default FontCompilation still sends preserveLocalFont: true when isLocalSparseFont() is true', async () => {
        const previousFontManager = window.fontManager;
        window.fontManager = {
            isLocalSparseFont: jest.fn(() => true)
        };
        try {
            const fc = new FontCompilation();
            const posted = [];
            fc.worker = {
                postMessage: jest.fn((message) => {
                    posted.push(message);
                })
            };
            fc.isInitialized = true;

            const seedPromise = fc.seedWorkerDocumentSet([
                { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) },
                { documentId: 'glyph:a', bytes: new Uint8Array([4, 5, 6]) }
            ]);
            await Promise.resolve();
            expect(posted).toHaveLength(1);
            expect(posted[0].type).toBe('seedYdoc');
            expect(posted[0].preserveLocalFont).toBe(true);

            fc.handleWorkerMessage({
                data: { id: posted[0].id, type: posted[0].type, success: true }
            });
            await seedPromise;

            const replacePromise = fc.replaceWorkerDocuments([
                { documentId: 'glyph:a', bytes: new Uint8Array([7, 8, 9]) }
            ]);
            await Promise.resolve();
            expect(posted).toHaveLength(2);
            expect(posted[1].type).toBe('replaceYdocDocuments');
            expect(posted[1].preserveLocalFont).toBe(true);

            fc.handleWorkerMessage({
                data: { id: posted[1].id, type: posted[1].type, success: true }
            });
            await replacePromise;
        } finally {
            window.fontManager = previousFontManager;
        }
    });

    test('CW-255: failing requestWorkerFontOpen preserves seeded workerDocCacheState and never poisons it; succeeding open resets tracking', async () => {
        const previousWorker = fontCompilation.worker;
        const previousIsInitialized = fontCompilation.isInitialized;
        const posted = [];
        fontCompilation.worker = {
            postMessage: jest.fn((message) => {
                posted.push(message);
            }),
            onmessage: (e) => fontCompilation.handleWorkerMessage(e)
        };
        fontCompilation.isInitialized = true;
        fontCompilation.resetWorkerDocumentTracking();

        const replySuccess = (index, extra = {}) => {
            const msg = posted[index];
            fontCompilation.handleWorkerMessage({
                data: {
                    id: msg.id,
                    type: msg.type,
                    success: true,
                    ...extra
                }
            });
        };
        const replyError = (index, error) => {
            const msg = posted[index];
            fontCompilation.handleWorkerMessage({
                data: {
                    id: msg.id,
                    type: msg.type,
                    error
                }
            });
        };

        try {
            // Seed the live font's worker documents to 'ready'.
            const seedPromise = fontCompilation.seedWorkerDocumentSet([
                { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) },
                { documentId: 'glyph:a', bytes: new Uint8Array([4, 5, 6]) }
            ]);
            await Promise.resolve();
            replySuccess(0);
            await seedPromise;

            expect(fontCompilation.workerDocCacheState.kind).toBe('ready');
            expect(fontCompilation.hasSeededWorkerDocuments()).toBe(true);
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(true);
            const readyEpoch = fontCompilation.workerDocCacheState.epoch;

            // 1. Failing openFont must NOT reset or poison workerDocCacheState.
            const failedOpen = requestOpenFontConversion({
                filename: 'broken.babelfont',
                contents: '{ bad json'
            });
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(posted[1].type).toBe('openFont');
            // Still seeded while in flight.
            expect(fontCompilation.hasSeededWorkerDocuments()).toBe(true);

            replyError(1, 'Failed to parse .babelfont JSON');
            await expect(failedOpen).rejects.toThrow(
                'Failed to parse .babelfont JSON'
            );
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(fontCompilation.workerDocCacheState.kind).toBe('ready');
            expect(fontCompilation.workerDocCacheState.epoch).toBe(readyEpoch);
            expect(fontCompilation.hasSeededWorkerDocuments()).toBe(true);
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(true);
            expect(fontCompilation.workerHoldsDocument('font-core')).toBe(true);

            // 2. Failing openFontSparse must NOT reset or poison workerDocCacheState.
            const failedSparse = requestOpenFontSparse({
                filename: 'broken.glyphs',
                contents: 'corrupt'
            });
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(posted[2].type).toBe('openFontSparse');
            replyError(2, 'Failed to load .glyphs file');
            await expect(failedSparse).rejects.toThrow(
                'Failed to load .glyphs file'
            );
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(fontCompilation.workerDocCacheState.kind).toBe('ready');
            expect(fontCompilation.workerDocCacheState.epoch).toBe(readyEpoch);
            expect(fontCompilation.hasSeededWorkerDocuments()).toBe(true);
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(true);

            // 3. Succeeding openFont with preserveWorkerCache: true preserves tracking.
            const preserveOpen = requestOpenFontConversion({
                filename: 'reload.babelfont',
                contents: '{}',
                preserveWorkerCache: true
            });
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(posted[3].type).toBe('openFont');
            expect(posted[3].preserveWorkerCache).toBe(true);
            replySuccess(3, { babelfontJson: '{}' });
            await expect(preserveOpen).resolves.toBe('{}');

            expect(fontCompilation.workerDocCacheState.kind).toBe('ready');
            expect(fontCompilation.hasSeededWorkerDocuments()).toBe(true);

            // 4. Succeeding openFont without preserveWorkerCache resets tracking cleanly.
            const goodOpen = requestOpenFontConversion({
                filename: 'next.babelfont',
                contents: '{}'
            });
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(posted[4].type).toBe('openFont');
            replySuccess(4, { babelfontJson: '{"upm":1000}' });
            await expect(goodOpen).resolves.toBe('{"upm":1000}');

            expect(fontCompilation.workerDocCacheState.kind).toBe('unseeded');
            expect(fontCompilation.workerDocCacheState.epoch).toBe(
                readyEpoch + 1
            );
            expect(fontCompilation.hasSeededWorkerDocuments()).toBe(false);
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(false);
            expect(fontCompilation.workerHoldsDocument('font-core')).toBe(
                false
            );
        } finally {
            fontCompilation.resetWorkerDocumentTracking();
            fontCompilation.worker = previousWorker;
            fontCompilation.isInitialized = previousIsInitialized;
        }
    });
});
