/**
 * Mega-Round 29 compile-pipeline regression tests:
 *  - #1396.1: `resetWorkerClosureSentinels` resets `lastAppliedCompileFeatureOverlay`
 *             to `null` so a subsequent compile with `featureOverlay: ''` still
 *             calls `set_compile_feature_overlay('')` after `storeFontJson`,
 *             `seedYdoc({ preserveLocalFont: true })`, or `replaceYdocDocuments`.
 *  - #1396.2: `clearCache` closes `workerCacheDocumentReady` synchronously and
 *             tracks via `trackWorkerDocumentSync`; `seedYdoc` fences any
 *             in-flight `replaceYdocDocuments` flush so stale rejections/resolves
 *             cannot poison the newly seeded worker.
 */

describe('Mega-Round 29 compile-pipeline regressions', () => {
    const originalSelf = global.self;
    const originalSharedArrayBuffer = global.SharedArrayBuffer;

    afterEach(() => {
        global.self = originalSelf;
        global.SharedArrayBuffer = originalSharedArrayBuffer;
        jest.resetModules();
    });

    function loadMockedWorker() {
        jest.resetModules();
        const posted = [];
        const wasmMocks = {
            __esModule: true,
            default: jest.fn().mockResolvedValue(undefined),
            version: jest.fn(() => '0.1.0-test'),
            compile_babelfont: jest.fn(() => new Uint8Array([0, 1, 0, 0])),
            set_compile_feature_overlay: jest.fn(),
            store_font: jest.fn(),
            reset_ydoc_set: jest.fn(),
            reset_ydoc_set_preserving_font_cache: jest.fn(),
            seed_ydoc_document: jest.fn(),
            merge_ydoc_set_into_font_cache: jest.fn(),
            rebuild_caches_from_ydoc_set: jest.fn()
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

    test('#1396.1: compile with empty featureOverlay resyncs Rust after storeFontJson, seedYdoc(preserveLocalFont), and replaceYdocDocuments', async () => {
        const { wasmMocks, onmessage } = loadMockedWorker();
        await onmessage({ data: { type: 'init' } });

        // Stage a non-empty compile feature overlay.
        await onmessage({
            data: {
                type: 'compile',
                id: 1,
                babelfontJson: '{}',
                options: {},
                featureOverlay: 'pos mark @A <anchor 0 0> mark @B;'
            }
        });
        expect(wasmMocks.set_compile_feature_overlay).toHaveBeenCalledTimes(1);

        // 1. storeFontJson does not clear Rust COMPILE_FEATURE_OVERLAY, so a
        //    subsequent compile with empty overlay must still call
        //    set_compile_feature_overlay('').
        await onmessage({
            data: {
                type: 'storeFontJson',
                id: 2,
                babelfontJson: '{"upm":1000}'
            }
        });
        await onmessage({
            data: {
                type: 'compile',
                id: 3,
                babelfontJson: '{}',
                options: {},
                featureOverlay: ''
            }
        });
        expect(wasmMocks.set_compile_feature_overlay).toHaveBeenCalledTimes(2);
        expect(wasmMocks.set_compile_feature_overlay).toHaveBeenLastCalledWith(
            ''
        );

        // 2. seedYdoc with preserveLocalFont: true also leaves Rust
        //    COMPILE_FEATURE_OVERLAY untouched; next empty-overlay compile
        //    must resync.
        await onmessage({
            data: {
                type: 'seedYdoc',
                id: 4,
                preserveLocalFont: true,
                documents: [
                    {
                        documentId: 'font-core',
                        state: new Uint8Array([1, 2, 3])
                    }
                ]
            }
        });
        await onmessage({
            data: {
                type: 'compile',
                id: 5,
                babelfontJson: '{}',
                options: {},
                featureOverlay: ''
            }
        });
        expect(wasmMocks.set_compile_feature_overlay).toHaveBeenCalledTimes(3);
        expect(wasmMocks.set_compile_feature_overlay).toHaveBeenLastCalledWith(
            ''
        );

        // 3. replaceYdocDocuments with a non-glyph shard resets sentinels
        //    without clearing Rust COMPILE_FEATURE_OVERLAY; next empty-overlay
        //    compile must resync.
        await onmessage({
            data: {
                type: 'replaceYdocDocuments',
                id: 6,
                documents: [
                    {
                        documentId: 'features',
                        state: new Uint8Array([4, 5, 6])
                    }
                ]
            }
        });
        await onmessage({
            data: {
                type: 'compile',
                id: 7,
                babelfontJson: '{}',
                options: {},
                featureOverlay: ''
            }
        });
        expect(wasmMocks.set_compile_feature_overlay).toHaveBeenCalledTimes(4);
        expect(wasmMocks.set_compile_feature_overlay).toHaveBeenLastCalledWith(
            ''
        );
    });

    test('#1396.2a: clearCache closes workerCacheDocumentReady synchronously and tracks document sync', async () => {
        jest.resetModules();
        const { FontCompilation } = require('../js/font-compilation.ts');
        const fc = new FontCompilation({ connectInterpolation: false });
        const posted = [];
        fc.worker = {
            postMessage: jest.fn((msg) => posted.push(msg))
        };
        fc.isInitialized = true;
        fc.setWorkerCacheDocumentReady(true);

        const clearPromise = fc.sendMessage({ type: 'clearCache' });
        expect(fc.hasWorkerCacheDocument()).toBe(false);
        expect(fc.hasPendingWorkerDocumentSync()).toBe(true);

        const msg = posted[0];
        fc.handleWorkerMessage({
            data: { id: msg.id, type: 'clearCache', success: true }
        });
        await clearPromise;
        await fc.awaitWorkerDocumentSync();

        expect(fc.hasWorkerCacheDocument()).toBe(false);
        expect(fc.hasPendingWorkerDocumentSync()).toBe(false);
    });

    test('#1396.2b: seedYdoc fences an in-flight pre-seed replaceYdocDocuments rejection and late resolve', async () => {
        jest.resetModules();
        const { FontCompilation } = require('../js/font-compilation.ts');
        const fc = new FontCompilation({ connectInterpolation: false });
        const posted = [];
        fc.worker = {
            postMessage: jest.fn((msg) => posted.push(msg))
        };
        fc.isInitialized = true;
        fc._workerDocCacheState = {
            kind:
                fc.workerDocCacheState.kind === 'ready' ? 'ready' : 'mutating',
            epoch: fc.workerDocCacheState.epoch,
            replaceEpoch: fc.workerDocCacheState.replaceEpoch,
            seeded: true,
            inFlight: 0,
            queuedMirrors: 0,
            loadedIds: fc.workerDocCacheState.loadedIds ?? new Set()
        };
        fc.setWorkerCacheDocumentReady(true);

        // Start a replaceYdocDocuments in flight.
        const staleReplace = fc.sendMessage({
            type: 'replaceYdocDocuments',
            documents: [
                {
                    documentId: 'glyph:stale',
                    state: new Uint8Array([1, 2, 3, 4])
                }
            ]
        });
        const replaceMsg = posted.find(
            (m) => m.type === 'replaceYdocDocuments'
        );
        expect(replaceMsg).toBeDefined();

        // Now issue a full seedYdoc before the stale replace settles.
        const seedPromise = fc.sendMessage({
            type: 'seedYdoc',
            documents: [
                {
                    documentId: 'font-core',
                    state: new Uint8Array([9, 8, 7, 6])
                }
            ]
        });
        const seedMsg = posted.find((m) => m.type === 'seedYdoc');
        expect(seedMsg).toBeDefined();

        // Seed succeeds first, then the superseded replace rejects.
        fc.handleWorkerMessage({
            data: { id: seedMsg.id, type: 'seedYdoc', success: true }
        });
        await seedPromise;

        fc.handleWorkerMessage({
            data: {
                id: replaceMsg.id,
                type: 'replaceYdocDocuments',
                error: 'stale shard error'
            }
        });
        await expect(staleReplace).rejects.toThrow('stale shard error');

        // The newly seeded worker must remain ready and seeded, without the stale shard.
        expect(fc.hasWorkerCacheDocument()).toBe(true);
        expect(fc.hasSeededWorkerDocuments()).toBe(true);
        expect(fc.workerHoldsDocument('font-core')).toBe(true);
        expect(fc.workerHoldsDocument('glyph:stale')).toBe(false);
    });
});
