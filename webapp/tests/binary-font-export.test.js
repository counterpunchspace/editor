describe('binary font export', () => {
    let awaitStableWorkerStateMock;
    let bootstrapWorkerCacheFromFontStateMock;
    let seedWorkerDocumentSetMock;
    let showProceedDialogMock;
    let alertSpy;
    let documentSet;
    let compileCachedMock;
    let resolvePicker;
    let createWritableMock;
    let showSaveFilePickerMock;
    let postMessageSpy;
    let currentFont;
    let persistedDestinations;
    let getPersistedDestinationMock;
    let setPersistedDestinationMock;
    let deletePersistedDestinationMock;
    let deliverExportedFontMock;

    async function flushAsyncWork() {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
    }

    beforeEach(() => {
        jest.resetModules();
        document.body.innerHTML =
            '<span id="file-dirty-indicator" class="file-dirty-indicator">●</span>';

        currentFont = {
            path: '/fonts/Example.babelfont',
            documentState: { changeVersion: 7 },
            sourcePlugin: {
                getId: () => 'disk'
            }
        };
        persistedDestinations = new Map();
        getPersistedDestinationMock = jest.fn((key) =>
            Promise.resolve(persistedDestinations.get(key))
        );
        setPersistedDestinationMock = jest.fn((key, value) => {
            persistedDestinations.set(key, value);
            return Promise.resolve();
        });
        deletePersistedDestinationMock = jest.fn((key) => {
            persistedDestinations.delete(key);
            return Promise.resolve();
        });
        deliverExportedFontMock = jest.fn();
        awaitStableWorkerStateMock = jest.fn().mockResolvedValue(undefined);
        bootstrapWorkerCacheFromFontStateMock = jest
            .fn()
            .mockResolvedValue(undefined);
        seedWorkerDocumentSetMock = jest.fn().mockResolvedValue(undefined);
        showProceedDialogMock = jest.fn().mockResolvedValue(true);
        alertSpy = jest.spyOn(window, 'alert').mockImplementation();
        documentSet = [
            { documentId: 'font-core', bytes: new Uint8Array([4, 5, 6]) },
            { documentId: 'font-deps', bytes: new Uint8Array([7]) },
            { documentId: 'glyph:a', bytes: new Uint8Array([8]) }
        ];
        compileCachedMock = jest.fn().mockResolvedValue({
            result: new Uint8Array([1, 2, 3]),
            filename: 'Example.ttf',
            time_taken: 12
        });
        createWritableMock = jest.fn().mockResolvedValue({
            write: jest.fn().mockResolvedValue(undefined),
            close: jest.fn().mockResolvedValue(undefined)
        });
        resolvePicker = null;
        showSaveFilePickerMock = jest.fn().mockImplementation(
            () =>
                new Promise((resolve) => {
                    resolvePicker = resolve;
                })
        );
        postMessageSpy = jest.spyOn(window, 'postMessage').mockImplementation();

        window.fontManager = {
            currentFont,
            workerCacheUpdatePromise: null,
            buildWorkerSeedYjsState: jest.fn(() => new Uint8Array([4, 5, 6])),
            buildWorkerSeedDocumentSet: jest.fn(() => documentSet),
            getGlyphResidency: jest.fn(() => ({ resident: 3, total: 3 }))
        };
        window.showSaveFilePicker = showSaveFilePickerMock;

        jest.doMock('../js/font-compilation', () => ({
            awaitStableWorkerState: awaitStableWorkerStateMock,
            fontCompilation: {
                awaitWorkerDocumentSync: jest.fn(),
                hasWorkerCacheDocument: jest.fn()
            },
            fullFontCompilation: {
                bootstrapWorkerCacheFromFontState:
                    bootstrapWorkerCacheFromFontStateMock,
                seedWorkerDocumentSet: seedWorkerDocumentSetMock,
                compileCached: compileCachedMock,
                setCompileFeatureOverlay: jest.fn(),
                sendMessage: jest.fn().mockResolvedValue(undefined)
            }
        }));
        jest.doMock('../js/logger', () => ({
            Logger: class {
                log() {}
                warn() {}
                error() {}
            }
        }));
        jest.doMock('idb-keyval', () => ({
            get: getPersistedDestinationMock,
            set: setPersistedDestinationMock,
            del: deletePersistedDestinationMock
        }));
        jest.doMock('../js/font-destination-plugin-manager', () => ({
            fontDestinationPluginManager: {
                deliverExportedFont: deliverExportedFontMock
            }
        }));
        jest.doMock('../js/ui/confirm-dialog', () => ({
            showProceedDialog: showProceedDialogMock
        }));
    });

    afterEach(() => {
        postMessageSpy.mockRestore();
        alertSpy.mockRestore();
        delete window.showSaveFilePicker;
        delete window.fontManager;
        jest.dontMock('../js/font-compilation');
        jest.dontMock('../js/logger');
        jest.dontMock('idb-keyval');
        jest.dontMock('../js/font-destination-plugin-manager');
        jest.dontMock('../js/ui/confirm-dialog');
    });

    function finishPicker() {
        const resolve = resolvePicker;
        resolvePicker = null;
        resolve?.({
            name: 'Example.ttf',
            createWritable: createWritableMock
        });
    }

    test('reuses the selected destination and publishes each exported binary', async () => {
        const { exportBinaryFont } = require('../js/binary-font-export.ts');

        const firstExport = exportBinaryFont();
        await flushAsyncWork();

        const dirtyIndicator = document.getElementById('file-dirty-indicator');
        expect(dirtyIndicator.classList.contains('visible')).toBe(true);
        expect(dirtyIndicator.classList.contains('exporting')).toBe(true);

        finishPicker();
        await firstExport;

        expect(dirtyIndicator.classList.contains('exporting')).toBe(false);
        expect(dirtyIndicator.classList.contains('visible')).toBe(false);

        const secondExport = exportBinaryFont();
        await flushAsyncWork();
        finishPicker();
        await secondExport;

        expect(showSaveFilePickerMock).toHaveBeenCalledTimes(1);
        expect(awaitStableWorkerStateMock).toHaveBeenCalledTimes(2);
        expect(seedWorkerDocumentSetMock).toHaveBeenCalledTimes(2);
        expect(compileCachedMock).toHaveBeenNthCalledWith(
            1,
            'user',
            'Example.ttf'
        );
        expect(createWritableMock).toHaveBeenCalledTimes(2);
        expect(postMessageSpy).toHaveBeenCalledTimes(2);
        expect(postMessageSpy).toHaveBeenLastCalledWith(
            expect.objectContaining({
                type: 'counterpunch:binary-font-exported',
                version: 1,
                bytes: expect.any(ArrayBuffer),
                metadata: expect.objectContaining({
                    byteLength: 3,
                    changeVersion: 7,
                    filename: 'Example.ttf'
                })
            }),
            window.location.origin,
            [expect.any(ArrayBuffer)]
        );
        expect(setPersistedDestinationMock).toHaveBeenCalledWith(
            'disk:///fonts/Example.babelfont',
            expect.objectContaining({ name: 'Example.ttf' })
        );
        expect(deliverExportedFontMock).toHaveBeenCalledTimes(2);
    });

    test('restores the plugin-qualified destination after switching sources', async () => {
        const { exportBinaryFont } = require('../js/binary-font-export.ts');
        const originalFont = currentFont;

        const firstExport = exportBinaryFont();
        await flushAsyncWork();
        finishPicker();
        await firstExport;

        currentFont = {
            path: '/fonts/Other.babelfont',
            documentState: { changeVersion: 8 },
            sourcePlugin: {
                getId: () => 'disk'
            }
        };
        window.fontManager.currentFont = currentFont;
        const otherExport = exportBinaryFont();
        await flushAsyncWork();
        finishPicker();
        await otherExport;

        window.fontManager.currentFont = originalFont;
        await exportBinaryFont();

        expect(showSaveFilePickerMock).toHaveBeenCalledTimes(2);
        expect(getPersistedDestinationMock).toHaveBeenLastCalledWith(
            'disk:///fonts/Example.babelfont'
        );
        expect(createWritableMock).toHaveBeenCalledTimes(3);
    });

    test('replaces a restored destination when write permission is denied', async () => {
        persistedDestinations.set('disk:///fonts/Example.babelfont', {
            name: 'Unavailable.ttf',
            createWritable: createWritableMock,
            queryPermission: jest.fn().mockResolvedValue('denied'),
            requestPermission: jest.fn().mockResolvedValue('denied')
        });

        const { exportBinaryFont } = require('../js/binary-font-export.ts');
        const exportPromise = exportBinaryFont();
        for (let i = 0; i < 10 && !resolvePicker; i += 1) {
            await flushAsyncWork();
        }
        finishPicker();
        await exportPromise;

        expect(deletePersistedDestinationMock).toHaveBeenCalledWith(
            'disk:///fonts/Example.babelfont'
        );
        expect(showSaveFilePickerMock).toHaveBeenCalledTimes(1);
    });

    test('delivers a binary only after its writable stream closes', async () => {
        const closeMock = jest.fn().mockResolvedValue(undefined);
        createWritableMock.mockResolvedValueOnce({
            write: jest.fn().mockResolvedValue(undefined),
            close: closeMock
        });
        const { exportBinaryFont } = require('../js/binary-font-export.ts');

        const exportPromise = exportBinaryFont();
        await flushAsyncWork();
        finishPicker();
        await exportPromise;

        expect(closeMock).toHaveBeenCalledTimes(1);
        expect(deliverExportedFontMock).toHaveBeenCalledWith(
            expect.any(Uint8Array),
            expect.objectContaining({ filename: 'Example.ttf' })
        );
        expect(closeMock.mock.invocationCallOrder[0]).toBeLessThan(
            deliverExportedFontMock.mock.invocationCallOrder[0]
        );
    });

    test('export as always chooses a new destination', async () => {
        const { exportBinaryFontAs } = require('../js/binary-font-export.ts');

        const firstExport = exportBinaryFontAs();
        await flushAsyncWork();
        finishPicker();
        await firstExport;

        const secondExport = exportBinaryFontAs();
        await flushAsyncWork();
        finishPicker();
        await secondExport;

        expect(showSaveFilePickerMock).toHaveBeenCalledTimes(2);
    });

    test('restores a hidden dirty dot after export feedback', async () => {
        const { exportBinaryFont } = require('../js/binary-font-export.ts');

        const exportPromise = exportBinaryFont();
        await flushAsyncWork();

        const dirtyIndicator = document.getElementById('file-dirty-indicator');
        expect(dirtyIndicator.classList.contains('visible')).toBe(true);
        expect(dirtyIndicator.classList.contains('exporting')).toBe(true);

        finishPicker();
        await exportPromise;

        expect(dirtyIndicator.classList.contains('visible')).toBe(false);
        expect(dirtyIndicator.classList.contains('exporting')).toBe(false);
    });

    test('returns a visible dirty dot to red after export feedback', async () => {
        const dirtyIndicator = document.getElementById('file-dirty-indicator');
        dirtyIndicator.classList.add('visible');

        const { exportBinaryFont } = require('../js/binary-font-export.ts');

        const exportPromise = exportBinaryFont();
        await flushAsyncWork();
        expect(dirtyIndicator.classList.contains('visible')).toBe(true);
        expect(dirtyIndicator.classList.contains('exporting')).toBe(true);

        finishPicker();
        await exportPromise;

        expect(dirtyIndicator.classList.contains('visible')).toBe(true);
        expect(dirtyIndicator.classList.contains('exporting')).toBe(false);
    });
    test('seeds the export compiler with every glyph shard, not the core snapshot', async () => {
        const { exportBinaryFont } = require('../js/binary-font-export.ts');

        const exportPromise = exportBinaryFont();
        await flushAsyncWork();
        finishPicker();
        await exportPromise;

        expect(seedWorkerDocumentSetMock).toHaveBeenCalledWith(documentSet, {
            skipInitAwait: true
        });
        expect(bootstrapWorkerCacheFromFontStateMock).not.toHaveBeenCalled();
        expect(
            seedWorkerDocumentSetMock.mock.invocationCallOrder[0]
        ).toBeLessThan(compileCachedMock.mock.invocationCallOrder[0]);
        expect(showProceedDialogMock).not.toHaveBeenCalled();
    });

    test('seeds the single snapshot when no sync bridge exists', async () => {
        window.fontManager.buildWorkerSeedDocumentSet.mockReturnValue(null);
        const { exportBinaryFont } = require('../js/binary-font-export.ts');

        const exportPromise = exportBinaryFont();
        await flushAsyncWork();
        finishPicker();
        await exportPromise;

        expect(bootstrapWorkerCacheFromFontStateMock).toHaveBeenCalledWith(
            new Uint8Array([4, 5, 6]),
            { skipInitAwait: true }
        );
        expect(seedWorkerDocumentSetMock).not.toHaveBeenCalled();
    });

    test('blocks exporting a font without glyphs', async () => {
        window.fontManager.getGlyphResidency.mockReturnValue({
            resident: 0,
            total: 0
        });
        const { exportBinaryFont } = require('../js/binary-font-export.ts');

        await exportBinaryFont();

        expect(alertSpy).toHaveBeenCalledWith(
            'Unable to export binary font: The font has no glyphs to export.'
        );
        expect(showSaveFilePickerMock).not.toHaveBeenCalled();
        expect(compileCachedMock).not.toHaveBeenCalled();
    });

    test('asks before exporting a partially loaded font', async () => {
        window.fontManager.getGlyphResidency.mockReturnValue({
            resident: 2,
            total: 5
        });
        const { exportBinaryFont } = require('../js/binary-font-export.ts');

        const exportPromise = exportBinaryFont();
        for (let i = 0; i < 10 && !resolvePicker; i += 1) {
            await flushAsyncWork();
        }
        finishPicker();
        await exportPromise;

        expect(showProceedDialogMock).toHaveBeenCalledWith(
            'Export partial font',
            expect.stringContaining('Only 2 of 5 glyphs are loaded')
        );
        expect(showProceedDialogMock.mock.invocationCallOrder[0]).toBeLessThan(
            showSaveFilePickerMock.mock.invocationCallOrder[0]
        );
        expect(compileCachedMock).toHaveBeenCalledTimes(1);
    });

    test('cancelling the partial export prompt exports nothing', async () => {
        window.fontManager.getGlyphResidency.mockReturnValue({
            resident: 2,
            total: 5
        });
        showProceedDialogMock.mockResolvedValue(false);
        const { exportBinaryFont } = require('../js/binary-font-export.ts');

        await exportBinaryFont();

        expect(showSaveFilePickerMock).not.toHaveBeenCalled();
        expect(compileCachedMock).not.toHaveBeenCalled();
        expect(alertSpy).not.toHaveBeenCalled();
        expect(
            document
                .getElementById('file-dirty-indicator')
                .classList.contains('exporting')
        ).toBe(false);
    });

    test('forwards compile-filter drawing updates as layerUpdates and clears preview overlay after export', async () => {
        const filterDrawingUpdates = [
            { glyphName: 'A', layerId: 'L1', layerData: { width: 500 } }
        ];
        jest.doMock('../js/compile-filter-host', () => ({
            prepareCompileFilters: jest.fn().mockResolvedValue({
                drawingUpdates: filterDrawingUpdates,
                features: 'pos A B -20;'
            })
        }));

        const { fullFontCompilation } = require('../js/font-compilation');
        const { exportBinaryFont } = require('../js/binary-font-export.ts');

        const exportPromise = exportBinaryFont();
        await flushAsyncWork();
        finishPicker();
        await exportPromise;

        expect(fullFontCompilation.sendMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'applyPreviewDrawingOverlay',
                layerUpdates: filterDrawingUpdates
            })
        );
        expect(compileCachedMock).toHaveBeenCalledWith('user', 'Example.ttf', {
            applyPreviewOverlay: true
        });
        expect(fullFontCompilation.sendMessage).toHaveBeenCalledWith({
            type: 'clearPreviewDrawingOverlay'
        });
        expect(
            fullFontCompilation.setCompileFeatureOverlay
        ).toHaveBeenNthCalledWith(1, 'pos A B -20;');
        expect(
            fullFontCompilation.setCompileFeatureOverlay
        ).toHaveBeenLastCalledWith('');
    });

    test('resets fullFontCompilation feature overlay in finally even when compileCached throws', async () => {
        jest.doMock('../js/compile-filter-host', () => ({
            prepareCompileFilters: jest.fn().mockResolvedValue({
                drawingUpdates: [],
                features: 'pos A B -20;'
            })
        }));
        compileCachedMock.mockRejectedValueOnce(new Error('compile boom'));

        const { fullFontCompilation } = require('../js/font-compilation');
        const { exportBinaryFont } = require('../js/binary-font-export.ts');

        const exportPromise = exportBinaryFont();
        await flushAsyncWork();
        finishPicker();
        await exportPromise;

        expect(
            fullFontCompilation.setCompileFeatureOverlay
        ).toHaveBeenNthCalledWith(1, 'pos A B -20;');
        expect(
            fullFontCompilation.setCompileFeatureOverlay
        ).toHaveBeenLastCalledWith('');
        expect(alertSpy).toHaveBeenCalledWith(
            expect.stringContaining('compile boom')
        );
    });

    test('aborts the writable stream when write throws and clears preview overlay if setup fails after staging', async () => {
        const abortMock = jest.fn().mockResolvedValue(undefined);
        const failingWritable = {
            write: jest.fn().mockRejectedValue(new Error('disk full')),
            close: jest.fn().mockResolvedValue(undefined),
            abort: abortMock
        };
        const handleWithFailingWrite = {
            name: 'Example.ttf',
            createWritable: jest.fn().mockResolvedValue(failingWritable),
            queryPermission: jest.fn().mockResolvedValue('granted'),
            requestPermission: jest.fn().mockResolvedValue('granted')
        };
        window.showSaveFilePicker = jest
            .fn()
            .mockResolvedValue(handleWithFailingWrite);

        const filterDrawingUpdates = [
            {
                glyphName: 'A',
                layerId: 'm0',
                layerData: { width: 600, shapes: [] }
            }
        ];
        jest.doMock('../js/compile-filter-host', () => ({
            prepareCompileFilters: jest.fn().mockResolvedValue({
                drawingUpdates: filterDrawingUpdates,
                features: 'pos A B -20;'
            })
        }));

        const { fullFontCompilation } = require('../js/font-compilation');
        const { exportBinaryFont } = require('../js/binary-font-export.ts');

        await exportBinaryFont();

        expect(abortMock).toHaveBeenCalledTimes(1);
        expect(failingWritable.close).not.toHaveBeenCalled();
        expect(fullFontCompilation.sendMessage).toHaveBeenCalledWith({
            type: 'clearPreviewDrawingOverlay'
        });

        // Also verify clearPreviewDrawingOverlay runs in finally if setCompileFeatureOverlay throws
        // after applyPreviewDrawingOverlay succeeded.
        fullFontCompilation.sendMessage.mockClear();
        fullFontCompilation.setCompileFeatureOverlay.mockImplementationOnce(
            () => {
                throw new Error('overlay setup boom');
            }
        );
        await exportBinaryFont();
        expect(fullFontCompilation.sendMessage).toHaveBeenCalledWith({
            type: 'clearPreviewDrawingOverlay'
        });
    });

    test('does not reuse a cached destination across unsaved fonts with null storageKey', async () => {
        const { exportBinaryFont } = require('../js/binary-font-export.ts');
        window.fontManager.currentFont = {
            path: undefined,
            documentState: { changeVersion: 1 },
            sourcePlugin: undefined
        };

        const firstExport = exportBinaryFont();
        await flushAsyncWork();
        finishPicker();
        await firstExport;

        window.fontManager.currentFont = {
            path: undefined,
            documentState: { changeVersion: 2 },
            sourcePlugin: undefined
        };

        const secondExport = exportBinaryFont();
        await flushAsyncWork();
        finishPicker();
        await secondExport;

        expect(showSaveFilePickerMock).toHaveBeenCalledTimes(2);
    });

    test('stamps post-picker changeVersion and observes live currentFont in getFontRevisionKey', async () => {
        const { exportBinaryFont } = require('../js/binary-font-export');
        let observedBeforeSwitch = null;
        let observedAfterSwitch = null;
        awaitStableWorkerStateMock.mockImplementationOnce(async (deps) => {
            observedBeforeSwitch = deps.getFontRevisionKey();
            window.fontManager.currentFont = {
                ...window.fontManager.currentFont,
                documentState: { changeVersion: 42 }
            };
            observedAfterSwitch = deps.getFontRevisionKey();
        });

        const exportPromise = exportBinaryFont();
        await flushAsyncWork();
        // Edit happens while the OS Save picker is open.
        window.fontManager.currentFont.documentState.changeVersion = 19;
        finishPicker();
        await exportPromise;

        expect(observedBeforeSwitch).toBe('/fonts/Example.babelfont\u000019');
        expect(observedAfterSwitch).toBe('/fonts/Example.babelfont\u000042');
        expect(deliverExportedFontMock).toHaveBeenCalledWith(
            expect.any(Uint8Array),
            expect.objectContaining({ changeVersion: 42 })
        );
    });

    test('aborts export without writing if active font switches while Save picker is open', async () => {
        const { exportBinaryFont } = require('../js/binary-font-export');

        const exportPromise = exportBinaryFont();
        await flushAsyncWork();
        // Switch to a different font while the Save picker is open.
        window.fontManager.currentFont = {
            path: '/fonts/OtherFont.glyphs',
            documentState: { changeVersion: 1 },
            sourcePlugin: undefined
        };
        finishPicker();
        await exportPromise;

        expect(compileCachedMock).not.toHaveBeenCalled();
        expect(createWritableMock).not.toHaveBeenCalled();
        expect(setPersistedDestinationMock).not.toHaveBeenCalled();
        expect(deliverExportedFontMock).not.toHaveBeenCalled();
        expect(alertSpy).toHaveBeenCalledWith(
            expect.stringContaining(
                'The active font changed while choosing an export destination.'
            )
        );
    });

    describe('with a linked window that is slow to hand over its edits', () => {
        const previousRole = window.windowRole;
        let handOver;
        let answer;
        let file;

        beforeEach(() => {
            window.windowRole = {
                isMainWindow: () => true,
                isLinkedWindow: () => false
            };
            const windowSync = {
                channelName: 'c',
                waitForHeldLinkedEdits: async () => ({ kind: 'complete' })
            };
            window.windowSync = windowSync;
            handOver = jest.fn(
                () => new Promise((resolve) => (answer = resolve))
            );
            window.linkedEditorWindows = new Set([
                {
                    closed: false,
                    windowRole: { isLinkedWindow: () => true },
                    windowSync,
                    saveButton: { handPendingEditsToMain: handOver }
                }
            ]);
            window.fontManager.hydrateAllLocalGlyphs = jest.fn(async () => {});
            file = {
                name: 'Example.ttf',
                createWritable: createWritableMock,
                getFile: async () => ({ size: 0 }),
                remove: jest.fn(async () => {})
            };
        });

        afterEach(() => {
            window.windowRole = previousRole;
            delete window.windowSync;
            delete window.linkedEditorWindows;
        });

        const until = async (condition) => {
            for (let i = 0; i < 100 && !condition(); i += 1)
                await new Promise((resolve) => setTimeout(resolve, 1));
        };

        test('the save picker opens first, and the font has the edits', async () => {
            const { exportBinaryFont } = require('../js/binary-font-export');
            const exported = exportBinaryFont();
            await until(() => resolvePicker);
            expect(showSaveFilePickerMock).toHaveBeenCalledTimes(1);
            expect(handOver).not.toHaveBeenCalled();
            resolvePicker(file);
            await until(() => answer);
            expect(compileCachedMock).not.toHaveBeenCalled();
            answer({ kind: 'complete' });
            await exported;
            expect(compileCachedMock).toHaveBeenCalledTimes(1);
            expect(file.remove).not.toHaveBeenCalled();
        });

        test('a cancelled picker does no work', async () => {
            showSaveFilePickerMock.mockRejectedValue(
                new DOMException('no', 'AbortError')
            );
            const { exportBinaryFont } = require('../js/binary-font-export');
            await exportBinaryFont();
            expect(handOver).not.toHaveBeenCalled();
            expect(
                window.fontManager.hydrateAllLocalGlyphs
            ).not.toHaveBeenCalled();
            expect(compileCachedMock).not.toHaveBeenCalled();
            expect(alertSpy).not.toHaveBeenCalled();
        });

        test('missing edits stop the export and leave no empty file', async () => {
            handOver.mockResolvedValue({
                kind: 'incomplete',
                hint: 'Try again in a moment.'
            });
            showSaveFilePickerMock.mockResolvedValue(file);
            const { exportBinaryFont } = require('../js/binary-font-export');
            await exportBinaryFont();
            expect(compileCachedMock).not.toHaveBeenCalled();
            expect(alertSpy).toHaveBeenCalledWith(
                expect.stringContaining('latest edits didn’t arrive')
            );
            expect(file.remove).toHaveBeenCalledTimes(1);
            expect(alertSpy).toHaveBeenCalledWith(
                expect.stringContaining('“Example.ttf” was removed')
            );
        });

        test('a file this font was exported to before is not removed', async () => {
            handOver.mockResolvedValue({ kind: 'incomplete', hint: '' });
            file.kind = 'file';
            file.isSameEntry = async (other) => other === file;
            persistedDestinations.set('disk:///fonts/Example.babelfont', file);
            showSaveFilePickerMock.mockResolvedValue(file);
            const { exportBinaryFontAs } = require('../js/binary-font-export');
            await exportBinaryFontAs();
            expect(file.remove).not.toHaveBeenCalled();
            expect(alertSpy).toHaveBeenCalledWith(
                expect.stringContaining('“Example.ttf” is empty now')
            );
        });

        test.each([
            [
                'an edit is known to be lost',
                () => {
                    window.windowSync.unreportedLostEdits = () => ({
                        kind: 'incomplete',
                        hint: 'Lost.',
                        mayStillArrive: false
                    });
                },
                'Lost.'
            ],
            [
                'a linked window is too old',
                () => {
                    const [linked] = window.linkedEditorWindows;
                    linked.saveButton = {};
                },
                'older version'
            ]
        ])('stops before the picker when %s', async (_name, prepare, text) => {
            prepare();
            const { exportBinaryFont } = require('../js/binary-font-export');
            await exportBinaryFont();
            expect(showSaveFilePickerMock).not.toHaveBeenCalled();
            expect(alertSpy).toHaveBeenCalledWith(
                expect.stringContaining(text)
            );
        });
    });

    test('PM-404: flushes live kerning preview and pending keyboard preview commit before compiling', async () => {
        const previousCanvas = window.glyphCanvas;
        const order = [];
        const flushLiveKerningPreview = jest.fn(() => {
            order.push('flush-kern');
        });
        const flushPendingKeyboardPreviewCommit = jest.fn(async () => {
            order.push('flush-kbd');
        });
        compileCachedMock.mockImplementationOnce(async () => {
            order.push('compile');
            return {
                result: new Uint8Array([1, 2, 3]),
                filename: 'Example.ttf',
                time_taken: 12
            };
        });
        window.glyphCanvas = {
            flushLiveKerningPreview,
            outlineEditor: {
                flushPendingKeyboardPreviewCommit
            }
        };

        try {
            const { exportBinaryFont } = require('../js/binary-font-export');
            const exportPromise = exportBinaryFont();
            await flushAsyncWork();
            await flushAsyncWork();
            finishPicker();
            await exportPromise;

            expect(flushLiveKerningPreview).toHaveBeenCalledTimes(1);
            expect(flushPendingKeyboardPreviewCommit).toHaveBeenCalledTimes(1);
            expect(order).toEqual(['flush-kern', 'flush-kbd', 'compile']);
        } finally {
            window.glyphCanvas = previousCanvas;
        }
    });
});
