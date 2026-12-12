/**
 * Cycle 53 Sync, Model & UI audit tests (`SY-1`..`SY-5` + `FG-1`):
 * - SY-1: shape-index vs path-index resolution in `closeOpenPathByMerge` and
 *   `slideSmoothPointAlongCurve`; loud missing-shard error in `syncDrawingsFromJson`.
 * - SY-2: `InterpolationRequestState` discriminated union & `runDeterministicRefresh`
 *   clearing queued follow-up requests.
 * - SY-3: unified `FontInfoManager` record-tab selection/removal with typographic quotes.
 * - SY-4: unified `PatchSyncEngine` drawing-sync & history-overlap helpers.
 * - SY-5: `GlyphCanvasRenderer` per-theme CSS palette cache & invalidation.
 * - FG-1: `liveKerningPreviewState`, `cancelLiveKerningPreview({ clearOverlay })`,
 *   and `commitLiveKerningPreview()` no-op/error authoritative overlay revert.
 */

const Y = require('yjs');
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');
const { GlyphCanvasRenderer } = require('../js/glyph-canvas/renderer');
const { GlyphCanvas } = require('../js/glyph-canvas');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    GLYPH_SYNC_MAP_KEY,
    GLYPH_SYNC_REVISION_KEY
} = require('../js/filesystem-plugins/cloud-document-set');
const fontManagerModule = require('../js/font-manager');
const fontManager = fontManagerModule.default ?? fontManagerModule.fontManager;
const fontInterpolationModule = require('../js/font-interpolation');
const fontInterpolation =
    fontInterpolationModule.default ??
    fontInterpolationModule.fontInterpolation;

describe('SY-1: OutlineEditor mixed component+path shapeIndex→pathIndex & sharded syncDrawingsFromJson', () => {
    test('closeOpenPathByMerge closes pathIndex 0 (not pathIndex 1) when shapeIndex 0 is a component', () => {
        const editor = Object.create(OutlineEditor.prototype);
        const path0 = {
            closed: false,
            _closeOpenPathByMerge: jest.fn(() => {
                path0.closed = true;
                return true;
            }),
            toJSON: () => ({
                closed: true,
                nodes: [{ x: 0, y: 0, nodetype: 'Line' }]
            })
        };
        const path1 = {
            closed: false,
            _closeOpenPathByMerge: jest.fn(() => true),
            toJSON: () => ({
                closed: false,
                nodes: [{ x: 10, y: 10, nodetype: 'Line' }]
            })
        };
        const linkedPath0 = {
            closed: false,
            _closeOpenPathByMerge: jest.fn(() => {
                linkedPath0.closed = true;
                return true;
            })
        };
        const linkedPath1 = {
            closed: false,
            _closeOpenPathByMerge: jest.fn(() => true)
        };
        const currentDrawingModel = {
            id: 'm1',
            shapes: [
                { isComponent: () => true, isPath: () => false },
                {
                    isComponent: () => false,
                    isPath: () => true,
                    asPath: () => path0
                },
                {
                    isComponent: () => false,
                    isPath: () => true,
                    asPath: () => path1
                }
            ],
            paths: [path0, path1],
            _getLinkedDrawings: () => [
                { id: 'm2', paths: [linkedPath0, linkedPath1] }
            ]
        };
        const syncCalls = [];
        editor.getCurrentDrawingModel = () => currentDrawingModel;
        editor.getCurrentGlyphModel = () => ({ name: 'A' });
        editor.getPathIndexForShapeIndex = (shapeIndex) =>
            shapeIndex === 1 ? 0 : shapeIndex === 2 ? 1 : null;
        editor.syncCurrentContourDataFromModel = jest.fn((pIdx, sIdx) => {
            syncCalls.push([pIdx, sIdx]);
        });
        editor.getBoundingBoxCenterScreenPosition = () => null;
        editor.recomputeMetricsKeysForGlyph = () => new Set();
        editor.commitStructuralOutlineChange = jest.fn();
        editor.refreshKeyedMetricsAfterStructuralEdit = jest.fn();
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.clearNonPointSelection = jest.fn();
        editor.performHitDetection = jest.fn();
        editor.dispatchStandaloneGlyphChanged = jest.fn();
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };

        // shapeIndex 1 corresponds to path0 (because shapeIndex 0 is a component).
        const ok = editor.closeOpenPathByMerge(1, true);
        expect(ok).toBe(true);
        expect(path0._closeOpenPathByMerge).toHaveBeenCalledTimes(1);
        expect(linkedPath0._closeOpenPathByMerge).toHaveBeenCalledTimes(1);
        expect(path1._closeOpenPathByMerge).not.toHaveBeenCalled();
        expect(linkedPath1._closeOpenPathByMerge).not.toHaveBeenCalled();
        expect(syncCalls).toEqual([[0, 1]]);
        expect(editor.selectedPoints).toEqual([
            { contourIndex: 1, nodeIndex: 0 }
        ]);
    });

    test('slideSelectedSmoothPointAlongCurve syncs (pathIndex, shapeIndex) in mixed component+path drawings', () => {
        const editor = Object.create(OutlineEditor.prototype);
        const path0 = {
            _slideSmoothOnCurve: jest.fn(() => ({
                insertedNodeIndex: 2,
                changed: true,
                t: 0.5
            }))
        };
        const currentDrawingModel = {
            id: 'm1',
            shapes: [
                { isComponent: () => true, isPath: () => false },
                {
                    isComponent: () => false,
                    isPath: () => true,
                    asPath: () => path0
                }
            ],
            paths: [path0],
            _getLinkedDrawings: () => []
        };
        editor.selectedPoints = [{ contourIndex: 1, nodeIndex: 1 }];
        editor.getCurrentDrawingModel = () => currentDrawingModel;
        editor.getPathModelForContour = (shapeIndex) =>
            shapeIndex === 1 ? path0 : null;
        editor.getPathIndexForShapeIndex = (shapeIndex) =>
            shapeIndex === 1 ? 0 : null;
        editor.syncCurrentContourDataFromModel = jest.fn();

        const changed = editor.slideSelectedSmoothPointAlongCurve(100, 200);
        expect(changed).toBe(true);
        expect(editor.syncCurrentContourDataFromModel).toHaveBeenCalledWith(
            0,
            1
        );
    });

    test('PatchSyncEngine.syncDrawingsFromJson throws loudly on unloaded shard in sharded font', () => {
        const engine = Object.create(PatchSyncEngine.prototype);
        engine.attachDocView({
            glyphs: [
                { name: 'A', layers: [{ id: 'm1', width: 500, shapes: [] }] }
            ]
        });
        engine._applyKind = 'local';
        engine._isSyncing = false;
        engine._readOnlyReason = null;
        engine._fontHasGlyphDocuments = () => true;
        engine._findFontJsonGlyphByName = (glyphs, name) =>
            glyphs.find((g) => g.name === name);
        engine._glyphMapForName = () => null;

        expect(() =>
            engine.syncDrawingsFromJson(
                [{ glyphName: 'A', layerId: 'm1' }],
                'Edit outline',
                undefined,
                undefined,
                null,
                undefined,
                'keyboard-outline',
                'keyboard-outline',
                null
            )
        ).toThrow(/not loaded in this window/);
    });
});

describe('SY-2: OutlineEditor InterpolationRequestState discriminated union', () => {
    test('runDeterministicRefresh invalidates in-flight request AND clears queued follow-up', async () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor._interpolationRequestState = {
            kind: 'idle',
            generation: 0,
            bboxCenterAnchorScreen: null
        };
        editor.currentGlyphName = 'A';
        editor.isInterpolating = true;
        editor.isDrawingSwitchAnimating = false;
        editor.isDeterministicRefreshActive = false;
        editor.glyphCanvas = {
            axesManager: {
                variationSettings: { wght: 500 },
                isSliderActive: false,
                isAnimating: false,
                isLoopAnimating: false
            },
            textRunEditor: null,
            render: jest.fn()
        };
        editor.findMatchingDrawingForActiveEdit = () => null;
        editor.getAuthoringRootGlyphName = () => 'A';
        editor.getRootFeatureVariationDrawingIds = () => undefined;
        editor.hasPendingKeyboardPreviewCommit = () => false;
        editor.applyRustDrawingData = jest.fn();
        editor.applyBoundingBoxCenterScreenAnchor = jest.fn();

        let resolveFirst;
        const interpSpy = jest
            .spyOn(fontInterpolation, 'interpolateGlyph')
            .mockImplementation(
                () =>
                    new Promise((resolve) => {
                        resolveFirst = resolve;
                    })
            );

        try {
            const firstPromise = editor.interpolateCurrentGlyph(false);
            expect(editor.interpolationRequestState.kind).toBe('in-flight');
            expect(editor.currentInterpolationId).toBe(1);

            // Queue a follow-up while first is in flight.
            await editor.interpolateCurrentGlyph(true);
            expect(editor.interpolationRequestState).toMatchObject({
                kind: 'in-flight',
                generation: 1,
                queued: { force: true }
            });

            // Deterministic refresh bumps generation AND clears the queued follow-up.
            await editor.runDeterministicRefresh(async () => {
                expect(editor.interpolationRequestState).toMatchObject({
                    kind: 'in-flight',
                    generation: 2,
                    queued: null
                });
            });

            // Resolving the stale first request must NOT launch a second interpolateGlyph call.
            resolveFirst({ width: 500, shapes: [] });
            await firstPromise;

            expect(interpSpy).toHaveBeenCalledTimes(1);
            expect(editor.interpolationRequestState.kind).toBe('idle');
            expect(editor.applyRustDrawingData).not.toHaveBeenCalled();
        } finally {
            interpSpy.mockRestore();
        }
    });
});

describe('SY-5: GlyphCanvasRenderer CSS theme palette caching', () => {
    test('caches getComputedStyle across calls and invalidates on data-theme switch', () => {
        const renderer = Object.create(GlyphCanvasRenderer.prototype);
        renderer._themeCacheKey = null;
        renderer._themePalette = null;
        renderer._frameThemePalette = null;

        document.documentElement.setAttribute('data-theme', 'dark');
        const styleSpy = jest
            .spyOn(window, 'getComputedStyle')
            .mockReturnValue({
                getPropertyValue: (prop) =>
                    document.documentElement.getAttribute('data-theme') ===
                    'light'
                        ? `light:${prop}`
                        : `dark:${prop}`
            });

        try {
            const p1 = renderer.getThemePalette();
            const p2 = renderer.getThemePalette();
            expect(p1).toBe(p2);
            expect(p1.isDark).toBe(true);
            expect(p1.backgroundPrimary).toBe('dark:--background-primary');
            expect(styleSpy).toHaveBeenCalledTimes(1);

            document.documentElement.setAttribute('data-theme', 'light');
            const p3 = renderer.getThemePalette();
            expect(p3).not.toBe(p1);
            expect(p3.isDark).toBe(false);
            expect(p3.backgroundPrimary).toBe('light:--background-primary');
            expect(styleSpy).toHaveBeenCalledTimes(2);
        } finally {
            styleSpy.mockRestore();
            document.documentElement.removeAttribute('data-theme');
        }
    });
});

describe('FG-1: GlyphCanvas live kerning preview overlay cleanup & no-op/error revert', () => {
    function createHarness({
        storedKerning = { 'A:V': -20 },
        throwOnWrite = false
    } = {}) {
        const requestRecompile = jest.fn();
        const canvas = Object.create(GlyphCanvas.prototype);
        canvas._liveKerningPreview = { kind: 'idle' };
        canvas.textModeKerningHandleDrag = null;
        canvas.propertyPanel = null;
        canvas.getTextModeKerningDraftScopeKey = () => 'm1:ltr';
        canvas.writeTextModeKerningPairValue = jest.fn(() => {
            if (throwOnWrite) {
                throw new Error('read-only');
            }
        });
        canvas.updatePropertyPanel = jest.fn();
        canvas.focusCanvasForTextModeKerning = jest.fn();
        canvas.render = jest.fn();

        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                requestRecompileWithoutDataChange: requestRecompile
            });
        const stageSpy = jest
            .spyOn(fontManager, 'stageLiveKerningPreview')
            .mockReturnValue(true);
        const clearSpy = jest
            .spyOn(fontManager, 'clearLiveDragPreview')
            .mockImplementation(() => {});
        const setContextSpy = jest
            .spyOn(fontManager, 'setEditingCompileContext')
            .mockImplementation(() => {});

        const context = {
            status: 'ready',
            station: { id: 'm1', kerning: storedKerning },
            selectedFirstKey: 'A',
            selectedSecondKey: 'V',
            selectedValue: -20,
            isRTL: false
        };

        const cleanup = () => {
            canvas.cancelLiveKerningPreview({ clearOverlay: false });
            currentFontSpy.mockRestore();
            stageSpy.mockRestore();
            clearSpy.mockRestore();
            setContextSpy.mockRestore();
        };

        return { canvas, context, clearSpy, requestRecompile, cleanup };
    }

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    test('liveKerningPreviewState exposes current state and cancelLiveKerningPreview clears overlay by default', () => {
        const { canvas, context, clearSpy, cleanup } = createHarness();
        try {
            expect(canvas.liveKerningPreviewState).toEqual({ kind: 'idle' });
            canvas.pushLiveKerningPreview('m1:ltr:A|V', -30, context, {
                isDrag: false,
                focusCanvas: false
            });
            expect(canvas.liveKerningPreviewState.kind).toBe('compiling');

            canvas.cancelLiveKerningPreview();
            expect(canvas.liveKerningPreviewState).toEqual({ kind: 'idle' });
            expect(clearSpy).toHaveBeenCalledWith({ notifyPeers: false });
        } finally {
            cleanup();
        }
    });

    test('commitLiveKerningPreview reverts overlay on no-op commit (finalValue === storedValue)', () => {
        const { canvas, context, clearSpy, requestRecompile, cleanup } =
            createHarness({ storedKerning: { 'A:V': -20 } });
        try {
            canvas.pushLiveKerningPreview('m1:ltr:A|V', -30, context, {
                isDrag: false,
                focusCanvas: false
            });
            // Nudge back to the original stored value (-20).
            canvas.pushLiveKerningPreview('m1:ltr:A|V', -20, context, {
                isDrag: false,
                focusCanvas: false
            });
            requestRecompile.mockClear();

            canvas.flushLiveKerningPreview();

            expect(canvas.writeTextModeKerningPairValue).not.toHaveBeenCalled();
            expect(clearSpy).toHaveBeenCalledWith({ notifyPeers: false });
            expect(requestRecompile).toHaveBeenCalledWith({
                compileContext: {
                    changeSource: 'kerning-preview-revert',
                    editType: null,
                    dataFreshnessMode: 'authoritative-worker-yjs'
                }
            });
        } finally {
            cleanup();
        }
    });

    test('commitLiveKerningPreview reverts overlay when writeTextModeKerningPairValue throws', () => {
        const { canvas, context, clearSpy, requestRecompile, cleanup } =
            createHarness({
                storedKerning: { 'A:V': -20 },
                throwOnWrite: true
            });
        try {
            canvas.pushLiveKerningPreview('m1:ltr:A|V', -35, context, {
                isDrag: false,
                focusCanvas: false
            });
            requestRecompile.mockClear();

            expect(() => canvas.flushLiveKerningPreview()).not.toThrow();
            expect(clearSpy).toHaveBeenCalledWith({ notifyPeers: false });
            expect(requestRecompile).toHaveBeenCalledWith({
                compileContext: {
                    changeSource: 'kerning-preview-revert',
                    editType: null,
                    dataFreshnessMode: 'authoritative-worker-yjs'
                }
            });
        } finally {
            cleanup();
        }
    });
});

describe('PM-236 / PM-240: losing LWW __sync.revision token in incremental Yjs update is recorded', () => {
    test('records losing revision from incremental Yjs overwrite (parentSub === null) before GC so glyphHasCatchUpRevision is true and _applyReadyGlyphRevisions does not pin it', () => {
        const localDoc = new Y.Doc({ gc: true });
        localDoc.clientID = 200;
        const remoteDoc = new Y.Doc({ gc: true });
        remoteDoc.clientID = 100;

        // Both peers first share an initial `sync.revision` ('rev-0').
        localDoc
            .getMap(GLYPH_SYNC_MAP_KEY)
            .set(GLYPH_SYNC_REVISION_KEY, 'rev-0');
        Y.applyUpdate(remoteDoc, Y.encodeStateAsUpdate(localDoc));
        const sharedSv = Y.encodeStateVector(localDoc);

        const engine = Object.create(PatchSyncEngine.prototype);
        engine._encodedDocCache = new WeakMap();
        engine._docUpdateUnsubById = new Map();
        engine._outbox = new Map();
        engine._applyKind = 'local';
        engine._isLocalEditOrigin = () => false;
        engine._appliedGlyphRevisions = new Map();
        engine._glyphRevisionsAwaitingFetch = new Map();
        engine._lateGlyphRevisionsAwaitingFetch = new Map();
        engine._glyphRevisionFeed = new Map();
        engine._glyphRevisionFeedArrival = new Map();
        engine._glyphRevisionFeedListeners = new Set();
        engine._isTombstonedGlyphDocument = () => false;
        engine._hasHeldGlyphDoc = (id) => id === 'id-a';
        engine._readGlyphSyncRevision = (id) =>
            id === 'id-a'
                ? localDoc
                      .getMap(GLYPH_SYNC_MAP_KEY)
                      .get(GLYPH_SYNC_REVISION_KEY)
                : null;

        engine._bindDocUpdates(localDoc, 'glyph:id-a');

        try {
            // Both peers perform concurrent incremental (2nd) overwrites.
            localDoc
                .getMap(GLYPH_SYNC_MAP_KEY)
                .set(GLYPH_SYNC_REVISION_KEY, 'rev-local-win');
            remoteDoc
                .getMap(GLYPH_SYNC_MAP_KEY)
                .set(GLYPH_SYNC_REVISION_KEY, 'rev-remote-lose');
            const remoteUpdate = Y.encodeStateAsUpdate(remoteDoc, sharedSv);

            // Confirm the incremental Yjs delta encodes `parentSub === null`
            // (the exact case that broke PM-236's `Y.decodeUpdate` scan).
            const decoded = Y.decodeUpdate(remoteUpdate);
            const revisionStructs = decoded.structs.filter(
                (s) =>
                    s instanceof Y.Item &&
                    s.content instanceof Y.ContentAny &&
                    s.content.arr.includes('rev-remote-lose')
            );
            expect(revisionStructs).toHaveLength(1);
            expect(revisionStructs[0].parentSub).toBeNull();

            // Merge incremental remote update into localDoc: localDoc's higher clientID wins LWW.
            Y.applyUpdate(localDoc, remoteUpdate, 'remote');
            expect(
                localDoc.getMap(GLYPH_SYNC_MAP_KEY).get(GLYPH_SYNC_REVISION_KEY)
            ).toBe('rev-local-win');

            // Also run fallback with NO collaborationMessages (binary /live update path).
            engine._recordAppliedGlyphRevisionsFromMessages(
                'glyph:id-a',
                undefined,
                localDoc
            );

            expect(
                engine.glyphHasCatchUpRevision('glyph:id-a', 'rev-local-win')
            ).toBe(true);
            expect(
                engine.glyphHasCatchUpRevision('glyph:id-a', 'rev-remote-lose')
            ).toBe(true);

            // When a held revision releases 10s later for that synced live-socket glyph,
            // _applyReadyGlyphRevisions must NOT pin it in _glyphRevisionsAwaitingFetch.
            engine._applyReadyGlyphRevisions(
                [{ glyphId: 'id-a', revision: 'rev-remote-lose', arrival: 1 }],
                false,
                false,
                true
            );
            expect(engine._glyphRevisionsAwaitingFetch.has('id-a')).toBe(false);
        } finally {
            engine._docUpdateUnsubById.get('glyph:id-a')?.();
            localDoc.destroy();
            remoteDoc.destroy();
        }
    });

    test('PM-241: late-released revision already applied via live socket is not pinned in _glyphRevisionsAwaitingFetch', () => {
        const engine = Object.create(PatchSyncEngine.prototype);
        engine._appliedGlyphRevisions = new Map([
            ['id-a', new Set(['rev-late-applied', 'rev-newer'])]
        ]);
        engine._glyphRevisionsAwaitingFetch = new Map();
        engine._glyphRevisionFeed = new Map([['id-a', 'rev-newer']]);
        engine._glyphRevisionFeedArrival = new Map([['id-a', 10]]);
        engine._glyphRevisionFeedListeners = new Set();
        engine._isTombstonedGlyphDocument = () => false;
        engine._hasHeldGlyphDoc = (id) => id === 'id-a';
        engine._readGlyphSyncRevision = () => 'rev-newer';

        // Late arrival (arrival 5 < 10) whose revision is already applied must NOT pin.
        engine._applyReadyGlyphRevisions(
            [{ glyphId: 'id-a', revision: 'rev-late-applied', arrival: 5 }],
            false,
            false,
            true
        );
        expect(engine._glyphRevisionsAwaitingFetch.has('id-a')).toBe(false);
        expect(engine.glyphHasCatchUpRevision('glyph:id-a', 'rev-newer')).toBe(
            true
        );

        // Late arrival whose revision is genuinely missing MUST still pin.
        engine._applyReadyGlyphRevisions(
            [{ glyphId: 'id-a', revision: 'rev-late-missing', arrival: 6 }],
            false,
            false,
            true
        );
        expect(
            engine._glyphRevisionsAwaitingFetch
                .get('id-a')
                ?.has('rev-late-missing')
        ).toBe(true);
    });
});
