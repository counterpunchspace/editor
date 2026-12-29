/**
 * Mega-Round 30 compile-pipeline regression tests:
 *  - #1425.4: `clearCache` resets worker document tracking synchronously before
 *             posting so a pipelined `seedYdoc` posted while `clearCache` is in
 *             flight is not invalidated when `clearCache` resolves.
 *  - #1425.5: `clearCache` and `getMemoryStats` on a cold worker do not trigger
 *             Protocol 2 WASM auto-initialization (`init()`).
 *  - #1425.6: `processCommittedEdit` aborts cleanly without throwing or
 *             poisoning a newly opened font if `fontManager.currentFont` is
 *             closed or switched while waiting for compile completion.
 */

describe('Mega-Round 30 compile-pipeline regressions', () => {
    const originalSelf = global.self;
    const originalSharedArrayBuffer = global.SharedArrayBuffer;

    afterEach(() => {
        global.self = originalSelf;
        global.SharedArrayBuffer = originalSharedArrayBuffer;
        jest.useRealTimers();
        jest.resetModules();
    });

    function loadMockedWorker() {
        jest.resetModules();
        const posted = [];
        const wasmMocks = {
            __esModule: true,
            default: jest.fn().mockResolvedValue(undefined),
            version: jest.fn(() => '0.1.0-test'),
            reset_ydoc_set: jest.fn(),
            get_cache_memory_stats: jest.fn(() =>
                JSON.stringify({ linearMemoryBytes: 1024, items: [] })
            )
        };

        jest.doMock('../wasm-dist/babelfont_fontc_web.js', () => wasmMocks);
        jest.doMock('../js/perf-timeline', () => ({
            timelineMark: jest.fn(),
            timelineSpanStart: jest.fn(() => 'span-1'),
            timelineSpanEnd: jest.fn()
        }));
        jest.doMock('../js/change-bridge-ydoc', () => ({
            ensureCoreUpdateHasGlyphsMap: jest.fn((b) => b)
        }));

        if (typeof global.SharedArrayBuffer === 'undefined') {
            global.SharedArrayBuffer = ArrayBuffer;
        }
        global.self = {
            postMessage: jest.fn((msg) => {
                posted.push(msg);
            }),
            onmessage: null
        };

        require('../js/fontc-worker.ts');
        return { posted, wasmMocks, onmessage: global.self.onmessage };
    }

    test('#1425.4: pipelined clearCache followed by seedYdoc keeps workerCacheDocumentReady true', async () => {
        jest.resetModules();
        const { fontCompilation } = require('../js/font-compilation.ts');
        const sent = [];
        fontCompilation.worker = {
            postMessage: jest.fn((msg) => {
                sent.push(msg);
            })
        };
        fontCompilation.isInitialized = true;
        fontCompilation.setWorkerCacheDocumentReady(true);
        fontCompilation._workerDocCacheState = {
            kind:
                fontCompilation.workerDocCacheState.kind === 'ready'
                    ? 'ready'
                    : 'mutating',
            epoch: fontCompilation.workerDocCacheState.epoch,
            replaceEpoch: fontCompilation.workerDocCacheState.replaceEpoch,
            seeded: true,
            inFlight: 0,
            queuedMirrors: 0,
            loadedIds:
                fontCompilation.workerDocCacheState.loadedIds ?? new Set()
        };

        const clearPromise = fontCompilation.sendMessage({
            type: 'clearCache'
        });
        expect(fontCompilation.hasWorkerCacheDocument()).toBe(false);
        expect(fontCompilation.hasSeededWorkerDocuments()).toBe(false);

        const seedPromise = fontCompilation.sendMessage({
            type: 'seedYdoc',
            documents: [
                { documentId: 'font-core', state: new Uint8Array([1, 2, 3]) }
            ]
        });

        expect(sent.map((m) => m.type)).toEqual(['clearCache', 'seedYdoc']);
        const [clearMsg, seedMsg] = sent;

        // Worker responds in FIFO order: clearCache first, then seedYdoc.
        fontCompilation.handleWorkerMessage({
            data: { id: clearMsg.id, type: 'clearCache', success: true }
        });
        await clearPromise;

        fontCompilation.handleWorkerMessage({
            data: { id: seedMsg.id, type: 'seedYdoc', success: true }
        });
        await seedPromise;

        expect(fontCompilation.hasWorkerCacheDocument()).toBe(true);
        expect(fontCompilation.workerHoldsDocument('font-core')).toBe(true);
    });

    test('#1425.5: clearCache and getMemoryStats on a cold worker skip WASM init()', async () => {
        const { posted, wasmMocks, onmessage } = loadMockedWorker();

        await onmessage({ data: { type: 'clearCache', id: 1 } });
        await onmessage({ data: { type: 'getMemoryStats', id: 2 } });

        expect(wasmMocks.default).not.toHaveBeenCalled();
        expect(wasmMocks.reset_ydoc_set).not.toHaveBeenCalled();
        expect(wasmMocks.get_cache_memory_stats).not.toHaveBeenCalled();

        expect(posted).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    id: 1,
                    type: 'clearCache',
                    success: true
                }),
                expect.objectContaining({
                    id: 2,
                    type: 'getMemoryStats',
                    rust: null
                })
            ])
        );
    });

    test('#1425.6: processCommittedEdit aborts cleanly if currentFont closes or switches during waitForCompletion', async () => {
        jest.useFakeTimers();
        jest.resetModules();
        const {
            processCommittedEdit,
            reset
        } = require('../js/compiled-edit-funnel.ts');

        const makeFont = () => ({
            documentState: { changeVersion: 1 },
            compileRequestVersion: 1,
            requestRecompileWithoutDataChange: jest.fn(function () {
                this.compileRequestVersion += 1;
            })
        });

        const oldFont = makeFont();
        const newFont = makeFont();
        window.fontManager = {
            currentFont: oldFont,
            editingFont: {},
            forceFullEditingCacheRefresh: false,
            clearEditingCompileContext: jest.fn()
        };
        window.autoCompileManager = {
            checkAndSchedule: jest.fn(),
            forceTrigger: jest.fn().mockResolvedValue(undefined)
        };

        // Case 1: font closes (currentFont = null) while waiting.
        const closePromise = processCommittedEdit('change-bridge-local', null, {
            waitForCompletion: true
        });
        window.fontManager.currentFont = null;
        jest.advanceTimersByTime(4500);
        await expect(closePromise).resolves.toBeUndefined();
        expect(window.fontManager.forceFullEditingCacheRefresh).toBe(false);

        // Case 2: font switches (currentFont = newFont) while waiting.
        window.fontManager.currentFont = oldFont;
        const switchPromise = processCommittedEdit(
            'change-bridge-local',
            null,
            { waitForCompletion: true }
        );
        window.fontManager.currentFont = newFont;
        jest.advanceTimersByTime(4500);
        await expect(switchPromise).resolves.toBeUndefined();
        expect(
            newFont.requestRecompileWithoutDataChange
        ).not.toHaveBeenCalled();
        expect(window.fontManager.forceFullEditingCacheRefresh).toBe(false);

        reset();
    });
});
