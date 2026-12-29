/**
 * CW-230: Concurrent `CT-186` `fullFontCompilation.resetWorkerDocumentTracking()`
 * (e.g. `font-core` server-state rebaseline/reconnect, `reseedWorkerFromBridge`,
 * or `renameBatch === 'last'`) while `seedCompilerFromCommittedFont` or
 * `compileBinaryFontForExport` is in flight must not leave `fullFontCompilation`
 * stuck in `'unseeded'` and fail `compileCached` with
 * `"Cached compile requires a ready worker Yjs document; full babelfont JSON fallback is disabled"`.
 *
 * Clean `'unseeded'` resets re-snapshot and re-seed (bounded); `'poisoned'`
 * failures stay strictly fail-closed.
 */

const { FontCompilation } = require('../js/font-compilation');
const { seedCompilerFromCommittedFont } = require('../js/committed-font-seed');

describe('CW-230: concurrent CT-186 resetWorkerDocumentTracking during fullFontCompilation seed/compile', () => {
    test('seedCompilerFromCommittedFont re-snapshots and re-seeds when CT-186 resets compiler to unseeded mid-seedYdoc', async () => {
        const compiler = new FontCompilation({ connectInterpolation: false });
        const seededPayloads = [];
        let seedCallCount = 0;

        compiler.isInitialized = true;
        compiler.worker = {
            postMessage: jest.fn((msg) => {
                if (msg.type === 'seedYdoc') {
                    seedCallCount += 1;
                    seededPayloads.push(
                        msg.documents.map((doc) => ({
                            documentId: doc.documentId,
                            bytes: Array.from(doc.state)
                        }))
                    );
                    if (seedCallCount === 1) {
                        // Simulate CT-186 firing while the first seedYdoc is in flight.
                        compiler.resetWorkerDocumentTracking();
                    }
                    queueMicrotask(() => {
                        compiler.handleWorkerMessage({
                            data: { id: msg.id, type: msg.type, success: true }
                        });
                    });
                    return;
                }
                if (msg.type === 'compileCached') {
                    queueMicrotask(() => {
                        compiler.handleWorkerMessage({
                            data: {
                                id: msg.id,
                                type: msg.type,
                                result: new Uint8Array([
                                    0x00, 0x01, 0x00, 0x00
                                ]),
                                filename: msg.filename,
                                time_taken: 5
                            }
                        });
                    });
                }
            }),
            terminate: jest.fn()
        };

        let snapshotGeneration = 0;
        const source = {
            buildWorkerSeedDocumentSet: jest.fn(() => {
                snapshotGeneration += 1;
                return [
                    {
                        documentId: 'font-core',
                        bytes: new Uint8Array([snapshotGeneration])
                    }
                ];
            })
        };

        await seedCompilerFromCommittedFont(source, compiler, {
            unavailable: 'unavailable',
            noSnapshot: 'noSnapshot'
        });

        // Must have re-snapshotted and re-seeded after the CT-186 reset so
        // the compiler is ready and holds the post-rebaseline snapshot.
        expect(source.buildWorkerSeedDocumentSet).toHaveBeenCalledTimes(2);
        expect(seededPayloads).toEqual([
            [{ documentId: 'font-core', bytes: [1] }],
            [{ documentId: 'font-core', bytes: [2] }]
        ]);
        expect(compiler.workerDocCacheState.kind).toBe('ready');

        // Immediately compiling cached must succeed without throwing
        // "Cached compile requires a ready worker Yjs document".
        const compiled = await compiler.compileCached('user', 'Test.ttf');
        expect(compiled.result).toEqual(
            new Uint8Array([0x00, 0x01, 0x00, 0x00])
        );
    });

    test('seedCompilerFromCommittedFont stays fail-closed when compiler is poisoned mid-seed (never retries poisoned)', async () => {
        const compiler = new FontCompilation({ connectInterpolation: false });

        compiler.isInitialized = true;
        compiler.worker = {
            postMessage: jest.fn((msg) => {
                if (msg.type === 'seedYdoc') {
                    // Simulate a non-reset failure poisoning readiness.
                    compiler.setWorkerCacheDocumentReady(false);
                    queueMicrotask(() => {
                        compiler.handleWorkerMessage({
                            data: { id: msg.id, type: msg.type, success: true }
                        });
                    });
                }
            }),
            terminate: jest.fn()
        };

        const source = {
            buildWorkerSeedDocumentSet: jest.fn(() => [
                { documentId: 'font-core', bytes: new Uint8Array([1]) }
            ])
        };

        await seedCompilerFromCommittedFont(source, compiler, {
            unavailable: 'unavailable',
            noSnapshot: 'noSnapshot'
        });

        expect(source.buildWorkerSeedDocumentSet).toHaveBeenCalledTimes(1);
        expect(compiler.workerDocCacheState.kind).toBe('poisoned');
        await expect(
            compiler.compileCached('user', 'Test.ttf')
        ).rejects.toThrow(
            'Cached compile requires a ready worker Yjs document; full babelfont JSON fallback is disabled'
        );
    });

    test('exportBinaryFont re-seeds when CT-186 resets fullFontCompilation during prepareCompileFilters', async () => {
        jest.resetModules();

        const realFullCompiler = new FontCompilation({
            connectInterpolation: false
        });
        realFullCompiler.isInitialized = true;
        let seedCount = 0;
        realFullCompiler.worker = {
            postMessage: jest.fn((msg) => {
                if (msg.type === 'seedYdoc') {
                    seedCount += 1;
                    queueMicrotask(() => {
                        realFullCompiler.handleWorkerMessage({
                            data: { id: msg.id, type: msg.type, success: true }
                        });
                    });
                    return;
                }
                if (msg.type === 'compileCached') {
                    queueMicrotask(() => {
                        realFullCompiler.handleWorkerMessage({
                            data: {
                                id: msg.id,
                                type: msg.type,
                                result: new Uint8Array([9, 8, 7]),
                                filename: msg.filename,
                                time_taken: 3
                            }
                        });
                    });
                }
            }),
            terminate: jest.fn()
        };

        let filterCalls = 0;
        const writtenChunks = [];
        jest.doMock('../js/font-compilation', () => ({
            awaitStableWorkerState: jest.fn().mockResolvedValue(undefined),
            fontCompilation: {
                awaitWorkerDocumentSync: jest.fn().mockResolvedValue(undefined),
                hasWorkerCacheDocument: jest.fn(() => true)
            },
            fullFontCompilation: realFullCompiler
        }));
        jest.doMock('../js/compile-filter-host', () => ({
            prepareCompileFilters: jest.fn(async () => {
                filterCalls += 1;
                if (filterCalls === 1) {
                    // Simulate CT-186 font-core rebaseline resetting
                    // fullFontCompilation while compile filters were running.
                    realFullCompiler.resetWorkerDocumentTracking();
                }
                return { features: '', drawingUpdates: [] };
            })
        }));
        jest.doMock('../js/logger', () => ({
            Logger: class {
                log() {}
                warn() {}
                error() {}
            }
        }));
        jest.doMock('idb-keyval', () => ({
            get: jest.fn().mockResolvedValue(undefined),
            set: jest.fn().mockResolvedValue(undefined),
            del: jest.fn().mockResolvedValue(undefined)
        }));
        jest.doMock('../js/font-destination-plugin-manager', () => ({
            fontDestinationPluginManager: {
                deliverExportedFont: jest.fn()
            }
        }));

        const origFontManager = window.fontManager;
        const origShowSaveFilePicker = window.showSaveFilePicker;
        const alertSpy = jest.spyOn(window, 'alert').mockImplementation();
        window.fontManager = {
            currentFont: {
                path: '/fonts/Rebaseline.babelfont',
                documentState: { changeVersion: 42 },
                sourcePlugin: { getId: () => 'disk' }
            },
            workerCacheUpdatePromise: null,
            buildWorkerSeedDocumentSet: jest.fn(() => [
                { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) }
            ]),
            getGlyphResidency: jest.fn(() => ({ resident: 1, total: 1 }))
        };
        window.showSaveFilePicker = jest.fn().mockResolvedValue({
            name: 'Rebaseline.ttf',
            createWritable: jest.fn().mockResolvedValue({
                write: jest.fn(async (data) => {
                    writtenChunks.push(new Uint8Array(data));
                }),
                close: jest.fn().mockResolvedValue(undefined)
            })
        });

        try {
            const { exportBinaryFont } = require('../js/binary-font-export');
            await exportBinaryFont();
            expect(alertSpy).not.toHaveBeenCalled();
            expect(writtenChunks).toEqual([new Uint8Array([9, 8, 7])]);
            expect(seedCount).toBe(2);
            // Export releases the isolated worker in finally, returning to 'unseeded'.
            expect(realFullCompiler.workerDocCacheState.kind).toBe('unseeded');
        } finally {
            alertSpy.mockRestore();
            window.fontManager = origFontManager;
            window.showSaveFilePicker = origShowSaveFilePicker;
            jest.dontMock('../js/font-compilation');
            jest.dontMock('../js/compile-filter-host');
            jest.dontMock('../js/logger');
            jest.dontMock('idb-keyval');
            jest.dontMock('../js/font-destination-plugin-manager');
        }
    });
});
