/**
 * Mega-Round 28 compile-pipeline regression tests:
 *  - #1376.7: `clearCache` resets `lastAppliedCompileFeatureOverlay` in
 *             `fontc-worker.ts` so a subsequent compile re-applies the overlay
 *             in WASM instead of skipping `set_compile_feature_overlay`.
 *  - #1376.8: `compile` handler emits zero unconditional `type: 'debug'`
 *             `postMessage` chatter.
 */

describe('Mega-Round 28 fontc-worker regressions', () => {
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
            reset_ydoc_set: jest.fn()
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

    test('#1376.7 & #1376.8: clearCache resets feature overlay sentinel and compile emits no debug postMessages', async () => {
        const { posted, wasmMocks, onmessage } = loadMockedWorker();
        expect(typeof onmessage).toBe('function');

        await onmessage({ data: { type: 'init' } });
        posted.length = 0;

        await onmessage({
            data: {
                type: 'compile',
                id: 1,
                babelfontJson: '{}',
                options: {},
                featureOverlay: 'feature kern { pos A A -10; } kern;'
            }
        });

        // #1376.8: zero `type: 'debug'` chatter on normal compile.
        expect(posted.filter((m) => m?.type === 'debug')).toHaveLength(0);
        expect(posted.filter((m) => m?.type === 'compiled')).toHaveLength(1);
        expect(wasmMocks.set_compile_feature_overlay).toHaveBeenCalledTimes(1);
        expect(wasmMocks.set_compile_feature_overlay).toHaveBeenLastCalledWith(
            'feature kern { pos A A -10; } kern;'
        );

        // #1376.7: clearCache resets both Rust caches and JS overlay sentinel so
        // the next compile with the same overlay text re-applies it in WASM.
        await onmessage({ data: { type: 'clearCache', id: 2 } });
        expect(wasmMocks.reset_ydoc_set).toHaveBeenCalledTimes(1);

        await onmessage({
            data: {
                type: 'compile',
                id: 3,
                babelfontJson: '{}',
                options: {},
                featureOverlay: 'feature kern { pos A A -10; } kern;'
            }
        });
        expect(wasmMocks.set_compile_feature_overlay).toHaveBeenCalledTimes(2);
    });
});
