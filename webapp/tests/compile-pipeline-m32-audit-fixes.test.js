/**
 * Mega-Round 32 compile-pipeline regression tests:
 *  - #1465.2: `hasWorkerCacheDocument()` stays false while `mirrorYjsUpdate`
 *             or queued shard replaces are pending (Rule 24 synchronous gate).
 *  - #1465.3: `setupCompileFilter` and `takedownCompileFilter` serialize
 *             through `runHostPythonAsync`.
 *  - #1465.4: `requestWorkerFontOpen` tracks in-flight opens in
 *             `pendingCompilations` (rejecting cleanly on `handleWorkerError`)
 *             and on `pendingWorkerDocumentSync`.
 */

describe('Mega-Round 32 compile-pipeline regressions', () => {
    describe('#1465.2: hasWorkerCacheDocument closes during queued mirrorYjsUpdate & shard replaces', () => {
        test('returns false while mirrorYjsUpdate is awaiting an earlier sync and while replaces are queued', async () => {
            jest.resetModules();
            const { FontCompilation } = require('../js/font-compilation');
            const fc = new FontCompilation({ connectInterpolation: false });
            const posted = [];
            fc.worker = {
                postMessage: (msg) => {
                    posted.push(msg);
                }
            };
            fc.isInitialized = true;
            fc._workerDocCacheState = {
                kind:
                    fc.workerDocCacheState.kind === 'ready'
                        ? 'ready'
                        : 'mutating',
                epoch: fc.workerDocCacheState.epoch,
                replaceEpoch: fc.workerDocCacheState.replaceEpoch,
                seeded: true,
                inFlight: 0,
                queuedMirrors: 0,
                loadedIds: fc.workerDocCacheState.loadedIds ?? new Set()
            };
            fc.setWorkerCacheDocumentReady(true);

            let releasePrev;
            const prevPromise = new Promise((resolve) => {
                releasePrev = resolve;
            });
            fc.trackWorkerDocumentSync(prevPromise);

            const mirrorPromise = fc.mirrorYjsUpdate({
                documentId: 'font-core',
                update: new Uint8Array([1, 2, 3]),
                changedGlyphs: ['a']
            });
            expect(fc.hasWorkerCacheDocument()).toBe(false);
            // Even when prevPromise settles before mirrorYjsUpdate posts,
            // queuedMirrorYjsUpdateCount > 0 keeps readiness closed.
            releasePrev();
            await prevPromise;
            expect(fc.hasWorkerCacheDocument()).toBe(false);

            // Allow mirrorYjsUpdate to advance and post applyYjsUpdate.
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(posted).toHaveLength(1);
            expect(posted[0].type).toBe('applyYjsUpdate');
            expect(fc.hasWorkerCacheDocument()).toBe(false);

            fc.handleWorkerMessage({
                data: {
                    id: posted[0].id,
                    type: 'applyYjsUpdate',
                    success: true,
                    result: '{"changedGlyphs":["a"]}'
                }
            });
            await mirrorPromise;
            expect(fc.hasWorkerCacheDocument()).toBe(true);

            // Queuing a microtask shard replace also closes synchronous readiness.
            fc.scheduleReplaceWorkerDocument(
                'glyph:g1',
                new Uint8Array([9, 8, 7])
            );
            expect(fc.hasWorkerCacheDocument()).toBe(false);

            // Flush replace and resolve worker reply.
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(posted).toHaveLength(2);
            expect(posted[1].type).toBe('replaceYdocDocuments');
            fc.handleWorkerMessage({
                data: {
                    id: posted[1].id,
                    type: 'replaceYdocDocuments',
                    success: true
                }
            });
            await fc.awaitWorkerDocumentReadyForCompile();
            expect(fc.hasWorkerCacheDocument()).toBe(true);
        });
    });

    describe('#1465.3: setupCompileFilter & takedownCompileFilter use runHostPythonAsync', () => {
        test('routes both hooks through runHostPythonAsync rather than raw pyodide.runPythonAsync', async () => {
            jest.resetModules();
            const runHostPythonAsync = jest.fn().mockResolvedValue(undefined);
            jest.doMock('../js/skills/host-python', () => ({
                runHostPythonAsync
            }));
            const rawRunPythonAsync = jest.fn();
            window.pyodide = {
                runPythonAsync: rawRunPythonAsync,
                globals: {
                    has: () => true
                }
            };

            const {
                setupCompileFilter,
                takedownCompileFilter
            } = require('../js/compile-filter-host');

            await setupCompileFilter('de.yanone.harakat');
            await takedownCompileFilter('de.yanone.harakat');

            expect(rawRunPythonAsync).not.toHaveBeenCalled();
            expect(runHostPythonAsync).toHaveBeenNthCalledWith(
                1,
                '_cp_compile_filter_setup("de.yanone.harakat")',
                { allowModelMutation: true }
            );
            expect(runHostPythonAsync).toHaveBeenNthCalledWith(
                2,
                '_cp_compile_filter_takedown("de.yanone.harakat")',
                { allowModelMutation: true }
            );
            delete window.pyodide;
        });
    });

    describe('#1465.4: requestWorkerFontOpen integrates with pendingCompilations & sync tracking', () => {
        test('routes through handleWorkerMessage and rejects via handleWorkerError on crash', async () => {
            jest.resetModules();
            const {
                fontCompilation,
                requestOpenFontConversion
            } = require('../js/font-compilation');
            const posted = [];
            const worker = {
                onmessage: (e) => fontCompilation.handleWorkerMessage(e),
                onerror: (e) => fontCompilation.handleWorkerError(e),
                postMessage: (msg) => {
                    posted.push(msg);
                }
            };
            fontCompilation.worker = worker;
            fontCompilation.isInitialized = true;
            fontCompilation.setWorkerCacheDocumentReady(true);

            const openPromise = requestOpenFontConversion({
                filename: 'sample.glyphs',
                contents: 'dummy',
                timeoutMs: 30000
            });
            // Wait for getReadyFontCompilationWorker() microtasks to post.
            for (let i = 0; i < 6 && posted.length === 0; i += 1) {
                await Promise.resolve();
            }
            expect(posted).toHaveLength(1);
            // CW-255: worker cache document tracking stays intact until open succeeds
            // (and is reset on worker crash via handleWorkerError).
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(true);
            expect(fontCompilation.pendingCompilations.has(posted[0].id)).toBe(
                true
            );

            // Simulate worker crash via handleWorkerError -> rejects open cleanly.
            fontCompilation.handleWorkerError({ message: 'OOM crash' });
            await expect(openPromise).rejects.toThrow('OOM crash');
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(false);
            expect(fontCompilation.pendingCompilations.size).toBe(0);
            expect(fontCompilation.hasPendingWorkerDocumentSync()).toBe(false);
        });
    });
});
