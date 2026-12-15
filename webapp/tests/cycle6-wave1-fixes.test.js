const {
    fontCompilation,
    fullFontCompilation
} = require('../js/font-compilation.ts');
const fontManagerModule = require('../js/font-manager.ts');
const changeBridgeInit = require('../js/change-bridge-init.ts');
const { GlyphCanvas } = require('../js/glyph-canvas.ts');

describe('Cycle 6 Wave 1 fixes (PM-52, PM-53, PM-54)', () => {
    test('PM-54: fullFontCompilation stays isolated from shared memory and releaseIsolatedWorker terminates only non-interpolation workers', () => {
        const fakeWorker = { terminate: jest.fn() };
        const prevFullState = fullFontCompilation._workerRuntimeState;
        const prevMainState = fontCompilation._workerRuntimeState;
        try {
            fullFontCompilation._workerRuntimeState = {
                kind: 'ready',
                worker: fakeWorker
            };
            expect(fullFontCompilation.isSharedMemoryUnifiedMode()).toBe(false);

            fullFontCompilation.releaseIsolatedWorker();
            expect(fakeWorker.terminate).toHaveBeenCalledTimes(1);
            expect(fullFontCompilation._workerRuntimeState.kind).toBe(
                'uninitialized'
            );

            // Main editing worker (connectInterpolation: true) must NOT be terminated by releaseIsolatedWorker.
            const fakeMainWorker = { terminate: jest.fn() };
            fontCompilation._workerRuntimeState = {
                kind: 'ready',
                worker: fakeMainWorker
            };
            fontCompilation.releaseIsolatedWorker();
            expect(fakeMainWorker.terminate).not.toHaveBeenCalled();
            expect(fontCompilation._workerRuntimeState.kind).toBe('ready');
        } finally {
            fullFontCompilation._workerRuntimeState = prevFullState;
            fontCompilation._workerRuntimeState = prevMainState;
        }
    });

    test('PM-52: GlyphCanvas.onMouseDown returns early if _pointerReleaseGeneration advances during onSingleClick', async () => {
        const startTextSelectionDrag = jest.fn();
        const gc = Object.create(GlyphCanvas.prototype);
        gc.canvas = {
            focus: jest.fn(),
            style: { cursor: '' },
            getBoundingClientRect: () => ({
                left: 0,
                top: 0,
                width: 800,
                height: 600
            })
        };
        gc.focusEditorViewFromCanvasPointer = jest.fn();
        gc.noteModifierPointerOrKeyEvent = jest.fn();
        gc.shouldIgnoreCommandKeyActivation = () => false;
        gc.updateMouseCanvasPositionAndHitTest = () => ({
            rect: { left: 0, top: 0, width: 800, height: 600 },
            hitTested: true
        });
        gc.measurementTool = { handleMouseDown: () => false };
        gc.beginTextModeKerningHandleDrag = () => false;
        gc.getClickedCursorPosition = () => 2;
        gc.startTextSelectionDrag = startTextSelectionDrag;
        gc.render = jest.fn();
        gc.textRunEditor = { hasSelection: () => false };
        gc.outlineEditor = {
            active: false,
            spaceKeyPressed: false,
            draggingSomething: false,
            _pointerReleaseGeneration: 5,
            setCommandKeyPressed: jest.fn(),
            onSingleClick: jest.fn(async () => {
                // Simulate mouseup firing while onSingleClick awaited
                gc.outlineEditor._pointerReleaseGeneration = 6;
            })
        };

        await gc.onMouseDown({
            button: 0,
            detail: 1,
            clientX: 100,
            clientY: 100,
            ctrlKey: false,
            metaKey: false,
            altKey: false,
            shiftKey: false
        });

        expect(gc.outlineEditor.onSingleClick).toHaveBeenCalledTimes(1);
        expect(startTextSelectionDrag).not.toHaveBeenCalled();
        expect(gc.isDraggingCanvas).toBe(false);
    });

    test('PM-53: canPipelineBehindSyncSharedFont distinguishes posted syncSharedFont from non-pipelineable cache updates', async () => {
        const fm = fontManagerModule.default || window.fontManager;
        const syncSpy = jest
            .spyOn(fontCompilation, 'canPipelineBehindPostedSyncSharedFont')
            .mockReturnValue(true);
        const readySpy = jest
            .spyOn(fontCompilation, 'isWorkerDocReadySynchronously')
            .mockReturnValue(false);
        const prevNonPipe = fm._nonPipelineableWorkerCacheUpdates;
        const prevPreview = fm._workerPreviewSendInFlight;
        try {
            fm._nonPipelineableWorkerCacheUpdates = 0;
            fm._workerPreviewSendInFlight = 0;
            expect(fm.canPipelineBehindSyncSharedFont()).toBe(true);

            // Non-pipelineable update blocks pipelining until settled.
            let resolveWork;
            const work = new Promise((r) => {
                resolveWork = r;
            });
            const tracked = fm.trackWorkerCacheUpdate(work, {
                isPostedSyncSharedFont: false
            });
            expect(fm.canPipelineBehindSyncSharedFont()).toBe(false);
            resolveWork();
            await tracked;
            await new Promise((r) => setTimeout(r, 0));
            expect(fm.canPipelineBehindSyncSharedFont()).toBe(true);
        } finally {
            fm._nonPipelineableWorkerCacheUpdates = prevNonPipe;
            fm._workerPreviewSendInFlight = prevPreview;
            syncSpy.mockRestore();
            readySpy.mockRestore();
        }
    });

    test('PM-53: handleCommittedChangeRefresh pipelines compile when workerCacheUpdatePromise is active but canPipelineBehindSyncSharedFont is true', async () => {
        const prevFc = window.fontCompilation;
        const prevFm = window.fontManager;
        const prevGc = window.glyphCanvas;
        const prevOverview = window.glyphOverview;
        const prevFilter = window.glyphOverviewFilterManager;

        let resolveWorkerReady;
        const workerReadyPromise = new Promise((r) => {
            resolveWorkerReady = r;
        });
        const awaitWorkerSpy = jest
            .spyOn(fontCompilation, 'awaitWorkerDocumentReadyForCompile')
            .mockImplementation(() => workerReadyPromise);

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
            window.fontCompilation = {
                isSharedMemoryUnifiedMode: () => true,
                hasWorkerCacheDocument: () => true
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
                workerCacheUpdatePromise: workerReadyPromise,
                canPipelineBehindSyncSharedFont: () => true
            };
            const requestCompile = jest.fn(async () => {});
            const p = changeBridgeInit.handleCommittedChangeRefresh(
                [
                    {
                        path: 'glyphs.A.layers.M1.shapes.0.nodes',
                        glyphName: 'A',
                        layerId: 'M1',
                        type: 'modify',
                        compileChangeSource: 'outline-edit',
                        compileEditType: 'outline',
                        glyphRenames: []
                    }
                ],
                'local',
                { requestCompile }
            );
            await new Promise((r) => setTimeout(r, 0));
            expect(requestCompile).toHaveBeenCalledTimes(1);
            resolveWorkerReady();
            await p;
        } finally {
            awaitWorkerSpy.mockRestore();
            window.fontCompilation = prevFc;
            window.fontManager = prevFm;
            window.glyphCanvas = prevGc;
            window.glyphOverview = prevOverview;
            window.glyphOverviewFilterManager = prevFilter;
        }
    });

    test('PM-54b: isolated fullFontCompilation resets tracking instead of mirroring collapsed shared-memory Yjs updates', async () => {
        const prevFm = window.fontManager;
        const prevBridge = window.patchSyncEngine;
        const mainSharedSpy = jest
            .spyOn(fontCompilation, 'isSharedMemoryUnifiedMode')
            .mockReturnValue(true);
        const fullSharedSpy = jest
            .spyOn(fullFontCompilation, 'isSharedMemoryUnifiedMode')
            .mockReturnValue(false);
        const fullSeededSpy = jest
            .spyOn(fullFontCompilation, 'hasSeededWorkerDocuments')
            .mockReturnValue(true);
        const fullMirrorSpy = jest
            .spyOn(fullFontCompilation, 'mirrorYjsUpdate')
            .mockResolvedValue(undefined);
        const fullResetSpy = jest
            .spyOn(fullFontCompilation, 'resetWorkerDocumentTracking')
            .mockImplementation(() => {});

        try {
            window.fontManager = {
                forwardWorkerYjsUpdate: jest.fn().mockResolvedValue(true),
                bumpSparseTopologyVersion: jest.fn()
            };
            window.dispatchEvent(
                new CustomEvent('fontModelReady', {
                    detail: {
                        babelfontData: {
                            upm: 1000,
                            axes: [],
                            masters: [{ id: 'M1', name: 'Regular' }],
                            glyphs: [
                                {
                                    name: 'A',
                                    layers: [
                                        {
                                            id: 'M1',
                                            master: {
                                                type: 'DefaultForMaster',
                                                master: 'M1'
                                            },
                                            width: 500
                                        }
                                    ]
                                }
                            ]
                        }
                    }
                })
            );
            const bridge = window.patchSyncEngine;
            expect(bridge).toBeTruthy();

            bridge.beginTransaction('Test PM-54b', null, {
                compileChangeSource: 'outline-edit',
                compileEditType: 'outline'
            });
            bridge.recordChange(
                'glyphs.A.layers.M1.width',
                'modify',
                500,
                520
            );
            bridge.endTransaction();
            await new Promise((r) => setTimeout(r, 0));

            expect(
                window.fontManager.forwardWorkerYjsUpdate
            ).toHaveBeenCalled();
            expect(fullMirrorSpy).not.toHaveBeenCalled();
            expect(fullResetSpy).toHaveBeenCalled();
        } finally {
            window.patchSyncEngine?.destroy?.();
            window.patchSyncEngine = prevBridge;
            window.fontManager = prevFm;
            mainSharedSpy.mockRestore();
            fullSharedSpy.mockRestore();
            fullSeededSpy.mockRestore();
            fullMirrorSpy.mockRestore();
            fullResetSpy.mockRestore();
        }
    });
});
