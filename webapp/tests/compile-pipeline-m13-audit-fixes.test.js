/**
 * Mega-Round 13 compile-pipeline regression tests:
 *  - #959.4: glyph-only replaceYdocDocuments routes through O(k)
 *            patch_seeded_glyph_shards_into_font_cache on cloud fonts too,
 *            while non-glyph shards still call rebuild_caches_from_ydoc_set
 *            (cloud) or merge_ydoc_set_into_font_cache (local sparse).
 *  - #959.7: auto-compile-manager checkAndSchedule triggers via microtask
 *            without spawning redundant setTimeout(0) timers, while still
 *            draining mid-flight edits (CW-55).
 */

describe('Mega-Round 13 compile-pipeline regressions', () => {
    describe('#959.4: fontc-worker glyph-only replaceYdocDocuments on cloud fonts', () => {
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
        });

        function setupWorker(wasmOverrides = {}) {
            const wasmMock = {
                __esModule: true,
                default: jest.fn().mockResolvedValue(undefined),
                version: jest.fn(() => 'test-1.0'),
                reset_ydoc_set: jest.fn(),
                reset_ydoc_set_preserving_font_cache: jest.fn(),
                seed_ydoc_document: jest.fn(),
                rebuild_caches_from_ydoc_set: jest.fn(),
                merge_ydoc_set_into_font_cache: jest.fn(),
                patch_seeded_glyph_shards_into_font_cache: jest.fn(),
                ...wasmOverrides
            };
            jest.doMock('../wasm-dist/babelfont_fontc_web.js', () => wasmMock);
            require('../js/fontc-worker');
            return wasmMock;
        }

        test('cloud glyph-only replaceYdocDocuments uses patch_seeded_glyph_shards_into_font_cache instead of full rebuild', async () => {
            const wasm = setupWorker();
            await self.onmessage({ data: { type: 'init' } });

            await self.onmessage({
                data: {
                    type: 'replaceYdocDocuments',
                    id: 1,
                    preserveLocalFont: false,
                    documents: [
                        {
                            documentId: 'glyph:gid-a',
                            state: new Uint8Array([1, 2, 3])
                        },
                        {
                            documentId: 'glyph:gid-b',
                            state: new Uint8Array([4, 5, 6])
                        }
                    ]
                }
            });

            expect(
                wasm.patch_seeded_glyph_shards_into_font_cache
            ).toHaveBeenCalledTimes(1);
            expect(
                wasm.patch_seeded_glyph_shards_into_font_cache
            ).toHaveBeenCalledWith(JSON.stringify(['gid-a', 'gid-b']));
            expect(wasm.rebuild_caches_from_ydoc_set).not.toHaveBeenCalled();
            expect(wasm.merge_ydoc_set_into_font_cache).not.toHaveBeenCalled();
        });

        test('cloud replaceYdocDocuments with non-glyph shard still calls rebuild_caches_from_ydoc_set', async () => {
            const wasm = setupWorker();
            await self.onmessage({ data: { type: 'init' } });

            await self.onmessage({
                data: {
                    type: 'replaceYdocDocuments',
                    id: 2,
                    preserveLocalFont: false,
                    documents: [
                        {
                            documentId: 'features',
                            state: new Uint8Array([1, 2, 3])
                        },
                        {
                            documentId: 'glyph:gid-a',
                            state: new Uint8Array([4, 5, 6])
                        }
                    ]
                }
            });

            expect(wasm.rebuild_caches_from_ydoc_set).toHaveBeenCalledTimes(1);
            expect(
                wasm.patch_seeded_glyph_shards_into_font_cache
            ).not.toHaveBeenCalled();
            expect(wasm.merge_ydoc_set_into_font_cache).not.toHaveBeenCalled();
        });

        test('local sparse replaceYdocDocuments with non-glyph shard still calls merge_ydoc_set_into_font_cache', async () => {
            const wasm = setupWorker();
            await self.onmessage({ data: { type: 'init' } });

            await self.onmessage({
                data: {
                    type: 'replaceYdocDocuments',
                    id: 3,
                    preserveLocalFont: true,
                    documents: [
                        {
                            documentId: 'features',
                            state: new Uint8Array([1, 2, 3])
                        }
                    ]
                }
            });

            expect(wasm.merge_ydoc_set_into_font_cache).toHaveBeenCalledTimes(
                1
            );
            expect(wasm.rebuild_caches_from_ydoc_set).not.toHaveBeenCalled();
            expect(
                wasm.patch_seeded_glyph_shards_into_font_cache
            ).not.toHaveBeenCalled();
        });
    });

    describe('#959.7: auto-compile-manager schedules via microtask without redundant setTimeout', () => {
        let originalConsoleError;

        beforeEach(() => {
            jest.resetModules();
            jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
            originalConsoleError = console.error;
            console.error = jest.fn();
            delete window.autoCompileManager;
        });

        afterEach(() => {
            jest.useRealTimers();
            console.error = originalConsoleError;
            delete window.autoCompileManager;
            jest.dontMock('../js/font-manager');
        });

        test('checkAndSchedule does not schedule a redundant setTimeout(0) while preserving mid-flight drain (CW-55)', async () => {
            const currentFont = {
                needsRecompile: false,
                compileRequestVersion: 1
            };
            let resolveFirst;
            const recompileEditingFont = jest
                .fn()
                .mockImplementationOnce(
                    () =>
                        new Promise((resolve) => {
                            resolveFirst = resolve;
                        })
                )
                .mockImplementationOnce(async () => {
                    currentFont.needsRecompile = false;
                    return false;
                });

            jest.doMock('../js/font-manager', () => ({
                __esModule: true,
                default: {
                    currentFont,
                    isReady: jest.fn(() => true),
                    recompileEditingFont
                }
            }));

            const setTimeoutSpy = jest.spyOn(window, 'setTimeout');
            require('../js/auto-compile-manager');
            // Initial startup schedules one setTimeout(0); flush it.
            expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
            jest.runOnlyPendingTimers();
            setTimeoutSpy.mockClear();

            // Trigger an edit via checkAndSchedule: should use microtask only, no setTimeout.
            currentFont.needsRecompile = true;
            window.autoCompileManager.checkAndSchedule();
            expect(setTimeoutSpy).not.toHaveBeenCalled();

            await Promise.resolve();
            expect(recompileEditingFont).toHaveBeenCalledTimes(1);

            // Second edit arrives mid-flight while first compile is in progress.
            currentFont.compileRequestVersion = 2;
            currentFont.needsRecompile = true;
            window.autoCompileManager.checkAndSchedule();
            expect(setTimeoutSpy).not.toHaveBeenCalled();

            // Finish first compile with needsRecompile=false; pendingTriggerWhileCompiling
            // must still drain the mid-flight edit via microtask.
            resolveFirst(false);
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();

            expect(recompileEditingFont).toHaveBeenCalledTimes(2);
            expect(currentFont.needsRecompile).toBe(false);
            setTimeoutSpy.mockRestore();
        });
    });
});
