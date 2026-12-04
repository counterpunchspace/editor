const { FontCompilation } = require('../js/font-compilation');

describe('Mega-Round 41 compile pipeline audit fixes', () => {
    function createSeededFontCompilation(loadedDocs = ['font-core']) {
        const fontCompilation = new FontCompilation({
            connectInterpolation: false
        });
        const posted = [];
        fontCompilation.worker = {
            postMessage: jest.fn((message) => {
                posted.push(message);
            })
        };
        fontCompilation.isInitialized = true;
        fontCompilation.setWorkerCacheDocumentReady(true);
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
        if (fontCompilation._workerDocCacheState.loadedIds) {
            fontCompilation._workerDocCacheState = {
                ...fontCompilation._workerDocCacheState,
                loadedIds: new Set(loadedDocs)
            };
        }
        return { fontCompilation, posted };
    }

    test('M41 #1931.1: stale applyYjsUpdate rejection after newer seedYdoc does not clear workerDocumentsSeeded', async () => {
        const { fontCompilation, posted } = createSeededFontCompilation([
            'font-core',
            'glyph:g1'
        ]);

        // 1. Start an applyYjsUpdate (captures pre-seed replaceFlushEpoch).
        const staleUpdatePromise = fontCompilation.sendMessage({
            type: 'applyYjsUpdate',
            documentId: 'glyph:g1',
            update: new Uint8Array([1, 2, 3]),
            changedGlyphs: ['A']
        });
        const staleMsg = posted[0];

        // 2. Post a newer seedYdoc (bumps replaceFlushEpoch).
        const seedPromise = fontCompilation.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([4, 5, 6]) },
            { documentId: 'glyph:g1', bytes: new Uint8Array([7, 8, 9]) }
        ]);
        await Promise.resolve();
        const seedMsg = posted[1];
        expect(seedMsg.type).toBe('seedYdoc');

        // 3. Stale applyYjsUpdate rejects first (FIFO worker order).
        fontCompilation.handleWorkerMessage({
            data: {
                id: staleMsg.id,
                type: 'applyYjsUpdate',
                success: false,
                error: 'ClockGapError: document glyph:g1: stale packet'
            }
        });
        await expect(staleUpdatePromise).rejects.toThrow('ClockGapError');

        // 4. Newer seedYdoc resolves.
        fontCompilation.handleWorkerMessage({
            data: {
                id: seedMsg.id,
                type: 'seedYdoc',
                success: true
            }
        });
        await expect(seedPromise).resolves.toBeUndefined();

        // Worker must remain seeded and ready so subsequent mirrorYjsUpdate calls are NOT dropped.
        expect(fontCompilation.hasSeededWorkerDocuments()).toBe(true);
        expect(fontCompilation.hasWorkerCacheDocument()).toBe(true);
        expect(fontCompilation.workerHoldsDocument('glyph:g1')).toBe(true);

        const nextUpdatePromise = fontCompilation.mirrorYjsUpdate({
            documentId: 'glyph:g1',
            update: new Uint8Array([10, 11, 12]),
            changedGlyphs: ['A']
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(posted.length).toBe(3);
        expect(posted[2].type).toBe('applyYjsUpdate');
        fontCompilation.handleWorkerMessage({
            data: {
                id: posted[2].id,
                type: 'applyYjsUpdate',
                success: true,
                result: '{"changedGlyphs":["A"]}'
            }
        });
        await expect(nextUpdatePromise).resolves.toBeUndefined();
    });

    test('M41 #1931.2: unloadWorkerDocuments waits behind queued mirrorYjsUpdate', async () => {
        const { fontCompilation, posted } = createSeededFontCompilation([
            'font-core',
            'glyph:g1'
        ]);

        // Hold pendingWorkerDocumentSync open with a prior in-flight update.
        let releasePrior;
        const priorSync = new Promise((resolve) => {
            releasePrior = resolve;
        });
        fontCompilation.trackWorkerDocumentSync(priorSync);

        // Queue a mirrorYjsUpdate for glyph:g1, then immediately request unload of glyph:g1.
        const mirrorPromise = fontCompilation.mirrorYjsUpdate({
            documentId: 'glyph:g1',
            update: new Uint8Array([1, 2, 3]),
            changedGlyphs: ['A']
        });
        const unloadPromise = fontCompilation.unloadWorkerDocuments([
            'glyph:g1'
        ]);

        // Unload must NOT have jumped ahead synchronously.
        expect(posted).toHaveLength(0);
        expect(fontCompilation.workerHoldsDocument('glyph:g1')).toBe(true);

        // Release the prior sync: applyYjsUpdate must be posted FIRST.
        releasePrior();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(posted).toHaveLength(1);
        expect(posted[0].type).toBe('applyYjsUpdate');
        expect(posted[0].documentId).toBe('glyph:g1');

        // Resolve applyYjsUpdate: now unloadYdocDocuments must be posted SECOND.
        fontCompilation.handleWorkerMessage({
            data: {
                id: posted[0].id,
                type: 'applyYjsUpdate',
                success: true,
                result: '{"changedGlyphs":["A"]}'
            }
        });
        await mirrorPromise;
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(posted).toHaveLength(2);
        expect(posted[1].type).toBe('unloadYdocDocuments');
        expect(posted[1].documentIds).toEqual(['glyph:g1']);
        expect(fontCompilation.workerHoldsDocument('glyph:g1')).toBe(false);

        fontCompilation.handleWorkerMessage({
            data: {
                id: posted[1].id,
                type: 'unloadYdocDocuments',
                success: true,
                removedCount: 1
            }
        });
        await expect(unloadPromise).resolves.toBeUndefined();
    });

    test('M41 #1931.5 & #1931.7: prepareCompileFilters uses toCompileJSON for overlay updates and caches via fingerprintFontJson', async () => {
        const runHostPythonAsync = jest.fn(async (code) => {
            if (code.includes('_cp_compile_filters_discover')) {
                return JSON.stringify([
                    {
                        id: 'de.yanone.harakat',
                        name: 'Harakat',
                        description: '',
                        hasDrawing: false,
                        hasPropagated: false,
                        hasFont: true,
                        hasSetup: false,
                        hasTakedown: false,
                        hasGuide: false
                    }
                ]);
            }
            return JSON.stringify({
                drawings: {},
                features: 'pos a b -20;',
                anchorShifts: [{ glyph: 'Aacute', drawingId: 'm1', dx: 15 }]
            });
        });

        jest.resetModules();
        jest.doMock('../js/skills/host-python', () => ({
            runHostPythonAsync
        }));

        const compileFilterHost = require('../js/compile-filter-host');
        compileFilterHost.invalidateCompileFilterCache();

        const logicalToJson = jest.fn(() => ({
            id: 'm1',
            anchors: [{ name: 'top', x: 100, y: 500 }],
            shapes: [{ reference: 'A', transform: { translation: [0, 0] } }]
        }));
        const physicalToCompileJson = jest.fn(() => ({
            id: 'm1',
            anchors: [{ name: 'top', x: 120, y: 500 }],
            shapes: [{ reference: 'A', transform: { translation: [20, 0] } }]
        }));

        window.pyodide = {
            runPythonAsync: jest.fn(),
            globals: {
                has: (name) =>
                    name === '_cp_compile_filters_run' ||
                    name === '_cp_compile_filters_discover'
            }
        };
        window.currentFontModel = {
            upm: 1000,
            axes: [],
            stations: [{ id: 'm1', name: 'Regular' }],
            features: { features: [] },
            format_specific: {
                'com.counterpunch.compile-filters': [
                    { id: 'de.yanone.harakat', active: true }
                ]
            },
            glyphs: [
                {
                    name: 'Aacute',
                    exported: true,
                    codepoints: [],
                    drawings: [
                        {
                            id: 'm1',
                            is_background: false,
                            anchors: [{ name: 'top', x: 120, y: 500 }],
                            toJSON: logicalToJson,
                            toCompileJSON: physicalToCompileJson
                        }
                    ]
                }
            ]
        };

        try {
            const first = await compileFilterHost.prepareCompileFilters([
                'Aacute'
            ]);
            expect(physicalToCompileJson).toHaveBeenCalledTimes(1);
            expect(logicalToJson).not.toHaveBeenCalled();
            expect(first.drawingUpdates).toHaveLength(1);
            // Physical anchor x (120) + shift dx (15) = 135 (not logical 100 + 15 = 115).
            expect(first.drawingUpdates[0].layerData.anchors[0].x).toBe(135);
            expect(first.features).toBe('pos a b -20;');

            // Second call with identical font state hits fingerprintFontJson cache (no extra Python run).
            const runsBefore = runHostPythonAsync.mock.calls.filter(([code]) =>
                code.includes('_cp_compile_filters_run')
            ).length;
            const second = await compileFilterHost.prepareCompileFilters([
                'Aacute'
            ]);
            const runsAfter = runHostPythonAsync.mock.calls.filter(([code]) =>
                code.includes('_cp_compile_filters_run')
            ).length;
            expect(runsAfter).toBe(runsBefore);
            expect(second.features).toBe('pos a b -20;');
            expect(second.drawingUpdates[0].layerData.anchors[0].x).toBe(135);
        } finally {
            delete window.pyodide;
            delete window.currentFontModel;
            jest.dontMock('../js/skills/host-python');
        }
    });

    test('M41 #1931.6: clearPreviewDrawingOverlay on a cold fontc-worker does not boot WASM', async () => {
        const initMock = jest.fn(async () => undefined);
        const clearOverlayMock = jest.fn();
        const postedMessages = [];
        const originalPostMessage = self.postMessage;
        const originalOnMessage = self.onmessage;

        jest.resetModules();
        jest.doMock('../wasm-dist/babelfont_fontc_web.js', () => ({
            __esModule: true,
            default: initMock,
            clear_preview_layer_overlay: clearOverlayMock,
            version: jest.fn(() => '0.0.0-test')
        }));

        self.postMessage = jest.fn((msg) => {
            postedMessages.push(msg);
        });

        try {
            require('../js/fontc-worker');
            await self.onmessage({
                data: {
                    type: 'clearPreviewDrawingOverlay',
                    id: 41
                }
            });

            expect(initMock).not.toHaveBeenCalled();
            expect(clearOverlayMock).not.toHaveBeenCalled();
            expect(postedMessages).toEqual([
                {
                    id: 41,
                    type: 'clearPreviewDrawingOverlay',
                    success: true
                }
            ]);
        } finally {
            self.postMessage = originalPostMessage;
            self.onmessage = originalOnMessage;
            jest.dontMock('../wasm-dist/babelfont_fontc_web.js');
        }
    });
});
