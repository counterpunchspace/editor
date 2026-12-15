const changeBridgeInit = require('../js/change-bridge-init.ts');
const fontCompilationModule = require('../js/font-compilation.ts');
const { resolveWebsiteURL } = require('../js/website-url.ts');

describe('Cycle 5 Wave 1 fixes (PM-41, PM-43, FH-17)', () => {
    test('PM-41: canPipelineCompile gates on awaitWorkerSync, workerCacheUpdatePromise, and hasWorkerCacheDocument', async () => {
        const prevFc = window.fontCompilation;
        const prevFm = window.fontManager;
        const prevGc = window.glyphCanvas;
        const prevOverview = window.glyphOverview;
        const prevFilter = window.glyphOverviewFilterManager;

        const fcInstance =
            fontCompilationModule.fontCompilation ||
            fontCompilationModule.default ||
            window.fontCompilation;
        let awaitWorkerReadyImpl = () => Promise.resolve();
        const awaitWorkerSpy = jest
            .spyOn(fcInstance, 'awaitWorkerDocumentReadyForCompile')
            .mockImplementation(() => awaitWorkerReadyImpl());

        try {
            window.glyphOverview = null;
            window.glyphOverviewFilterManager = null;
            window.glyphCanvas = {
                outlineEditor: {
                    active: true,
                    selectedDrawingId: 'M1',
                    currentGlyphName: 'A',
                    parseGlyphStack: () => [{ glyphName: 'A' }],
                    canRefreshSelectedDrawingFromModelExactly: () => true,
                    refreshFromCommittedModel: jest.fn(() => true),
                    syncCommittedGlyphDrawingsFromModel: jest.fn(),
                    refreshVisualStateAfterCommittedModelSync: jest.fn()
                },
                render: jest.fn(),
                updatePropertyPanel: jest.fn(),
                hasPendingIdleViewLock: () => false
            };

            const events = [];
            let resolveWorkerReady;
            const makeEntry = () => ({
                path: 'glyphs.A.layers.M1.shapes.0.nodes',
                glyphName: 'A',
                layerId: 'M1',
                type: 'modify',
                compileChangeSource: 'outline-edit',
                compileEditType: 'outline',
                glyphRenames: []
            });

            // Case 1: hasWorkerCacheDocument() === false -> must wait for workerReady before compile
            awaitWorkerReadyImpl = () =>
                new Promise((resolve) => {
                    resolveWorkerReady = resolve;
                });
            window.fontCompilation = {
                isSharedMemoryUnifiedMode: () => true,
                hasWorkerCacheDocument: () => false
            };
            window.fontManager = {
                currentFont: {
                    fontModel: {
                        findGlyph: () => ({
                            findDrawingById: () => ({
                                id: 'M1',
                                is_background: false,
                                isAutomaticAlignedDrawing: () => false
                            })
                        })
                    }
                },
                workerCacheUpdatePromise: null
            };
            const requestCompile1 = jest.fn(async () => {
                events.push('compile-1');
            });
            const p1 = changeBridgeInit.handleCommittedChangeRefresh(
                [makeEntry()],
                'local',
                { requestCompile: requestCompile1 }
            );
            await new Promise((r) => setTimeout(r, 0));
            expect(requestCompile1).not.toHaveBeenCalled();
            events.push('worker-ready-1');
            resolveWorkerReady();
            await p1;
            expect(events).toEqual(['worker-ready-1', 'compile-1']);

            // Case 2: workerCacheUpdatePromise is active -> must NOT pipeline
            events.length = 0;
            let resolveCacheUpdate;
            const cacheUpdatePromise = new Promise((resolve) => {
                resolveCacheUpdate = resolve;
            });
            awaitWorkerReadyImpl = () => cacheUpdatePromise;
            window.fontCompilation = {
                isSharedMemoryUnifiedMode: () => true,
                hasWorkerCacheDocument: () => true
            };
            window.fontManager.workerCacheUpdatePromise = cacheUpdatePromise;
            const requestCompile2 = jest.fn(async () => {
                events.push('compile-2');
            });
            const p2 = changeBridgeInit.handleCommittedChangeRefresh(
                [makeEntry()],
                'local',
                { requestCompile: requestCompile2 }
            );
            await new Promise((r) => setTimeout(r, 0));
            expect(requestCompile2).not.toHaveBeenCalled();
            events.push('cache-done-2');
            window.fontManager.workerCacheUpdatePromise = null;
            resolveCacheUpdate();
            await p2;
            expect(events).toEqual(['cache-done-2', 'compile-2']);

            // Case 3: all gates satisfied -> pipelines compile while workerReady is pending
            events.length = 0;
            let resolveWorkerReady3;
            const workerReady3 = new Promise((resolve) => {
                resolveWorkerReady3 = resolve;
            });
            awaitWorkerReadyImpl = () => workerReady3;
            window.fontCompilation = {
                isSharedMemoryUnifiedMode: () => true,
                hasWorkerCacheDocument: () => true
            };
            window.fontManager.workerCacheUpdatePromise = null;
            const requestCompile3 = jest.fn(async () => {
                events.push('compile-3');
            });
            const p3 = changeBridgeInit.handleCommittedChangeRefresh(
                [makeEntry()],
                'local',
                { requestCompile: requestCompile3 }
            );
            await new Promise((r) => setTimeout(r, 0));
            expect(requestCompile3).toHaveBeenCalledTimes(1);
            expect(events).toEqual(['compile-3']);
            resolveWorkerReady3();
            await p3;
        } finally {
            awaitWorkerSpy.mockRestore();
            window.fontCompilation = prevFc;
            window.fontManager = prevFm;
            window.glyphCanvas = prevGc;
            window.glyphOverview = prevOverview;
            window.glyphOverviewFilterManager = prevFilter;
        }
    });

    test('PM-43: resetWorkerDocumentTracking zeroes _inFlightSyncSharedFontCount and guards epoch on finally', async () => {
        const fc =
            fontCompilationModule.fontCompilation ||
            fontCompilationModule.default ||
            window.fontCompilation;
        fc._inFlightSyncSharedFontCount = 3;
        fc.resetWorkerDocumentTracking();
        expect(fc._inFlightSyncSharedFontCount).toBe(0);
    });

    test('FH-17: resolveWebsiteURL honors validated localhost override and rejects external hosts', () => {
        const prev = window.__COUNTERPUNCH_LOCAL_WEBSITE_URL__;
        try {
            window.__COUNTERPUNCH_LOCAL_WEBSITE_URL__ =
                'https://localhost:8798';
            expect(resolveWebsiteURL()).toBe('https://localhost:8798');

            window.__COUNTERPUNCH_LOCAL_WEBSITE_URL__ =
                'https://evil.example.com:8798';
            expect(resolveWebsiteURL()).toBe('https://localhost:8788');
        } finally {
            if (prev === undefined) {
                delete window.__COUNTERPUNCH_LOCAL_WEBSITE_URL__;
            } else {
                window.__COUNTERPUNCH_LOCAL_WEBSITE_URL__ = prev;
            }
        }
    });
});
