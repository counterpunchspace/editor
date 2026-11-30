/**
 * Mega-Round 25 compile-pipeline regression tests:
 *  - #1295.6: `fontc-worker.ts` serializes `self.onmessage` in strict FIFO
 *             order so a message posted while `await initializeWasm()` is still
 *             pending neither races `requireInitialized` nor clobbers
 *             `globalThis.__cpPerfTraceContext` (preserving CW-48 cleanup).
 */

describe('Mega-Round 25 compile-pipeline regressions', () => {
    describe('#1295.6: fontc-worker serializes onmessage across async WASM init', () => {
        let origPostMessage;
        let origSharedArrayBuffer;

        beforeEach(() => {
            jest.resetModules();
            origPostMessage = self.postMessage;
            origSharedArrayBuffer = global.SharedArrayBuffer;
            global.SharedArrayBuffer = ArrayBuffer;
            self.postMessage = jest.fn();
            delete globalThis.__cpPerfTraceContext;
        });

        afterEach(() => {
            self.postMessage = origPostMessage;
            global.SharedArrayBuffer = origSharedArrayBuffer;
            delete globalThis.__cpPerfTraceContext;
        });

        test('queues compileEditingCached behind in-flight init and preserves CW-48 trace cleanup', async () => {
            let resolveInit;
            const initPromise = new Promise((resolve) => {
                resolveInit = resolve;
            });
            const observedTraceIds = [];

            const wasmMock = {
                __esModule: true,
                default: jest.fn(() => initPromise),
                version: jest.fn(() => {
                    observedTraceIds.push(
                        globalThis.__cpPerfTraceContext?.traceId
                    );
                    return 'test-25.0';
                }),
                set_compile_feature_overlay: jest.fn(),
                prime_layout_closure_cache: jest.fn(() => {
                    observedTraceIds.push(
                        globalThis.__cpPerfTraceContext?.traceId
                    );
                    return 1;
                }),
                compile_cached_font_from_last_layout_closure: jest.fn(() => {
                    observedTraceIds.push(
                        globalThis.__cpPerfTraceContext?.traceId
                    );
                    return new Uint8Array([0, 1, 0, 0]);
                })
            };

            jest.doMock('../wasm-dist/babelfont_fontc_web.js', () => wasmMock);
            require('../js/fontc-worker');

            // Post `init` and `compileEditingCached` back-to-back before `init()` resolves.
            const initDone = self.onmessage({
                data: {
                    type: 'init',
                    id: 1,
                    traceContext: { traceId: 'trace-init' }
                }
            });
            const compileDone = self.onmessage({
                data: {
                    type: 'compileEditingCached',
                    id: 2,
                    babelfontJson: '__incremental_drawing__',
                    options: {},
                    subsetKey: 'A',
                    layoutClosureKey: 'A',
                    subsetGlyphs: ['A'],
                    fontRevisionKey: 'rev-1',
                    traceContext: { traceId: 'trace-compile' }
                }
            });

            // Yield a few microtasks while init is still pending; compile must not fail early.
            await Promise.resolve();
            await Promise.resolve();
            expect(self.postMessage).not.toHaveBeenCalled();

            resolveInit(undefined);
            await Promise.all([initDone, compileDone]);

            // FIFO ordering: ready arrives before compiled, with zero 'Worker not initialized' errors.
            const postedTypes = self.postMessage.mock.calls.map(
                ([msg]) => msg.type
            );
            expect(postedTypes).toEqual(['ready', 'compiled']);
            expect(observedTraceIds).toEqual([
                'trace-init',
                'trace-compile',
                'trace-compile'
            ]);
            // CW-48: global trace context is cleaned up in finally.
            expect(globalThis.__cpPerfTraceContext).toBeUndefined();
        });
    });
});
