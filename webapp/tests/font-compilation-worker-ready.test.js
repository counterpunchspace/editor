const { FontCompilation } = require('../js/font-compilation');

describe('FontCompilation worker document readiness', () => {
    function createReadyFontCompilation() {
        const fontCompilation = new FontCompilation({
            connectInterpolation: false
        });
        let postedMessage = null;
        fontCompilation.worker = {
            postMessage: jest.fn((message) => {
                postedMessage = message;
            })
        };
        fontCompilation.isInitialized = true;
        fontCompilation.setWorkerCacheDocumentReady(true);

        return {
            fontCompilation,
            getPostedMessage: () => postedMessage
        };
    }

    test.each([
        {
            type: 'storeFontJson',
            payload: { babelfontJson: '{"glyphs":[]}', forceStore: true }
        },
        {
            type: 'seedYdoc',
            payload: { state: new Uint8Array([1, 2, 3]) }
        },
        {
            type: 'applyYjsUpdate',
            payload: { update: new Uint8Array([4, 5, 6]), changedGlyphs: [] }
        }
    ])(
        '$type closes the ready gate before worker response',
        async ({ type, payload }) => {
            const { fontCompilation, getPostedMessage } =
                createReadyFontCompilation();

            const messagePromise = fontCompilation.sendMessage({
                type,
                ...payload
            });

            expect(fontCompilation.worker.postMessage).toHaveBeenCalledTimes(1);
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(false);

            fontCompilation.handleWorkerMessage({
                data: {
                    id: getPostedMessage().id,
                    type,
                    success: true
                }
            });

            await expect(messagePromise).resolves.toEqual(
                expect.objectContaining({ success: true })
            );
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(true);
        }
    );

    test.each([
        {
            type: 'applyPreviewDrawingOverlay',
            payload: { drawingUpdates: [], changedGlyphs: [] }
        },
        {
            type: 'clearPreviewDrawingOverlay',
            payload: {}
        }
    ])(
        '$type does not close the authoritative ready gate',
        async ({ type, payload }) => {
            const { fontCompilation, getPostedMessage } =
                createReadyFontCompilation();

            const messagePromise = fontCompilation.sendMessage({
                type,
                ...payload
            });

            expect(fontCompilation.worker.postMessage).toHaveBeenCalledTimes(1);
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(true);

            fontCompilation.handleWorkerMessage({
                data: {
                    id: getPostedMessage().id,
                    type,
                    success: true
                }
            });

            await expect(messagePromise).resolves.toEqual(
                expect.objectContaining({ success: true })
            );
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(true);
        }
    );

    test('seedYdoc transfers the state ArrayBuffer instead of structured-cloning it', async () => {
        const { fontCompilation } = createReadyFontCompilation();
        const state = new Uint8Array([1, 2, 3, 4]);

        const messagePromise = fontCompilation.sendMessage({
            type: 'seedYdoc',
            state
        });

        expect(fontCompilation.worker.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'seedYdoc',
                state: expect.any(Uint8Array)
            }),
            [state.buffer]
        );

        const posted = fontCompilation.worker.postMessage.mock.calls[0][0];
        fontCompilation.handleWorkerMessage({
            data: {
                id: posted.id,
                type: 'seedYdoc',
                success: true
            }
        });

        await expect(messagePromise).resolves.toEqual(
            expect.objectContaining({ success: true })
        );
    });

    test('applyYjsUpdate does not transfer the update ArrayBuffer', async () => {
        const { fontCompilation } = createReadyFontCompilation();
        const update = new Uint8Array([4, 5, 6, 7]);

        const messagePromise = fontCompilation.sendMessage({
            type: 'applyYjsUpdate',
            update,
            changedGlyphs: ['a']
        });

        expect(fontCompilation.worker.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'applyYjsUpdate',
                update
            })
        );
        expect(
            fontCompilation.worker.postMessage.mock.calls[0][1]
        ).toBeUndefined();

        const posted = fontCompilation.worker.postMessage.mock.calls[0][0];
        fontCompilation.handleWorkerMessage({
            data: {
                id: posted.id,
                type: 'applyYjsUpdate',
                success: true
            }
        });

        await expect(messagePromise).resolves.toEqual(
            expect.objectContaining({ success: true })
        );
    });

    test('applyYjsUpdate does not transfer a 2-byte no-op update', async () => {
        const { fontCompilation } = createReadyFontCompilation();
        const update = new Uint8Array([0, 0]);

        const messagePromise = fontCompilation.sendMessage({
            type: 'applyYjsUpdate',
            update,
            changedGlyphs: ['a']
        });

        expect(fontCompilation.worker.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'applyYjsUpdate'
            })
        );
        expect(
            fontCompilation.worker.postMessage.mock.calls[0][1]
        ).toBeUndefined();

        const posted = fontCompilation.worker.postMessage.mock.calls[0][0];
        fontCompilation.handleWorkerMessage({
            data: {
                id: posted.id,
                type: 'applyYjsUpdate',
                success: true
            }
        });

        await expect(messagePromise).resolves.toEqual(
            expect.objectContaining({ success: true })
        );
    });

    test('failed applyYjsUpdate keeps the worker document sync rejected and not ready', async () => {
        const { fontCompilation, getPostedMessage } =
            createReadyFontCompilation();

        const messagePromise = fontCompilation.sendMessage({
            type: 'applyYjsUpdate',
            update: new Uint8Array([4, 5, 6]),
            changedGlyphs: ['a']
        });

        expect(fontCompilation.hasWorkerCacheDocument()).toBe(false);

        fontCompilation.handleWorkerMessage({
            data: {
                id: getPostedMessage().id,
                type: 'applyYjsUpdate',
                error: 'RuntimeError: unreachable'
            }
        });

        await expect(messagePromise).rejects.toThrow(
            'RuntimeError: unreachable'
        );
        await expect(fontCompilation.awaitWorkerDocumentSync()).rejects.toThrow(
            'RuntimeError: unreachable'
        );
        expect(fontCompilation.hasWorkerCacheDocument()).toBe(false);
    });

    test('a failed worker sync nobody awaits is not an unhandled rejection', async () => {
        const { fontCompilation, getPostedMessage } =
            createReadyFontCompilation();
        const unhandled = jest.fn();
        process.on('unhandledRejection', unhandled);
        try {
            const messagePromise = fontCompilation.sendMessage({
                type: 'applyYjsUpdate',
                update: new Uint8Array([4, 5, 6]),
                changedGlyphs: ['a']
            });
            messagePromise.catch(() => undefined);
            fontCompilation.handleWorkerMessage({
                data: {
                    id: getPostedMessage().id,
                    type: 'applyYjsUpdate',
                    error: 'Layer deserialization error'
                }
            });
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(unhandled).not.toHaveBeenCalled();
            // Whoever awaits the sync still learns that it failed.
            await expect(
                fontCompilation.awaitWorkerDocumentSync()
            ).rejects.toThrow('Layer deserialization error');
        } finally {
            process.off('unhandledRejection', unhandled);
        }
    });

    test('cached editing compiles send the incremental sentinel when the worker document is ready', async () => {
        const { fontCompilation } = createReadyFontCompilation();
        const sendMessageSpy = jest
            .spyOn(fontCompilation, 'sendMessage')
            .mockResolvedValue({
                result: new Uint8Array([1, 2, 3]),
                filename: 'editing-font.ttf',
                time_taken: 1,
                fontRevisionKey: '7'
            });

        await expect(
            fontCompilation.compileEditingFromJsonCached('7', ['a'], {
                compileSource: 'keyboard-outline'
            })
        ).resolves.toEqual(expect.objectContaining({ fontRevisionKey: '7' }));

        expect(sendMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'compileEditingCached',
                babelfontJson: '__incremental_drawing__',
                subsetGlyphs: ['a'],
                subsetKey: 'a',
                layoutClosureKey: 'a\u001e',
                _usePreviewDrawingOverlay: false
            })
        );
    });

    test('layoutClosureKey does not change when selectedFeatures toggles', async () => {
        const { fontCompilation } = createReadyFontCompilation();
        const sendMessageSpy = jest
            .spyOn(fontCompilation, 'sendMessage')
            .mockResolvedValue({
                result: new Uint8Array([1, 2, 3]),
                filename: 'editing-font.ttf',
                time_taken: 1,
                fontRevisionKey: '7'
            });

        await fontCompilation.compileEditingFromJsonCached('7', ['a', 'b'], {
            selectedFeatures: ['ss01', 'liga']
        });
        await fontCompilation.compileEditingFromJsonCached('7', ['a', 'b'], {
            selectedFeatures: ['smcp']
        });

        expect(sendMessageSpy.mock.calls[0][0].layoutClosureKey).toBe(
            'a\u001fb\u001e'
        );
        expect(sendMessageSpy.mock.calls[1][0].layoutClosureKey).toBe(
            'a\u001fb\u001e'
        );
    });

    test('terminates and detaches an adopted prestartedWorker when initialize fails', async () => {
        const { FontCompilation } = require('../js/font-compilation');
        const fontCompilation = new FontCompilation({
            connectInterpolation: true
        });
        const terminate = jest.fn();
        const prestartedWorker = {
            onmessage: null,
            onerror: null,
            addEventListener: jest.fn(),
            removeEventListener: jest.fn(),
            postMessage: jest.fn(),
            terminate
        };
        const originalPrestarted = window.__fontcWorker;
        const originalReadyPromise = window.__fontcWorkerReadyPromise;
        const originalSab = global.SharedArrayBuffer;
        const errorSpy = jest
            .spyOn(console, 'error')
            .mockImplementation(() => undefined);
        try {
            if (typeof global.SharedArrayBuffer === 'undefined') {
                global.SharedArrayBuffer = ArrayBuffer;
            }
            window.__fontcWorker = prestartedWorker;
            window.__fontcWorkerReadyPromise = Promise.reject(
                new Error('WASM init failed')
            );

            const ok = await fontCompilation.initialize();
            expect(ok).toBe(false);
            expect(terminate).toHaveBeenCalledTimes(1);
            expect(prestartedWorker.onmessage).toBeNull();
            expect(prestartedWorker.onerror).toBeNull();
            expect(fontCompilation.worker).toBeNull();
        } finally {
            window.__fontcWorker = originalPrestarted;
            window.__fontcWorkerReadyPromise = originalReadyPromise;
            global.SharedArrayBuffer = originalSab;
            errorSpy.mockRestore();
        }
    });

    test('cached editing compiles forward the preview layer overlay flag', async () => {
        const { fontCompilation } = createReadyFontCompilation();
        const sendMessageSpy = jest
            .spyOn(fontCompilation, 'sendMessage')
            .mockResolvedValue({
                result: new Uint8Array([1, 2, 3]),
                filename: 'editing-font.ttf',
                time_taken: 1,
                fontRevisionKey: '8'
            });

        await fontCompilation.compileEditingFromJsonCached('8', ['a'], {
            compileSource: 'mouse-drag-outline',
            usePreviewDrawingOverlay: true
        });

        expect(sendMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'compileEditingCached',
                babelfontJson: '__incremental_drawing__',
                _usePreviewDrawingOverlay: true
            })
        );
    });

    test('feature-code editing compiles stay on the cached incremental worker path', async () => {
        const { fontCompilation } = createReadyFontCompilation();
        const sendMessageSpy = jest
            .spyOn(fontCompilation, 'sendMessage')
            .mockResolvedValue({
                result: new Uint8Array([4, 5, 6]),
                filename: 'editing-font.ttf',
                time_taken: 2,
                fontRevisionKey: '9'
            });

        await expect(
            fontCompilation.compileEditingFromJsonCached('9', ['a'], {
                compileSource: 'feature-code'
            })
        ).resolves.toEqual(expect.objectContaining({ fontRevisionKey: '9' }));

        expect(sendMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'compileEditingCached',
                babelfontJson: '__incremental_drawing__',
                subsetGlyphs: ['a'],
                _compileSource: 'feature-code'
            })
        );
    });

    test('committed debug compiles use the dedicated worker lane with normalized subset glyphs', async () => {
        const { fontCompilation } = createReadyFontCompilation();
        const sendMessageSpy = jest
            .spyOn(fontCompilation, 'sendMessage')
            .mockResolvedValue({
                result: new Uint8Array([7, 8, 9]),
                filename: 'debug-font.ttf',
                time_taken: 3,
                fontHash: 'abc123',
                closureGlyphCount: 5
            });

        await expect(
            fontCompilation.compileCommittedDebugFont(['b', 'a', 'a'])
        ).resolves.toEqual(
            expect.objectContaining({
                filename: 'debug-font.ttf',
                fontHash: 'abc123',
                closureGlyphCount: 5
            })
        );

        expect(sendMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'compileDebugCached',
                subsetGlyphs: ['a', 'b'],
                filename: 'debug-font.ttf',
                memoryBudgetBytes: expect.any(Number)
            })
        );
    });

    test('a queued worker document replace sends the document as it is when the replace runs', async () => {
        const { fontCompilation } = createReadyFontCompilation();
        const replaced = [];
        fontCompilation.worker.postMessage = jest.fn((message) => {
            if (message.type === 'replaceYdocDocuments') {
                replaced.push(
                    ...message.documents.map((document) => [
                        document.documentId,
                        [...document.state]
                    ])
                );
            }
            queueMicrotask(() => {
                fontCompilation.handleWorkerMessage({
                    data: { id: message.id, type: message.type, success: true }
                });
            });
        });
        let current = new Uint8Array([1]);
        fontCompilation.scheduleReplaceWorkerDocument(
            'glyph:a',
            current,
            () => current
        );
        // An edit lands before the replace runs; the worker already has it.
        current = new Uint8Array([1, 2]);
        await (fontCompilation.replaceFlushState.kind === 'flushing'
            ? fontCompilation.replaceFlushState.promise
            : null);
        expect(replaced).toEqual([['glyph:a', [1, 2]]]);
    });

    describe('queued replaces whose document is gone', () => {
        function createReplaceRecorder() {
            const { fontCompilation } = createReadyFontCompilation();
            const posted = [];
            fontCompilation.worker.postMessage = jest.fn((message) => {
                posted.push(message);
                queueMicrotask(() => {
                    fontCompilation.handleWorkerMessage({
                        data: {
                            id: message.id,
                            type: message.type,
                            success: true
                        }
                    });
                });
            });
            return { fontCompilation, posted };
        }

        async function settleWithin(promise, ms = 1000) {
            let timer;
            const timeout = new Promise((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error('flush did not settle')),
                    ms
                );
            });
            try {
                return await Promise.race([promise, timeout]);
            } finally {
                clearTimeout(timer);
            }
        }

        test('a document the editor unloaded before the flush is replaced with the state taken when it was scheduled', async () => {
            const { fontCompilation, posted } = createReplaceRecorder();
            (fontCompilation.workerDocCacheState.loadedIds ?? new Set()).add(
                'glyph:x'
            );
            const sendSpy = jest.spyOn(fontCompilation, 'sendMessage');
            fontCompilation.scheduleReplaceWorkerDocument(
                'glyph:x',
                new Uint8Array([1]),
                () => new Uint8Array()
            );
            fontCompilation.scheduleReplaceWorkerDocument(
                'glyph:y',
                new Uint8Array([2]),
                () => new Uint8Array([2, 3])
            );

            await settleWithin(
                fontCompilation.awaitWorkerDocumentReadyForCompile()
            );

            expect(sendSpy).toHaveBeenCalledTimes(1);
            expect(posted).toHaveLength(1);
            expect(posted[0].documents).toEqual([
                { documentId: 'glyph:x', state: new Uint8Array([1]) },
                { documentId: 'glyph:y', state: new Uint8Array([2, 3]) }
            ]);
            expect(fontCompilation._queuedWorkerDocumentReplaces.size).toBe(0);
            expect(
                fontCompilation.replaceFlushState.kind === 'flushing'
                    ? fontCompilation.replaceFlushState.promise
                    : null
            ).toBeNull();
            expect(fontCompilation.workerHoldsDocument('glyph:x')).toBe(true);
            expect(fontCompilation.workerHoldsDocument('glyph:y')).toBe(true);
        });

        test('a document unloaded before the flush is read once, never retried', async () => {
            const { fontCompilation, posted } = createReplaceRecorder();
            // Empty while unloaded; a retry would read it again later.
            const reader = jest
                .fn()
                .mockReturnValueOnce(new Uint8Array())
                .mockReturnValue(new Uint8Array([9]));
            fontCompilation.scheduleReplaceWorkerDocument(
                'glyph:x',
                new Uint8Array([1]),
                reader
            );
            await settleWithin(
                fontCompilation.awaitWorkerDocumentReadyForCompile()
            );
            expect(reader).toHaveBeenCalledTimes(1);
            expect(posted.map((message) => message.documents)).toEqual([
                [{ documentId: 'glyph:x', state: new Uint8Array([1]) }]
            ]);
            expect(
                fontCompilation.replaceFlushState.kind === 'flushing'
                    ? fontCompilation.replaceFlushState.promise
                    : null
            ).toBeNull();
        });

        test('a reader that throws fails the flush once, after the rest of the batch', async () => {
            const { fontCompilation, posted } = createReplaceRecorder();
            const errorSpy = jest
                .spyOn(console, 'error')
                .mockImplementation(() => undefined);
            const reader = jest.fn(() => {
                throw new Error('document destroyed');
            });
            try {
                fontCompilation.scheduleReplaceWorkerDocument(
                    'glyph:x',
                    new Uint8Array([1]),
                    reader
                );
                fontCompilation.scheduleReplaceWorkerDocument(
                    'glyph:y',
                    new Uint8Array([2])
                );
                await expect(
                    settleWithin(
                        fontCompilation.awaitWorkerDocumentReadyForCompile()
                    )
                ).rejects.toThrow('document destroyed');
                await new Promise((resolve) => setTimeout(resolve, 0));
                expect(reader).toHaveBeenCalledTimes(1);
                expect(posted.map((message) => message.documents)).toEqual([
                    [{ documentId: 'glyph:y', state: new Uint8Array([2]) }]
                ]);
                expect(
                    fontCompilation.replaceFlushState.kind === 'flushing'
                        ? fontCompilation.replaceFlushState.promise
                        : null
                ).toBeNull();
                expect(fontCompilation.hasWorkerCacheDocument()).toBe(false);
                expect(fontCompilation.workerHoldsDocument('glyph:x')).toBe(
                    false
                );
            } finally {
                errorSpy.mockRestore();
            }
        });

        test('an update sent while a replace is queued is part of the replace, even for an unloaded document', async () => {
            const Y = require('yjs');
            const { fontCompilation, posted } = createReplaceRecorder();
            const doc = new Y.Doc({ gc: false });
            doc.getMap('glyph').set('name', 'x');
            const scheduled = Y.encodeStateAsUpdate(doc);
            const before = Y.encodeStateVector(doc);
            doc.getMap('glyph').set('width', 300);
            const update = Y.encodeStateAsUpdate(doc, before);
            doc.destroy();

            fontCompilation.scheduleReplaceWorkerDocument(
                'glyph:x',
                scheduled,
                () => new Uint8Array()
            );
            await fontCompilation.sendMessage({
                type: 'applyYjsUpdate',
                update,
                documentId: 'glyph:x'
            });
            await settleWithin(
                fontCompilation.awaitWorkerDocumentReadyForCompile()
            );

            const replace = posted.find(
                (message) => message.type === 'replaceYdocDocuments'
            );
            const replaced = new Y.Doc({ gc: false });
            Y.applyUpdate(replaced, replace.documents[0].state);
            expect(replaced.getMap('glyph').toJSON()).toEqual({
                name: 'x',
                width: 300
            });
            replaced.destroy();
        });

        test('a replace queued after a failed sync still goes', async () => {
            const { fontCompilation, posted } = createReplaceRecorder();
            const errorSpy = jest
                .spyOn(console, 'error')
                .mockImplementation(() => undefined);
            try {
                fontCompilation
                    .trackWorkerDocumentSync(
                        Promise.reject(new Error('seed failed'))
                    )
                    .catch(() => undefined);
                fontCompilation.scheduleReplaceWorkerDocument(
                    'glyph:x',
                    new Uint8Array([1])
                );
                await settleWithin(
                    Promise.resolve(
                        fontCompilation.replaceFlushState.kind === 'flushing'
                            ? fontCompilation.replaceFlushState.promise
                            : null
                    )
                );
                expect(
                    fontCompilation.replaceFlushState.kind === 'flushing'
                        ? fontCompilation.replaceFlushState.promise
                        : null
                ).toBeNull();
                expect(posted.map((message) => message.documents)).toEqual([
                    [{ documentId: 'glyph:x', state: new Uint8Array([1]) }]
                ]);

                fontCompilation.scheduleReplaceWorkerDocument(
                    'glyph:y',
                    new Uint8Array([2])
                );
                await settleWithin(
                    fontCompilation
                        .awaitWorkerDocumentReadyForCompile()
                        .catch(() => undefined)
                );
                expect(
                    posted.flatMap((message) =>
                        (message.documents || []).map(
                            (document) => document.documentId
                        )
                    )
                ).toContain('glyph:y');
            } finally {
                errorSpy.mockRestore();
            }
        });

        test('a replace the worker refuses fails once and is not retried', async () => {
            const { fontCompilation } = createReadyFontCompilation();
            const posted = [];
            fontCompilation.worker.postMessage = jest.fn((message) => {
                posted.push(message);
                queueMicrotask(() => {
                    fontCompilation.handleWorkerMessage({
                        data: {
                            id: message.id,
                            type: message.type,
                            error: 'replace failed'
                        }
                    });
                });
            });
            const errorSpy = jest
                .spyOn(console, 'error')
                .mockImplementation(() => undefined);
            try {
                fontCompilation.scheduleReplaceWorkerDocument(
                    'glyph:x',
                    new Uint8Array([1]),
                    () => new Uint8Array([1, 2])
                );
                await expect(
                    settleWithin(
                        fontCompilation.awaitWorkerDocumentReadyForCompile()
                    )
                ).rejects.toThrow('replace failed');
                await new Promise((resolve) => setTimeout(resolve, 10));
                expect(posted).toHaveLength(1);
                expect(
                    fontCompilation.replaceFlushState.kind === 'flushing'
                        ? fontCompilation.replaceFlushState.promise
                        : null
                ).toBeNull();
            } finally {
                errorSpy.mockRestore();
            }
        });
    });

    test('cached editing compiles wait for queued worker document replaces', async () => {
        const { fontCompilation } = createReadyFontCompilation();
        const postedTypes = [];
        fontCompilation.worker.postMessage = jest.fn((message) => {
            postedTypes.push(message.type);
            queueMicrotask(() => {
                fontCompilation.handleWorkerMessage({
                    data: {
                        id: message.id,
                        type: message.type,
                        success: true,
                        result:
                            message.type === 'compileEditingCached'
                                ? new Uint8Array([1, 2, 3])
                                : undefined,
                        filename: 'editing-font.ttf',
                        time_taken: 1
                    }
                });
            });
        });

        fontCompilation.scheduleReplaceWorkerDocument(
            'glyph:adieresis',
            new Uint8Array([9, 10, 11])
        );

        await expect(
            fontCompilation.compileEditingFromJsonCached(
                '7',
                ['a', 'adieresis'],
                { compileSource: 'text-input' }
            )
        ).resolves.toEqual(
            expect.objectContaining({ filename: 'editing-font.ttf' })
        );

        expect(postedTypes).toEqual([
            'replaceYdocDocuments',
            'compileEditingCached'
        ]);
    });

    describe('mirrored Yjs updates', () => {
        function createMirror() {
            const fontCompilation = new FontCompilation({
                connectInterpolation: false
            });
            const posted = [];
            fontCompilation.worker = {
                postMessage: jest.fn((message) => posted.push(message))
            };
            fontCompilation.isInitialized = true;
            const answer = (index) =>
                fontCompilation.handleWorkerMessage({
                    data: {
                        id: posted[index].id,
                        type: posted[index].type,
                        success: true
                    }
                });
            const settle = () =>
                new Promise((resolve) => setTimeout(resolve, 0));
            return { fontCompilation, posted, answer, settle };
        }

        test('are not sent before the worker holds the bridge documents', async () => {
            const { fontCompilation, posted } = createMirror();
            await fontCompilation.mirrorYjsUpdate({
                update: new Uint8Array([1])
            });
            expect(posted).toEqual([]);
        });

        test('queue behind a seed in flight and behind each other', async () => {
            const { fontCompilation, posted, answer, settle } = createMirror();
            const seed = fontCompilation.seedWorkerDocumentSet([
                { documentId: 'glyph:a', bytes: new Uint8Array([1]) }
            ]);
            await settle();
            expect(posted.map((message) => message.type)).toEqual(['seedYdoc']);

            const first = fontCompilation.mirrorYjsUpdate({
                update: new Uint8Array([2])
            });
            const second = fontCompilation.mirrorYjsUpdate({
                update: new Uint8Array([3])
            });
            await settle();
            // Nothing dropped while the seed is in flight; nothing overtakes it.
            expect(posted).toHaveLength(1);

            answer(0);
            await seed;
            await settle();
            expect(posted.map((message) => message.type)).toEqual([
                'seedYdoc',
                'applyYjsUpdate'
            ]);
            expect(posted[1].update).toEqual(new Uint8Array([2]));

            answer(1);
            await first;
            await settle();
            expect(posted[2].update).toEqual(new Uint8Array([3]));
            answer(2);
            await second;
        });

        test('stop once the documents are no longer the bridge’s', async () => {
            const { fontCompilation, posted, answer, settle } = createMirror();
            const seed = fontCompilation.seedWorkerDocumentSet([
                { documentId: 'glyph:a', bytes: new Uint8Array([1]) }
            ]);
            await settle();
            answer(0);
            await seed;

            fontCompilation.setWorkerCacheDocumentReady(false);
            await fontCompilation.mirrorYjsUpdate({
                update: new Uint8Array([2])
            });
            expect(posted).toHaveLength(1);
        });
    });

    describe('glyph documents and terminal worker errors', () => {
        function createAnsweringFontCompilation(answer) {
            const fontCompilation = new FontCompilation({
                connectInterpolation: false
            });
            const posted = [];
            fontCompilation.worker = {
                postMessage: jest.fn((message) => {
                    posted.push(message);
                    Promise.resolve().then(() =>
                        fontCompilation.handleWorkerMessage({
                            data: {
                                id: message.id,
                                type: message.type,
                                ...answer(message)
                            }
                        })
                    );
                })
            };
            fontCompilation.isInitialized = true;
            return { fontCompilation, posted };
        }

        test('a new glyph document reaches the worker whole before its first update', async () => {
            const { fontCompilation, posted } = createAnsweringFontCompilation(
                () => ({ success: true })
            );
            await fontCompilation.seedWorkerDocumentSet([
                { documentId: 'font-core', bytes: new Uint8Array([0, 0]) }
            ]);
            const wholeState = new Uint8Array([9, 9, 9]);
            const originalBridge = window.patchSyncEngine;
            window.patchSyncEngine = {
                encodeDocumentState: jest.fn(() => wholeState)
            };
            try {
                await fontCompilation.mirrorYjsUpdate({
                    update: new Uint8Array([4, 5, 6]),
                    changedGlyphs: ['a'],
                    documentId: 'glyph:1'
                });
                await fontCompilation.mirrorYjsUpdate({
                    update: new Uint8Array([7, 8]),
                    changedGlyphs: ['a'],
                    documentId: 'glyph:1'
                });
            } finally {
                window.patchSyncEngine = originalBridge;
            }
            expect(posted.map((message) => message.type)).toEqual([
                'seedYdoc',
                'replaceYdocDocuments',
                'applyYjsUpdate',
                'applyYjsUpdate'
            ]);
            expect(posted[1].documents).toEqual([
                { documentId: 'glyph:1', state: wholeState }
            ]);
            expect(fontCompilation.workerHoldsDocument('glyph:1')).toBe(true);
        });

        test('an update for a glyph document the editor cannot send whole is refused', async () => {
            const { fontCompilation, posted } = createAnsweringFontCompilation(
                () => ({ success: true })
            );
            await expect(
                fontCompilation.ensureWorkerHoldsDocument('glyph:2', () => null)
            ).rejects.toThrow(/does not hold that document/);
            expect(posted).toEqual([]);
        });

        test('a ClockGapError marks the named document broken and is not retried', async () => {
            const { fontCompilation, posted } = createAnsweringFontCompilation(
                (message) =>
                    message.type === 'applyYjsUpdate'
                        ? {
                              error: 'apply_yjs_update: ClockGapError: document glyph:3: client 7 needs clock 4, have 2'
                          }
                        : { success: true }
            );
            await fontCompilation.seedWorkerDocumentSet([
                { documentId: 'font-core', bytes: new Uint8Array([0, 0]) },
                { documentId: 'glyph:3', bytes: new Uint8Array([3]) }
            ]);
            const originalBridge = window.patchSyncEngine;
            const markDocumentBroken = jest.fn();
            window.patchSyncEngine = { markDocumentBroken };
            try {
                await expect(
                    fontCompilation.mirrorYjsUpdate({
                        update: new Uint8Array([4, 5, 6]),
                        changedGlyphs: ['a'],
                        documentId: 'glyph:3'
                    })
                ).rejects.toThrow('ClockGapError');
            } finally {
                window.patchSyncEngine = originalBridge;
            }
            expect(markDocumentBroken).toHaveBeenCalledWith(
                'glyph:3',
                expect.any(Error)
            );
            expect(posted.map((message) => message.type)).toEqual([
                'seedYdoc',
                'applyYjsUpdate'
            ]);
        });

        test('a failed catch-up replace is surfaced to the compile that waits for it', async () => {
            const { fontCompilation } = createAnsweringFontCompilation(() => ({
                error: 'seed_ydoc_document: BrokenDocumentError: document glyph:4 is broken: gap'
            }));
            const originalBridge = window.patchSyncEngine;
            const markDocumentBroken = jest.fn();
            window.patchSyncEngine = { markDocumentBroken };
            const errorSpy = jest
                .spyOn(console, 'error')
                .mockImplementation(() => undefined);
            try {
                fontCompilation.scheduleReplaceWorkerDocument(
                    'glyph:4',
                    new Uint8Array([1])
                );
                await expect(
                    fontCompilation.awaitWorkerDocumentReadyForCompile()
                ).rejects.toThrow('BrokenDocumentError');
                await new Promise((resolve) => setTimeout(resolve, 0));
                expect(markDocumentBroken).toHaveBeenCalledWith(
                    'glyph:4',
                    expect.any(Error)
                );
                expect(fontCompilation.hasWorkerCacheDocument()).toBe(false);
            } finally {
                window.patchSyncEngine = originalBridge;
                errorSpy.mockRestore();
            }
        });

        test('does not re-open workerCacheDocumentReady when a concurrent mutation resolves after an earlier mutation failed', async () => {
            const fc = new FontCompilation({ connectInterpolation: false });
            const posted = [];
            fc.worker = {
                postMessage: (message) => {
                    posted.push(message);
                }
            };
            fc.isInitialized = true;
            fc.setWorkerCacheDocumentReady(true);

            const p1 = fc.sendMessage({
                type: 'applyYjsUpdate',
                update: new Uint8Array([1, 2, 3]),
                documentId: 'font-core'
            });
            const p2 = fc.sendMessage({
                type: 'applyYjsUpdate',
                update: new Uint8Array([4, 5, 6]),
                documentId: 'font-core'
            });

            // Mutation 1 fails (worker discards Y.Doc)
            fc.handleWorkerMessage({
                data: {
                    id: posted[0].id,
                    type: 'applyYjsUpdate',
                    error: 'apply_yjs_update failed'
                }
            });
            await expect(p1).rejects.toThrow('apply_yjs_update failed');
            expect(fc.hasWorkerCacheDocument()).toBe(false);

            // Mutation 2 resolves with skipped: 'ydoc_not_initialized' (or even ok)
            fc.handleWorkerMessage({
                data: {
                    id: posted[1].id,
                    type: 'applyYjsUpdate',
                    success: true,
                    skipped: 'ydoc_not_initialized'
                }
            });
            await p2;
            expect(fc.hasWorkerCacheDocument()).toBe(false);
        });

        test('compileFromJson forwards compileFeatureOverlay in worker payload', async () => {
            const fc = new FontCompilation({ connectInterpolation: false });
            const posted = [];
            fc.worker = {
                postMessage: (message) => {
                    posted.push(message);
                    queueMicrotask(() => {
                        fc.handleWorkerMessage({
                            data: {
                                id: message.id,
                                type: 'compiled',
                                result: new Uint8Array([0, 1, 0, 0]).buffer,
                                time_taken: 1
                            }
                        });
                    });
                }
            };
            fc.isInitialized = true;
            fc.setCompileFeatureOverlay('pos A B -25;');

            await fc.compileFromJson('{"glyphs":[]}', 'test.ttf', 'user');

            expect(posted[0].type).toBe('compile');
            expect(posted[0].featureOverlay).toBe('pos A B -25;');
        });

        test('handleWorkerError rejects pendingCompilations and clears worker readiness/loaded docs', async () => {
            const fc = new FontCompilation({ connectInterpolation: false });
            fc.worker = { postMessage: jest.fn() };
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
            if (fc._workerDocCacheState.loadedIds) {
                fc._workerDocCacheState = {
                    ...fc._workerDocCacheState,
                    loadedIds: new Set(['font-core', 'glyph:g1'])
                };
            }
            fc.setWorkerCacheDocumentReady(true);

            const pendingCompile = fc.sendMessage({
                type: 'compileEditingCached',
                babelfontJson: '__incremental_drawing__'
            });

            const errorSpy = jest
                .spyOn(console, 'error')
                .mockImplementation(() => undefined);
            try {
                fc.handleWorkerError({ message: 'RuntimeError: unreachable' });
                await expect(pendingCompile).rejects.toThrow(
                    'Font compilation worker error: RuntimeError: unreachable'
                );
            } finally {
                errorSpy.mockRestore();
            }

            expect(fc.pendingCompilations.size).toBe(0);
            expect(fc.hasWorkerCacheDocument()).toBe(false);
            expect(fc.hasSeededWorkerDocuments()).toBe(false);
            expect(fc.workerHoldsDocument('glyph:g1')).toBe(false);
        });

        test('failed applyYjsUpdate clears workerLoadedDocumentIds alongside workerDocumentsSeeded', async () => {
            const fc = new FontCompilation({ connectInterpolation: false });
            const posted = [];
            fc.worker = {
                postMessage: (message) => {
                    posted.push(message);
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
            if (fc._workerDocCacheState.loadedIds) {
                fc._workerDocCacheState = {
                    ...fc._workerDocCacheState,
                    loadedIds: new Set(['font-core', 'glyph:g1'])
                };
            }
            fc.setWorkerCacheDocumentReady(true);

            const pending = fc.sendMessage({
                type: 'applyYjsUpdate',
                update: new Uint8Array([1, 2, 3]),
                documentId: 'glyph:g1'
            });

            fc.handleWorkerMessage({
                data: {
                    id: posted[0].id,
                    type: 'applyYjsUpdate',
                    error: 'apply_yjs_update failed'
                }
            });

            await expect(pending).rejects.toThrow('apply_yjs_update failed');
            expect(fc.hasSeededWorkerDocuments()).toBe(false);
            expect(fc.workerHoldsDocument('glyph:g1')).toBe(false);
            expect(fc.workerHoldsDocument('font-core')).toBe(false);
        });

        test('clearCache resets workerDocumentsSeeded and workerLoadedDocumentIds', async () => {
            const fc = new FontCompilation({ connectInterpolation: false });
            const posted = [];
            fc.worker = {
                postMessage: (message) => {
                    posted.push(message);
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
            if (fc._workerDocCacheState.loadedIds) {
                fc._workerDocCacheState = {
                    ...fc._workerDocCacheState,
                    loadedIds: new Set(['font-core', 'glyph:g1'])
                };
            }
            fc.setWorkerCacheDocumentReady(true);

            const pending = fc.sendMessage({ type: 'clearCache' });
            fc.handleWorkerMessage({
                data: { id: posted[0].id, type: 'clearCache', success: true }
            });
            await pending;

            expect(fc.hasWorkerCacheDocument()).toBe(false);
            expect(fc.hasSeededWorkerDocuments()).toBe(false);
            expect(fc.workerHoldsDocument('font-core')).toBe(false);
            expect(fc.workerHoldsDocument('glyph:g1')).toBe(false);
        });

        test('unknown compilation target throws instead of silently compiling with empty options', async () => {
            const { fontCompilation } = createReadyFontCompilation();

            await expect(
                fontCompilation.compileFromJson(
                    '{"glyphs":[]}',
                    'font.babelfont',
                    'nonexistent-target'
                )
            ).rejects.toThrow('Unknown compilation target: nonexistent-target');

            await expect(
                fontCompilation.compileCached('nonexistent-target')
            ).rejects.toThrow('Unknown compilation target: nonexistent-target');

            await expect(
                fontCompilation.compileCommittedDebugFont(
                    ['a'],
                    'debug.ttf',
                    'nonexistent-target'
                )
            ).rejects.toThrow('Unknown compilation target: nonexistent-target');
        });

        test('requestOpenFontConversion deduplicates shared ArrayBuffer transfers and rejects on worker error', async () => {
            const {
                fontCompilation: singletonFc,
                requestOpenFontConversion
            } = require('../js/font-compilation');
            const listeners = new Map();
            const postedTransfers = [];
            const originalWorker = singletonFc.worker;
            const originalInit = singletonFc.isInitialized;
            singletonFc.isInitialized = true;
            singletonFc.worker = {
                addEventListener: (event, fn) => {
                    if (!listeners.has(event)) listeners.set(event, new Set());
                    listeners.get(event).add(fn);
                },
                removeEventListener: (event, fn) => {
                    listeners.get(event)?.delete(fn);
                },
                postMessage: (message, transfer) => {
                    postedTransfers.push(transfer || []);
                    queueMicrotask(() => {
                        for (const fn of listeners.get('message') || []) {
                            fn({
                                data: {
                                    id: message.id,
                                    type: 'openFont',
                                    babelfontJson: '{"ok":true}'
                                }
                            });
                        }
                    });
                }
            };

            try {
                // Two views sharing one underlying ArrayBuffer must not
                // produce duplicate buffers in the transfer list.
                const shared = new ArrayBuffer(16);
                const viewA = new Uint8Array(shared, 0, 8);
                const viewB = new Uint8Array(shared, 8, 8);
                const json = await requestOpenFontConversion({
                    filename: 'test.glyphspackage',
                    packageEntries: { 'a.glyph': viewA, 'b.glyph': viewB }
                });
                expect(json).toBe('{"ok":true}');
                expect(postedTransfers[0].length).toBe(2);
                expect(new Set(postedTransfers[0]).size).toBe(2);

                // Worker error event rejects immediately instead of hanging.
                singletonFc.worker.postMessage = () => {
                    queueMicrotask(() => {
                        for (const fn of listeners.get('error') || []) {
                            fn({ message: 'OOM crash' });
                        }
                    });
                };
                await expect(
                    requestOpenFontConversion({
                        filename: 'crash.glyphs',
                        contents: '()'
                    })
                ).rejects.toThrow('Font conversion worker error: OOM crash');
            } finally {
                singletonFc.worker = originalWorker;
                singletonFc.isInitialized = originalInit;
            }
        });

        test('stale in-flight document mutation does not re-open readiness after resetWorkerDocumentTracking', async () => {
            const { fontCompilation, getPostedMessage } =
                createReadyFontCompilation();

            const staleReplace = fontCompilation.sendMessage({
                type: 'replaceYdocDocuments',
                documents: [
                    {
                        documentId: 'glyph:old',
                        state: new Uint8Array([1, 2, 3])
                    }
                ]
            });
            const staleId = getPostedMessage().id;
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(false);

            // Simulate opening a new font (which resets tracking and clears Rust cache).
            fontCompilation.resetWorkerDocumentTracking();
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(false);
            expect(fontCompilation.workerHoldsDocument('glyph:old')).toBe(
                false
            );

            // Old font's replace finishes after the reset: must NOT re-open readiness
            // or re-register the old document ID.
            fontCompilation.handleWorkerMessage({
                data: {
                    id: staleId,
                    type: 'replaceYdocDocuments',
                    success: true
                }
            });
            await expect(staleReplace).resolves.toEqual(
                expect.objectContaining({ success: true })
            );
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(false);
            expect(fontCompilation.workerHoldsDocument('glyph:old')).toBe(
                false
            );

            // A subsequent seed for the new font still opens readiness cleanly.
            const newSeed = fontCompilation.sendMessage({
                type: 'seedYdoc',
                documents: [
                    {
                        documentId: 'font-core',
                        state: new Uint8Array([4, 5, 6])
                    }
                ]
            });
            fontCompilation.handleWorkerMessage({
                data: {
                    id: getPostedMessage().id,
                    type: 'seedYdoc',
                    success: true
                }
            });
            await expect(newSeed).resolves.toEqual(
                expect.objectContaining({ success: true })
            );
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(true);
            expect(fontCompilation.workerHoldsDocument('font-core')).toBe(true);
        });

        test('tracks each logical document sync once and transfers replaceYdocDocuments buffers', async () => {
            const Y = require('yjs');
            const { fontCompilation } = createReadyFontCompilation();
            const worker = fontCompilation.worker;

            const doc = new Y.Doc();
            doc.getMap('font').set('upm', 1000);
            const seedBytes = Y.encodeStateAsUpdate(doc);
            const seedPromise = fontCompilation.seedWorkerDocumentSet([
                { documentId: 'font-core', bytes: seedBytes }
            ]);
            await Promise.resolve();
            expect(
                fontCompilation.docSyncChainState.kind === 'syncing'
                    ? fontCompilation.docSyncChainState.pendingCount
                    : 0
            ).toBe(1);
            const seedCall = worker.postMessage.mock.calls.at(-1);
            fontCompilation.handleWorkerMessage({
                data: {
                    id: seedCall[0].id,
                    type: 'seedYdoc',
                    success: true
                }
            });
            await seedPromise;
            await fontCompilation.awaitWorkerDocumentSync();
            expect(
                fontCompilation.docSyncChainState.kind === 'syncing'
                    ? fontCompilation.docSyncChainState.pendingCount
                    : 0
            ).toBe(0);

            const replaceBytes = new Uint8Array([10, 20, 30, 40]);
            const replaceBuffer = replaceBytes.buffer;
            const replacePromise = fontCompilation.replaceWorkerDocuments([
                { documentId: 'glyph:a', bytes: replaceBytes }
            ]);
            await Promise.resolve();
            expect(
                fontCompilation.docSyncChainState.kind === 'syncing'
                    ? fontCompilation.docSyncChainState.pendingCount
                    : 0
            ).toBe(1);
            const replaceCall = worker.postMessage.mock.calls.at(-1);
            expect(replaceCall[0].type).toBe('replaceYdocDocuments');
            expect(replaceCall[1]).toContain(replaceBuffer);
            fontCompilation.handleWorkerMessage({
                data: {
                    id: replaceCall[0].id,
                    type: 'replaceYdocDocuments',
                    success: true
                }
            });
            await replacePromise;
            await fontCompilation.awaitWorkerDocumentSync();
            expect(
                fontCompilation.docSyncChainState.kind === 'syncing'
                    ? fontCompilation.docSyncChainState.pendingCount
                    : 0
            ).toBe(0);

            const mirrorPromise = fontCompilation.mirrorYjsUpdate({
                documentId: 'font-core',
                update: new Uint8Array([7, 8, 9])
            });
            expect(
                fontCompilation.docSyncChainState.kind === 'syncing'
                    ? fontCompilation.docSyncChainState.pendingCount
                    : 0
            ).toBe(1);
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            const mirrorCall = worker.postMessage.mock.calls.at(-1);
            expect(mirrorCall[0].type).toBe('applyYjsUpdate');
            expect(
                fontCompilation.docSyncChainState.kind === 'syncing'
                    ? fontCompilation.docSyncChainState.pendingCount
                    : 0
            ).toBe(1);
            fontCompilation.handleWorkerMessage({
                data: {
                    id: mirrorCall[0].id,
                    type: 'applyYjsUpdate',
                    success: true
                }
            });
            await mirrorPromise;
            await fontCompilation.awaitWorkerDocumentSync();
            expect(
                fontCompilation.docSyncChainState.kind === 'syncing'
                    ? fontCompilation.docSyncChainState.pendingCount
                    : 0
            ).toBe(0);
        });

        test('mirrorYjsUpdate drops stale update if font switches and re-seeds while queued', async () => {
            const fontCompilation = new FontCompilation({
                connectInterpolation: false
            });
            const posted = [];
            fontCompilation.worker = {
                postMessage: jest.fn((message) => posted.push(message))
            };
            fontCompilation.isInitialized = true;
            const settle = () =>
                new Promise((resolve) => setTimeout(resolve, 0));

            // Font A starts seeding.
            const seedA = fontCompilation.seedWorkerDocumentSet([
                { documentId: 'font-core', bytes: new Uint8Array([0, 0]) }
            ]);
            await settle();
            expect(posted).toHaveLength(1);

            // Queue a mirrored update for Font A while Font A's seed is in flight.
            const staleUpdateA = fontCompilation.mirrorYjsUpdate({
                documentId: 'font-core',
                update: new Uint8Array([9, 9, 9])
            });

            // Switch to Font B: reset tracking (bumps epoch) and seed Font B.
            fontCompilation.resetWorkerDocumentTracking();
            const seedB = fontCompilation.seedWorkerDocumentSet([
                { documentId: 'font-core', bytes: new Uint8Array([0, 0]) }
            ]);
            await settle();
            expect(posted).toHaveLength(2);

            // Resolve Font A's seed, then Font B's seed.
            fontCompilation.handleWorkerMessage({
                data: { id: posted[0].id, type: 'seedYdoc', success: true }
            });
            fontCompilation.handleWorkerMessage({
                data: { id: posted[1].id, type: 'seedYdoc', success: true }
            });
            await Promise.all([seedA, seedB, staleUpdateA]);
            await settle();

            // Font A's stale update must NOT be forwarded to Font B.
            expect(posted.map((m) => m.type)).toEqual(['seedYdoc', 'seedYdoc']);
        });

        test('stale replace flush failure from previous font epoch does not clear new font readiness', async () => {
            const fontCompilation = new FontCompilation({
                connectInterpolation: false
            });
            const posted = [];
            fontCompilation.worker = {
                postMessage: jest.fn((message) => posted.push(message))
            };
            fontCompilation.isInitialized = true;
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
            fontCompilation.setWorkerCacheDocumentReady(true);

            const originalBridge = window.patchSyncEngine;
            const markDocumentBroken = jest.fn();
            window.patchSyncEngine = { markDocumentBroken };
            const errorSpy = jest
                .spyOn(console, 'error')
                .mockImplementation(() => undefined);
            try {
                // Schedule a replace for Font A and let it post to the worker.
                fontCompilation.scheduleReplaceWorkerDocument(
                    'glyph:a',
                    new Uint8Array([1, 2, 3])
                );
                await new Promise((resolve) => setTimeout(resolve, 0));
                expect(posted).toHaveLength(1);
                expect(posted[0].type).toBe('replaceYdocDocuments');

                // Switch to Font B before Font A's replace settles.
                fontCompilation.resetWorkerDocumentTracking();
                const seedB = fontCompilation.seedWorkerDocumentSet([
                    { documentId: 'font-core', bytes: new Uint8Array([0, 0]) }
                ]);
                await new Promise((resolve) => setTimeout(resolve, 0));
                expect(posted).toHaveLength(2);

                // Worker is FIFO: Font A's old replace fails first with a
                // terminal error while Font B's seed is in flight.
                fontCompilation.handleWorkerMessage({
                    data: {
                        id: posted[0].id,
                        type: 'replaceYdocDocuments',
                        error: 'seed_ydoc_document: BrokenDocumentError: document glyph:a is broken: gap'
                    }
                });
                await new Promise((resolve) => setTimeout(resolve, 0));

                // Then Font B's seed succeeds.
                fontCompilation.handleWorkerMessage({
                    data: { id: posted[1].id, type: 'seedYdoc', success: true }
                });
                await seedB;
                await new Promise((resolve) => setTimeout(resolve, 0));

                // Font B's readiness, seeded flag, and bridge state must remain intact.
                expect(fontCompilation.hasWorkerCacheDocument()).toBe(true);
                expect(fontCompilation.hasSeededWorkerDocuments()).toBe(true);
                expect(markDocumentBroken).not.toHaveBeenCalled();
            } finally {
                window.patchSyncEngine = originalBridge;
                errorSpy.mockRestore();
            }
        });

        test('resetWorkerDocumentTracking clears in-flight storeFontJson dedup state so re-storing posts cleanly', async () => {
            const posted = [];
            const fontCompilation = new FontCompilation();
            fontCompilation.worker = {
                postMessage: jest.fn((message) => posted.push(message))
            };
            fontCompilation.isInitialized = true;

            const payload = '{"glyphs":[]}';
            const firstStore = fontCompilation.sendMessage({
                type: 'storeFontJson',
                babelfontJson: payload
            });
            expect(posted).toHaveLength(1);
            expect(posted[0].type).toBe('storeFontJson');

            // Reset tracking (e.g. openFont / clearCache) while first storeFontJson is in flight.
            fontCompilation.resetWorkerDocumentTracking();

            // Settle the old-epoch storeFontJson response.
            fontCompilation.handleWorkerMessage({
                data: {
                    id: posted[0].id,
                    type: 'storeFontJson',
                    success: true
                }
            });
            await firstStore;

            // A subsequent storeFontJson with the same payload must NOT join the
            // stale promise — it must post a fresh storeFontJson to the worker.
            const secondStore = fontCompilation.sendMessage({
                type: 'storeFontJson',
                babelfontJson: payload
            });
            expect(posted).toHaveLength(2);
            expect(posted[1].type).toBe('storeFontJson');

            fontCompilation.handleWorkerMessage({
                data: {
                    id: posted[1].id,
                    type: 'storeFontJson',
                    success: true
                }
            });
            await secondStore;
        });

        test('resetWorkerDocumentTracking resets inFlightDocumentMutationCount and ignores stale-epoch mutation settlements', async () => {
            const posted = [];
            const fontCompilation = new FontCompilation();
            fontCompilation.worker = {
                postMessage: jest.fn((message) => posted.push(message))
            };
            fontCompilation.isInitialized = true;

            // Start an epoch-0 mutation that stays in flight across reset.
            const staleUpdate = fontCompilation.sendMessage({
                type: 'applyYjsUpdate',
                update: new Uint8Array([1, 2, 3]),
                changedGlyphs: ['a']
            });
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(false);

            // Reset tracking (e.g. openFont / clearCache) -> epoch 1.
            fontCompilation.resetWorkerDocumentTracking();

            // Start an epoch-1 seedYdoc.
            const freshSeed = fontCompilation.sendMessage({
                type: 'seedYdoc',
                state: new Uint8Array([4, 5, 6])
            });
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(false);

            // Settle the epoch-1 seedYdoc BEFORE the stale epoch-0 mutation:
            // workerCacheDocumentReady must become true immediately (not blocked by epoch 0).
            fontCompilation.handleWorkerMessage({
                data: {
                    id: posted[1].id,
                    type: 'seedYdoc',
                    success: true
                }
            });
            await freshSeed;
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(true);

            // Now start another epoch-1 mutation, then settle the stale epoch-0
            // mutation first: it must NOT decrement epoch-1's in-flight count
            // or flip workerCacheDocumentReady true prematurely.
            const activeUpdate = fontCompilation.sendMessage({
                type: 'applyYjsUpdate',
                update: new Uint8Array([7, 8, 9]),
                changedGlyphs: ['b']
            });
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(false);

            fontCompilation.handleWorkerMessage({
                data: {
                    id: posted[0].id,
                    type: 'applyYjsUpdate',
                    success: true
                }
            });
            await staleUpdate;
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(false);

            fontCompilation.handleWorkerMessage({
                data: {
                    id: posted[2].id,
                    type: 'applyYjsUpdate',
                    success: true
                }
            });
            await activeUpdate;
            expect(fontCompilation.hasWorkerCacheDocument()).toBe(true);
        });

        test('mirrorYjsUpdate arriving right after scheduleReplaceWorkerDocument pops its batch never overtakes replaceYdocDocuments', async () => {
            const posted = [];
            fontCompilation.worker = {
                postMessage: jest.fn((msg) => {
                    posted.push(msg);
                    queueMicrotask(() => {
                        fontCompilation.handleWorkerMessage({
                            data: {
                                id: msg.id,
                                type: msg.type,
                                success: true
                            }
                        });
                    });
                })
            };
            fontCompilation.isInitialized = true;

            await fontCompilation.seedWorkerDocumentSet([
                { documentId: 'font-core', bytes: new Uint8Array([1, 2]) },
                { documentId: 'glyph:g-ao', bytes: new Uint8Array([3, 4]) }
            ]);
            posted.length = 0;

            let mirrorPromise = null;
            // Simulate a local edit arriving on the exact microtask after
            // _ensureWorkerDocumentReplaceFlush pops the queued batch (via the
            // live reader / same-turn callback before replaceWorkerDocuments
            // yields).
            fontCompilation.scheduleReplaceWorkerDocument(
                'glyph:g-ao',
                new Uint8Array([5, 6]),
                () => {
                    queueMicrotask(() => {
                        mirrorPromise = fontCompilation.mirrorYjsUpdate({
                            documentId: 'glyph:g-ao',
                            update: new Uint8Array([7, 8]),
                            changedGlyphs: ['a_o']
                        });
                    });
                    return new Uint8Array([5, 6, 9]);
                }
            );

            await fontCompilation.awaitWorkerDocumentReadyForCompile();
            expect(mirrorPromise).not.toBeNull();
            await mirrorPromise;

            expect(posted.map((msg) => msg.type)).toEqual([
                'replaceYdocDocuments',
                'applyYjsUpdate'
            ]);
        });

        test('mirrorYjsUpdate skips font-deps and catalog:* shards without flapping worker readiness', async () => {
            const posted = [];
            fontCompilation.worker = {
                postMessage: jest.fn((msg) => {
                    posted.push(msg);
                    queueMicrotask(() => {
                        fontCompilation.handleWorkerMessage({
                            data: {
                                id: msg.id,
                                type: msg.type,
                                success: true
                            }
                        });
                    });
                })
            };
            fontCompilation.isInitialized = true;

            await fontCompilation.seedWorkerDocumentSet([
                { documentId: 'font-core', bytes: new Uint8Array([1, 2]) }
            ]);
            await fontCompilation.awaitWorkerDocumentSync();
            posted.length = 0;

            expect(fontCompilation.workerDocCacheState.kind).toBe('ready');

            const p1 = fontCompilation.mirrorYjsUpdate({
                documentId: 'font-deps',
                update: new Uint8Array([3, 4])
            });
            const p2 = fontCompilation.mirrorYjsUpdate({
                documentId: 'catalog:0',
                update: new Uint8Array([5, 6])
            });

            expect(fontCompilation.workerDocCacheState.kind).toBe('ready');
            expect(fontCompilation.hasPendingWorkerDocumentSync()).toBe(false);
            await Promise.all([p1, p2]);
            expect(posted).toEqual([]);
        });

        test('compileCached waits for mirrorYjsUpdate arriving during awaitWorkerDocumentReadyForCompile return microtask', async () => {
            const posted = [];
            fontCompilation.worker = {
                postMessage: jest.fn((msg) => {
                    posted.push(msg);
                    queueMicrotask(() => {
                        fontCompilation.handleWorkerMessage({
                            data: {
                                id: msg.id,
                                type: msg.type,
                                success: true,
                                result:
                                    msg.type === 'compileCached'
                                        ? new Uint8Array([9, 9, 9])
                                        : undefined,
                                time_taken: 1
                            }
                        });
                    });
                })
            };
            fontCompilation.isInitialized = true;

            await fontCompilation.seedWorkerDocumentSet([
                { documentId: 'font-core', bytes: new Uint8Array([1, 2]) },
                { documentId: 'glyph:g-q', bytes: new Uint8Array([3, 4]) }
            ]);
            posted.length = 0;

            let injected = false;
            const origAwaitReady =
                fontCompilation.awaitWorkerDocumentReadyForCompile.bind(
                    fontCompilation
                );
            const spy = jest
                .spyOn(fontCompilation, 'awaitWorkerDocumentReadyForCompile')
                .mockImplementation(async () => {
                    await origAwaitReady();
                    if (!injected) {
                        injected = true;
                        // Simulate a remote mirror arriving right as
                        // awaitWorkerDocumentReadyForCompile resolves.
                        void fontCompilation.mirrorYjsUpdate({
                            documentId: 'glyph:g-q',
                            update: new Uint8Array([7, 8]),
                            changedGlyphs: ['q']
                        });
                    }
                });

            try {
                const compiled = await fontCompilation.compileCached(
                    'user',
                    'export.ttf'
                );
                expect(Array.from(compiled.result)).toEqual([9, 9, 9]);
                expect(posted.map((msg) => msg.type)).toEqual([
                    'applyYjsUpdate',
                    'compileCached'
                ]);
            } finally {
                spy.mockRestore();
            }
        });
    });
});
