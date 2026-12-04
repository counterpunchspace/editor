/**
 * Mega-Round 27 compile-pipeline regression tests:
 *  - #1340.1: `setWorkerCacheDocumentReady(false)` poisons in-flight document
 *             mutations so a resolving `applyYjsUpdate` cannot reopen readiness
 *             while `workerDocumentsSeeded` is false.
 *  - #1340.2: `requestWorkerFontOpen` rejects immediately (and cleans up
 *             listeners) if `parseResponse` throws or worker returns
 *             `type: 'error'`.
 *  - #1340.6: `serializeLocationJson` handles null/undefined/non-object
 *             locations without throwing TypeError.
 */

describe('Mega-Round 27 compile-pipeline regressions', () => {
    describe('#1340.1: setWorkerCacheDocumentReady(false) poisons in-flight mutations', () => {
        test('resolving an in-flight applyYjsUpdate after setWorkerCacheDocumentReady(false) keeps readiness closed', async () => {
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

            const updatePromise = fc.sendMessage({
                type: 'applyYjsUpdate',
                update: new Uint8Array([1, 2, 3]),
                changedGlyphs: ['a']
            });
            expect(posted).toHaveLength(1);
            expect(fc.hasWorkerCacheDocument()).toBe(false);

            // Quarantine / reconnect closes readiness while applyYjsUpdate is in flight.
            fc.setWorkerCacheDocumentReady(false);
            expect(fc.hasSeededWorkerDocuments()).toBe(false);

            // Now the earlier in-flight applyYjsUpdate resolves.
            fc.handleWorkerMessage({
                data: {
                    id: posted[0].id,
                    type: 'applyYjsUpdate',
                    success: true,
                    result: '{"changedGlyphs":["a"]}'
                }
            });
            await updatePromise;

            expect(fc.hasWorkerCacheDocument()).toBe(false);
            expect(fc.hasSeededWorkerDocuments()).toBe(false);

            // A subsequent seedYdoc clears the poison and restores readiness.
            const seedPromise = fc.sendMessage({
                type: 'seedYdoc',
                state: new Uint8Array([4, 5, 6])
            });
            fc.handleWorkerMessage({
                data: {
                    id: posted[1].id,
                    type: 'seedYdoc',
                    success: true
                }
            });
            await seedPromise;
            expect(fc.hasWorkerCacheDocument()).toBe(true);
        });
    });

    describe('#1340.2: requestWorkerFontOpen rejects promptly on parse throw or worker error type', () => {
        function makeMockWorker() {
            const listeners = { message: new Set(), error: new Set() };
            return {
                listeners,
                addEventListener(type, fn) {
                    listeners[type]?.add(fn);
                },
                removeEventListener(type, fn) {
                    listeners[type]?.delete(fn);
                },
                postMessage: jest.fn()
            };
        }

        test('rejects immediately and removes listeners when envelopeJson is malformed', async () => {
            jest.resetModules();
            const {
                fontCompilation,
                requestOpenFontSparse
            } = require('../js/font-compilation');
            const worker = makeMockWorker();
            fontCompilation.worker = worker;
            fontCompilation.isInitialized = true;

            worker.postMessage.mockImplementation((msg) => {
                queueMicrotask(() => {
                    for (const fn of [...worker.listeners.message]) {
                        fn({
                            data: {
                                id: msg.id,
                                type: 'openFontSparse',
                                filename: 'bad.glyphs',
                                envelopeJson: '{not-valid-json'
                            }
                        });
                    }
                });
            });

            await expect(
                requestOpenFontSparse({
                    filename: 'bad.glyphs',
                    contents: 'dummy',
                    timeoutMs: 60000
                })
            ).rejects.toThrow();
            expect(worker.listeners.message.size).toBe(0);
            expect(worker.listeners.error.size).toBe(0);
        });

        test('rejects immediately when worker replies with type=error for matching id', async () => {
            jest.resetModules();
            const {
                fontCompilation,
                requestOpenFontConversion
            } = require('../js/font-compilation');
            const worker = makeMockWorker();
            fontCompilation.worker = worker;
            fontCompilation.isInitialized = true;

            worker.postMessage.mockImplementation((msg) => {
                queueMicrotask(() => {
                    for (const fn of [...worker.listeners.message]) {
                        fn({
                            data: {
                                id: msg.id,
                                type: 'error',
                                error: 'Worker not initialized'
                            }
                        });
                    }
                });
            });

            await expect(
                requestOpenFontConversion({
                    filename: 'test.glyphs',
                    contents: 'dummy',
                    timeoutMs: 30000
                })
            ).rejects.toThrow('Worker not initialized');
            expect(worker.listeners.message.size).toBe(0);
            expect(worker.listeners.error.size).toBe(0);
        });
    });

    describe('#1340.6: serializeLocationJson guards null/undefined/non-object locations', () => {
        test('returns "{}" for nullish or empty locations and JSON for axis maps', () => {
            jest.resetModules();
            jest.doMock('../wasm-dist/babelfont_fontc_web.js', () => ({
                __esModule: true,
                default: jest.fn()
            }));
            const { serializeLocationJson } = require('../js/fontc-worker');
            expect(serializeLocationJson(null)).toBe('{}');
            expect(serializeLocationJson(undefined)).toBe('{}');
            expect(serializeLocationJson([])).toBe('{}');
            expect(serializeLocationJson({})).toBe('{}');
            expect(serializeLocationJson({ wght: 400 })).toBe('{"wght":400}');
        });
    });
});
