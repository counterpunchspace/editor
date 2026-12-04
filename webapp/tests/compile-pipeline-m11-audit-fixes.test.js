/**
 * Mega-Round 11 compile-pipeline audit regression tests:
 *  - #898.2: Skipped applyYjsUpdate preserves preview closure sentinels in fontc-worker
 *  - #898.4: FontCompilation.compileBinaryFont waits on awaitWorkerDocumentReadyForCompile()
 *  - #898.5: FontCompilation.initialize() cleans up worker & listener on init timeout/failure
 *  - #898.8: compileFromLastLayoutClosureWithReprime supports generic return (string fontHash)
 *            and fontc-worker clears __cpPerfTraceContext in finally
 */

describe('Mega-Round 11 compile-pipeline hardening regressions', () => {
    describe('#898.4: compileBinaryFont drains queued shard replaces', () => {
        test('compileBinaryFont awaits awaitWorkerDocumentReadyForCompile before sending compileBinaryFont', async () => {
            jest.resetModules();
            const { FontCompilation } = require('../js/font-compilation');
            const fc = new FontCompilation({ connectInterpolation: false });
            fc.isInitialized = true;
            fc.worker = { postMessage: jest.fn() };
            fc.setWorkerCacheDocumentReady(true);

            const events = [];
            const origReady = fc.awaitWorkerDocumentReadyForCompile.bind(fc);
            fc.awaitWorkerDocumentReadyForCompile = jest.fn(async () => {
                events.push('awaitWorkerDocumentReadyForCompile');
                return origReady();
            });
            fc.awaitWorkerDocumentSync = jest.fn(async () => {
                events.push('awaitWorkerDocumentSync');
            });
            fc.sendMessage = jest.fn(async (msg) => {
                events.push(`sendMessage:${msg.type}`);
                return {
                    fontHash: 'abc123',
                    filename: 'analysis-font.ttf',
                    time_taken: 5
                };
            });

            const result = await fc.compileBinaryFont(
                'full',
                'analysis-font.ttf',
                {
                    awaitWorkerDocumentSync: async () => {},
                    hasWorkerCacheDocument: () => true,
                    getWorkerCacheUpdatePromise: () => null,
                    getFontRevisionKey: () => 'rev-1'
                }
            );

            expect(result.fontHash).toBe('abc123');
            expect(fc.awaitWorkerDocumentReadyForCompile).toHaveBeenCalled();
            expect(events.indexOf('awaitWorkerDocumentReadyForCompile')).toBe(
                0
            );
            expect(events[events.length - 1]).toBe(
                'sendMessage:compileBinaryFont'
            );
        });
    });

    describe('#898.5: performInitialize cleans up worker and listener on failure/timeout', () => {
        let origWorker;
        let origSharedArrayBuffer;

        beforeEach(() => {
            jest.resetModules();
            jest.useFakeTimers();
            origWorker = global.Worker;
            origSharedArrayBuffer = global.SharedArrayBuffer;
            global.SharedArrayBuffer = ArrayBuffer;
        });

        afterEach(() => {
            jest.useRealTimers();
            global.Worker = origWorker;
            global.SharedArrayBuffer = origSharedArrayBuffer;
        });

        test('terminates created worker, removes checkReady listener, and clears this.worker on timeout', async () => {
            const { FontCompilation } = require('../js/font-compilation');

            const listeners = new Set();
            const terminate = jest.fn();
            const removeEventListener = jest.fn((type, fn) => {
                if (type === 'message') {
                    listeners.delete(fn);
                }
            });
            const addEventListener = jest.fn((type, fn) => {
                if (type === 'message') {
                    listeners.add(fn);
                }
            });

            global.Worker = jest.fn(() => ({
                onmessage: null,
                onerror: null,
                addEventListener,
                removeEventListener,
                postMessage: jest.fn(),
                terminate
            }));

            const fc = new FontCompilation({ connectInterpolation: false });

            const initPromise = fc.initialize();
            await jest.advanceTimersByTimeAsync(30001);
            const ok = await initPromise;

            expect(ok).toBe(false);
            expect(fc.isInitialized).toBe(false);
            expect(fc.worker).toBeNull();
            expect(fc.supportsFusedPreviewCompile()).toBe(false);
            expect(terminate).toHaveBeenCalledTimes(1);
            expect(removeEventListener).toHaveBeenCalledWith(
                'message',
                expect.any(Function)
            );
            expect(listeners.size).toBe(0);
        });
    });

    describe('#898.2 & #898.8: fontc-worker trace cleanup and generic reprime', () => {
        let origPostMessage;
        let origSharedArrayBuffer;

        beforeEach(() => {
            jest.resetModules();
            origPostMessage = self.postMessage;
            origSharedArrayBuffer = global.SharedArrayBuffer;
            global.SharedArrayBuffer = ArrayBuffer;
            self.postMessage = jest.fn();
        });

        afterEach(() => {
            self.postMessage = origPostMessage;
            global.SharedArrayBuffer = origSharedArrayBuffer;
            delete globalThis.__cpPerfTraceContext;
        });

        test('compileFromLastLayoutClosureWithReprime returns string fontHash for compileDebugCached', () => {
            jest.doMock('../wasm-dist/babelfont_fontc_web.js', () => ({
                __esModule: true,
                default: jest.fn().mockResolvedValue(undefined),
                version: jest.fn(() => 'test')
            }));
            const {
                compileFromLastLayoutClosureWithReprime
            } = require('../js/fontc-worker');

            let attempts = 0;
            const onReprime = jest.fn();
            const hash = compileFromLastLayoutClosureWithReprime(
                { skip_features: false },
                '',
                ['A', 'B'],
                () => {
                    attempts += 1;
                    if (attempts === 1) {
                        throw new Error(
                            'No primed debug layout closure. Call prime_debug_layout_closure_cache() first.'
                        );
                    }
                    return 'deadbeef';
                },
                (_key, glyphsJson) => {
                    expect(JSON.parse(glyphsJson)).toEqual(['A', 'B']);
                    return 2;
                },
                onReprime
            );

            expect(hash).toBe('deadbeef');
            expect(attempts).toBe(2);
            expect(onReprime).toHaveBeenCalledWith(2);
        });

        test('clears __cpPerfTraceContext in onmessage finally and preserves preview closure on skipped applyYjsUpdate', async () => {
            const primePreviewMock = jest.fn(() => 2);
            const compilePreviewMock = jest.fn(() => new Uint8Array([1, 2, 3]));
            const applyYjsMock = jest.fn(() =>
                JSON.stringify({
                    changedGlyphs: [],
                    changedLayerIds: [],
                    skipped: 'font_deps_document'
                })
            );
            jest.doMock('../wasm-dist/babelfont_fontc_web.js', () => ({
                __esModule: true,
                default: jest.fn().mockResolvedValue(undefined),
                version: jest.fn(() => 'test'),
                set_compile_feature_overlay: jest.fn(),
                prime_preview_layout_closure_cache: primePreviewMock,
                compile_preview_cached_font_from_last_layout_closure:
                    compilePreviewMock,
                apply_yjs_update: applyYjsMock
            }));

            require('../js/fontc-worker');

            await self.onmessage({ data: { type: 'init' } });
            expect(globalThis.__cpPerfTraceContext).toBeUndefined();

            // Prime preview closure on first preview compile
            await self.onmessage({
                data: {
                    type: 'compileEditingCached',
                    id: 1,
                    babelfontJson: '__incremental_drawing__',
                    options: {},
                    subsetKey: 'A',
                    layoutClosureKey: 'A\u001e',
                    subsetGlyphs: ['A'],
                    fontRevisionKey: '1',
                    _usePreviewDrawingOverlay: true
                }
            });
            expect(primePreviewMock).toHaveBeenCalledTimes(1);
            expect(globalThis.__cpPerfTraceContext).toBeUndefined();

            // Skipped font-deps update must NOT clear preview closure sentinels
            await self.onmessage({
                data: {
                    type: 'applyYjsUpdate',
                    id: 2,
                    documentId: 'font-deps',
                    update: new Uint8Array([0, 0])
                }
            });
            expect(globalThis.__cpPerfTraceContext).toBeUndefined();

            // Second preview compile at same subsetKey should reuse primed preview closure
            await self.onmessage({
                data: {
                    type: 'compileEditingCached',
                    id: 3,
                    babelfontJson: '__incremental_drawing__',
                    options: {},
                    subsetKey: 'A',
                    layoutClosureKey: 'A\u001e',
                    subsetGlyphs: ['A'],
                    fontRevisionKey: '2',
                    _usePreviewDrawingOverlay: true
                }
            });
            expect(primePreviewMock).toHaveBeenCalledTimes(1);
            expect(compilePreviewMock).toHaveBeenCalledTimes(2);
            expect(globalThis.__cpPerfTraceContext).toBeUndefined();
        });
    });
});
