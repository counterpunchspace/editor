const { createButton, createEl } = require('../js/ui/dom');
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');
const { fontInfoManager } = require('../js/font-info');
const {
    handleCommittedChangeRefresh,
    refreshGlyphOverviewFromGlyphNames
} = require('../js/change-bridge-init');
require('../js/glyph-overview');
const { GlyphCanvas } = require('../js/glyph-canvas');
const fontManager = require('../js/font-manager').default;

describe('Cycle 27 Wave 1 App Fixes & Speedups', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.patchSyncEngine;
        delete window.glyphCanvas;
        delete window.glyphOverviewInstance;
        delete window.currentFontModel;
        delete window.autoCompileManager;
        delete window.fontCompilation;
        delete window.fontManager;
    });

    test('PM-213: shared createEl and createButton from ui/dom construct expected DOM nodes', () => {
        const onClick = jest.fn();
        const child = createEl('span', 'child-cls', 'hello');
        const box = createEl('div', 'box-cls', child, { 'data-x': '1' });
        expect(box.tagName).toBe('DIV');
        expect(box.className).toBe('box-cls');
        expect(box.getAttribute('data-x')).toBe('1');
        expect(box.firstChild).toBe(child);
        expect(child.textContent).toBe('hello');

        const btn = createButton('btn-cls', 'Run', onClick, 'Run action');
        expect(btn.tagName).toBe('BUTTON');
        expect(btn.type).toBe('button');
        expect(btn.className).toBe('btn-cls');
        expect(btn.textContent).toBe('Run');
        expect(btn.getAttribute('aria-label')).toBe('Run action');
        btn.click();
        expect(onClick).toHaveBeenCalledTimes(1);
    });

    test('PM-204: OutlineEditor flushes pending transient anchor keyboard commit and aborts when font/bridge changes', async () => {
        const oe = Object.create(OutlineEditor.prototype);
        const origFont = { id: 'font-1' };
        const origBridge = { id: 'bridge-1' };
        let activeFont = origFont;
        jest.spyOn(fontManager, 'currentFont', 'get').mockImplementation(
            () => activeFont
        );
        window.patchSyncEngine = origBridge;

        {
            oe._transientKeyboardCommitState = {
                kind: 'scheduled',
                generation: 1,
                timer: setTimeout(() => {}, 10000),
                pending: {
                    glyphName: 'a',
                    drawingId: 'M1',
                    anchorName: 'top',
                    x: 100,
                    y: 200,
                    expectedFont: origFont,
                    expectedBridge: origBridge
                }
            };
            oe._transientKeyboardCommitPromise = null;
            expect(oe.hasPendingTransientAnchorKeyboardCommit()).toBe(true);

            // Switch font before flushing — commitPendingTransientAnchor must abort cleanly without mutating.
            const otherFont = { id: 'font-2' };
            activeFont = otherFont;
            const saveSpy = jest.fn();
            oe.saveDrawingData = saveSpy;

            await oe.flushTransientAnchorKeyboardCommitAsync();
            expect(oe.hasPendingTransientAnchorKeyboardCommit()).toBe(false);
            expect(saveSpy).not.toHaveBeenCalled();

            // Verify cancelTransientAnchorKeyboardCommit clears scheduled timer/state.
            oe._transientKeyboardCommitState = {
                kind: 'scheduled',
                generation: 1,
                timer: setTimeout(() => {}, 10000),
                pending: {
                    glyphName: 'a',
                    drawingId: 'M1',
                    anchorName: 'top',
                    x: 100,
                    y: 200,
                    expectedFont: otherFont,
                    expectedBridge: origBridge
                }
            };
            oe.cancelTransientAnchorKeyboardCommit();
            expect(oe.hasPendingTransientAnchorKeyboardCommit()).toBe(false);
        }
    });

    test('PM-205: commitPenMutation restores authoring glyph from Y.Doc when context goes stale after saveDrawingData', async () => {
        const oe = Object.create(OutlineEditor.prototype);
        const fontA = { id: 'font-a' };
        const restoreGlyphsFromYDoc = jest.fn();
        const bridge = {
            assertLocalWriteAllowed: jest.fn(),
            restoreGlyphsFromYDoc,
            beginTransaction: jest.fn(),
            endTransaction: jest.fn()
        };
        jest.spyOn(fontManager, 'currentFont', 'get').mockReturnValue(fontA);
        window.patchSyncEngine = bridge;

        {
            oe.active = true;
            oe.currentGlyphName = 'a.feaVar.0';
            oe.selectedDrawingId = 'M1';
            oe._penDragCancelGeneration = 1;
            oe._activeDragCommitPromise = null;
            oe.getCurrentDrawingId = () => 'M1';
            oe.getAuthoringGlyphName = (name) =>
                name === 'a.feaVar.0' ? 'a' : name;
            oe.glyphCanvas = {
                render: jest.fn(),
                updatePropertyPanel: jest.fn()
            };
            oe.saveDrawingData = jest.fn(async () => {
                // Simulate user switching glyph while saveDrawingData was in flight.
                oe.currentGlyphName = 'b';
                return { id: 'M1', width: 500, shapes: [] };
            });
            oe._syncCurrentGlyphToYDoc = jest.fn();

            await oe.commitPenMutation('Edit pen', 'edit-pen');
            expect(restoreGlyphsFromYDoc).toHaveBeenCalledWith(['a']);
            expect(oe._syncCurrentGlyphToYDoc).not.toHaveBeenCalled();
        }
    });

    test('PM-206: FontInfoManager.onFontLoaded resets selection indices and refreshes skills tab', () => {
        const mgr = Object.create(Object.getPrototypeOf(fontInfoManager));
        mgr.currentTab = 'skills';
        mgr.selectedStationIndex = 3;
        mgr.selectedInstanceIndex = 2;
        mgr.selectedAxisIndex = 1;
        mgr.selectedStationIndices = new Set([2, 3]);
        mgr.selectedInstanceIndices = new Set([1, 2]);
        mgr.selectedAxisIndices = new Set([1]);
        mgr.pluginSettingsOpenId = 'my.skill';
        mgr.namesFieldEditors = new Map([['a', {}]]);
        mgr.prefixListItems = new Map([['p', {}]]);
        mgr.classListItems = new Map([['c', {}]]);
        mgr.featureListItems = new Map([['f', {}]]);
        mgr.setAllTabsSyncState = jest.fn();
        mgr.markFeatureCodeClean = jest.fn();
        mgr.cancelPendingModelSyncRefresh = jest.fn();
        mgr.clearFeatureCodeCommitDebounce = jest.fn();
        mgr.clearEditor = jest.fn();
        mgr.scheduleVisibleTabRefresh = jest.fn();
        mgr.loadPluginSettingsList = jest.fn();
        mgr.showPluginSettings = jest.fn();

        mgr.onFontLoaded();

        expect(mgr.selectedStationIndex).toBe(0);
        expect(mgr.selectedInstanceIndex).toBe(0);
        expect(mgr.selectedAxisIndex).toBe(0);
        expect([...mgr.selectedStationIndices]).toEqual([0]);
        expect([...mgr.selectedInstanceIndices]).toEqual([0]);
        expect([...mgr.selectedAxisIndices]).toEqual([0]);
        expect(mgr.loadPluginSettingsList).toHaveBeenCalledTimes(1);
        expect(mgr.showPluginSettings).toHaveBeenCalledWith('my.skill');
    });

    test('PM-207: GlyphCanvas.destroy aborts listenerAbortController, cancels _fontModelSyncRafId, and removes text-selection listeners', () => {
        const gc = Object.create(GlyphCanvas.prototype);
        const controller = new AbortController();
        const abortSpy = jest.spyOn(controller, 'abort');
        gc.listenerAbortController = controller;
        gc._fontModelSyncRafId = 42;
        gc.boundTextSelectionMouseMove = jest.fn();
        gc.boundTextSelectionMouseUp = jest.fn();
        gc.handleDrawingFingerprintChanged = jest.fn();
        gc.handleFontModelSync = jest.fn();
        gc.handlePreviewAreaChanged = jest.fn();
        gc.handleQaCorpusReady = jest.fn();
        gc.handlePathFillOpacityChanged = jest.fn();
        gc.handlePreviewSplitChanged = jest.fn();
        gc.handleGlyphCanvasViewportChanged = jest.fn();
        gc.endTextModeKerningHandleDrag = jest.fn();
        gc.endParagraphWidthHandleDrag = jest.fn();
        gc.pointerMoves = { cancel: jest.fn() };
        gc.textModeKerningWrites = { cancel: jest.fn() };
        gc.cancelLiveKerningPreview = jest.fn();
        gc.textRunEditor = { destroyHarfbuzz: jest.fn() };

        const origCancelRaf = global.cancelAnimationFrame;
        const cancelRafSpy = jest.fn();
        global.cancelAnimationFrame = cancelRafSpy;
        const removeDocSpy = jest.spyOn(document, 'removeEventListener');

        try {
            gc.destroy();
            expect(abortSpy).toHaveBeenCalledTimes(1);
            expect(controller.signal.aborted).toBe(true);
            expect(cancelRafSpy).toHaveBeenCalledWith(42);
            expect(gc._fontModelSyncRafId).toBeNull();
            expect(removeDocSpy).toHaveBeenCalledWith(
                'mousemove',
                gc.boundTextSelectionMouseMove
            );
            expect(removeDocSpy).toHaveBeenCalledWith(
                'mouseup',
                gc.boundTextSelectionMouseUp
            );
        } finally {
            global.cancelAnimationFrame = origCancelRaf;
        }
    });

    test('PM-209: hidden overview defers component-dependent expansion until flushPendingChangedGlyphRefreshes', async () => {
        const collectDeps = jest.fn(() => ['adieresis']);
        window.currentFontModel = {
            collectComponentDependentGlyphs: collectDeps
        };
        const dispatchedEvents = [];
        const onEvent = (ev) => dispatchedEvents.push(ev.detail);
        window.addEventListener('glyphChanged', onEvent);

        try {
            await refreshGlyphOverviewFromGlyphNames(['a'], {
                skipComponentDependentExpansion: true
            });
            expect(collectDeps).not.toHaveBeenCalled();
            expect(dispatchedEvents).toHaveLength(1);
            expect(dispatchedEvents[0].glyphNames).toEqual(['a']);
            expect(dispatchedEvents[0].expandComponentDependentsOnFlush).toBe(
                true
            );

            // Simulate GlyphOverview receiving the deferred event while hidden,
            // then flushing when becoming visible.
            const ov = Object.create(window.GlyphOverview.prototype);
            ov.pendingChangedGlyphs = new Set();
            ov.pendingComponentDependentExpansionGlyphs = new Set();
            ov.changedGlyphRefreshTimer = null;
            ov.isOverviewHidden = () => true;
            ov.bumpGlyphRefreshGeneration = jest.fn();
            ov.getTileByGlyphName = (name) =>
                name === 'a' || name === 'adieresis'
                    ? { glyphName: name }
                    : null;
            ov.isGlyphHydrated = () => false;
            ov.getSelectedGlyphNames = () => [];
            ov.updatePropertyPanel = jest.fn();
            ov.schedulePendingChangedGlyphRefresh = jest.fn();
            ov.cancelChangedGlyphRefresh = () => {
                ov.pendingChangedGlyphs.clear();
                ov.pendingComponentDependentExpansionGlyphs.clear();
            };
            ov.refreshChangedGlyphTiles = jest.fn(async () => {});

            await ov.onGlyphChanged(
                new CustomEvent('glyphChanged', {
                    detail: dispatchedEvents[0]
                })
            );
            expect(collectDeps).not.toHaveBeenCalled();
            expect([...ov.pendingChangedGlyphs]).toEqual(['a']);
            expect([...ov.pendingComponentDependentExpansionGlyphs]).toEqual([
                'a'
            ]);

            await ov.flushPendingChangedGlyphRefreshes();
            expect(collectDeps).toHaveBeenCalledTimes(1);
            expect(ov.refreshChangedGlyphTiles).toHaveBeenCalledWith([
                'a',
                'adieresis'
            ]);
        } finally {
            window.removeEventListener('glyphChanged', onEvent);
        }
    });

    test('PM-209: handleCommittedChangeRefresh short-circuits component-dependent walk when edited glyph is directly changed', async () => {
        const collectDeps = jest.fn(() => ['adieresis']);
        window.currentFontModel = {
            collectComponentDependentGlyphs: collectDeps,
            findGlyph: () => ({
                findDrawingById: () => ({
                    is_background: false,
                    isAutomaticAlignedDrawing: () => false
                })
            })
        };
        window.glyphOverviewInstance = {
            isOverviewHidden: () => true
        };
        window.glyphCanvas = {
            captureIdleViewLock: () => false,
            outlineEditor: {
                active: true,
                currentGlyphName: 'a',
                selectedDrawingId: 'M1',
                parseGlyphStack: () => [{ glyphName: 'a' }],
                canRefreshSelectedDrawingFromModelExactly: () => true,
                refreshSelectedDrawingFromModel: () => true
            },
            render: jest.fn()
        };
        window.fontManager = {
            currentFont: {
                fontModel: window.currentFontModel,
                markDirty: jest.fn(),
                requestRecompileWithoutDataChange: jest.fn()
            }
        };
        window.fontCompilation = {
            isSharedMemoryUnifiedMode: () => false,
            awaitWorkerDocumentReadyForCompile: async () => {}
        };
        window.autoCompileManager = {
            getStatus: () => ({ isEnabled: true, isStartupBlocked: false }),
            forceTrigger: async () => {}
        };

        await handleCommittedChangeRefresh(
            [
                {
                    op: 'replace',
                    path: 'glyphs.a.layers.M1.shapes',
                    compileChangeSource: 'outline',
                    compileEditType: null
                }
            ],
            'local',
            {
                awaitWorkerSync: async () => {}
            }
        );

        // Neither isUnrelatedGlyphOnlyCommit nor hidden-overview refresh walked component dependents!
        expect(collectDeps).not.toHaveBeenCalled();
    });
});
