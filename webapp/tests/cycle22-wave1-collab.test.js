const Y = require('../js/rust-yrs');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');
const fontManager = require('../js/font-manager').default;
const {
    openRustDoc,
    closeRustDoc,
    createRustDocArrayProxyAtPath
} = require('../js/rust-doc-store');

function makePenContourShape() {
    return {
        Path: {
            closed: false,
            nodes: [
                { x: 0, y: 0, nodetype: 'Move' },
                { x: 200, y: 0, nodetype: 'Line' }
            ],
            format_specific: {
                'com.counterpunch.pen': {
                    version: 1,
                    defaultWidth: 40,
                    segmentCount: 1,
                    penPoints: [
                        {
                            id: 'pp-1',
                            segmentIndex: 0,
                            t: 0.5,
                            leftWidth: 20,
                            rightWidth: 20,
                            angleDeg: 0,
                            lastPos: [100, 0]
                        }
                    ]
                }
            }
        }
    };
}

function makeStubOutlineEditor(overrides = {}) {
    const oe = Object.create(OutlineEditor.prototype);
    Object.assign(oe, {
        active: true,
        _interactionState: { kind: 'idle' },
        _hasOpenDragTransaction: false,
        draggingPenPoint: null,
        activePenDrag: null,
        activePenThicknessDrag: null,
        _penLiveCompileTimer: null,
        _penLiveCompileInFlight: false,
        _penLiveCompileDirty: false,
        _penLiveCompilePromise: null,
        _penLiveCompileDidSave: false,
        _penCommitReconcileActive: false,
        _activeDragCommitPromise: null,
        _dragType: null,
        pendingRemoteRefreshAfterDrag: false,
        selectedPenPointIds: new Set(),
        selectedPoints: [],
        selectedAnchors: [],
        selectedComponents: [],
        hoveredPointIndex: null,
        hoveredGuideHandle: null,
        hoveredSidebearingHandle: null,
        hoveredComponentIndex: null,
        hoveredAnchorIndex: null,
        hoveredPenTarget: null,
        hoveredPenAddPreview: null,
        livePreviewEditFunnel: { clearQueued: jest.fn() },
        canvas: { getBoundingClientRect: () => ({ left: 0, top: 0 }) },
        glyphCanvas: {
            mouseX: 0,
            mouseY: 0,
            updateCursorStyle: jest.fn(),
            updatePropertyPanel: jest.fn(),
            render: jest.fn(),
            getCurrentGlyphName: () => 'A'
        },
        isPenEditModifier: () => true,
        updateHoveredPenEditTarget: jest.fn(),
        resolvePathSegmentClick: () => null,
        transformMouseToComponentSpace: () => ({ glyphX: 50, glyphY: 50 }),
        checkOutlineWriteAllowed: jest.fn(() => true),
        abortActiveDragTransaction: jest.fn(),
        resetInteractionState: jest.fn(),
        resetMarqueeSelection: jest.fn(),
        resetDragGestureState: jest.fn(),
        resetDragTeardownFlags: jest.fn(),
        _resetDragInteractionState: jest.fn(),
        syncCurrentExactDrawingDataFromModel: jest.fn(),
        flushPendingRemoteRefreshAfterDrag: jest.fn(),
        ...overrides
    });
    return oe;
}

describe('Cycle 22 Wave 1 TS fixes', () => {
    test('CT-85: isDragLifecycleBusy, prepareForHistoryUndoRedo, and cancelActivePointerDrag handle pen live compile & restore', async () => {
        let resolveLive;
        const livePromise = new Promise((r) => {
            resolveLive = r;
        });
        const prevEngine = window.patchSyncEngine;
        const restoreGlyphsFromYDoc = jest.fn();
        window.patchSyncEngine = { restoreGlyphsFromYDoc };
        try {
            const oe = makeStubOutlineEditor({
                _penLiveCompileInFlight: true,
                _penLiveCompilePromise: livePromise,
                _penLiveCompileDidSave: true,
                activePenDrag: { moved: true },
                getActiveTransactionAbortGlyphNames: () => new Set(['A'])
            });
            expect(oe.isDragLifecycleBusy()).toBe(true);

            let resolved = false;
            const prep = oe.prepareForHistoryUndoRedo().then(() => {
                resolved = true;
            });
            await Promise.resolve();
            expect(resolved).toBe(false);

            resolveLive();
            await prep;
            expect(resolved).toBe(true);
            expect(oe.activePenDrag).toBeNull();
            expect(restoreGlyphsFromYDoc).toHaveBeenCalledWith(new Set(['A']));
        } finally {
            window.patchSyncEngine = prevEngine;
        }
    });

    test('CT-86: finishPenEditDrag awaits commitPenMutation and flushes preview/remote refresh; reconcile treats pen drag as point drag', async () => {
        const clearSpy = jest
            .spyOn(fontManager, 'clearLiveDragPreview')
            .mockImplementation(() => {});
        try {
            let resolveCommit;
            const commitMock = jest.fn(
                () =>
                    new Promise((r) => {
                        resolveCommit = r;
                    })
            );
            const oe = makeStubOutlineEditor({
                activePenDrag: { moved: true },
                commitPenMutation: commitMock
            });
            const done = oe.finishPenEditDrag();
            expect(commitMock).toHaveBeenCalledWith(
                'Edit pen handle',
                'pen-drag'
            );
            expect(
                oe.flushPendingRemoteRefreshAfterDrag
            ).not.toHaveBeenCalled();
            resolveCommit();
            await done;
            expect(clearSpy).toHaveBeenCalled();
            expect(oe.flushPendingRemoteRefreshAfterDrag).toHaveBeenCalledTimes(
                1
            );

            // Reconcile preserves remote width/anchors/guides during active pen drag
            const oe2 = makeStubOutlineEditor({
                pendingRemoteRefreshAfterDrag: true,
                activePenDrag: { moved: true }
            });
            const drawingData = { width: 500, anchors: [], guides: [] };
            oe2._reconcilePendingRemoteDrawingFieldsBeforeDragSave(
                drawingData,
                {
                    width: 640,
                    toJSON: () => ({
                        width: 640,
                        anchors: [{ name: 'top', x: 100, y: 700 }],
                        guides: [{ name: 'g1', pos: { x: 0, y: 200 } }]
                    })
                }
            );
            expect(drawingData.width).toBe(640);
            expect(drawingData.anchors).toEqual([
                { name: 'top', x: 100, y: 700 }
            ]);
            expect(drawingData.guides).toEqual([
                { name: 'g1', pos: { x: 0, y: 200 } }
            ]);
        } finally {
            clearSpy.mockRestore();
        }
    });

    test('CT-87 & PM-161: thickness drag checks write permission and falls back when selectedPenPointIds are stale', () => {
        const penEngine = require('../js/pen-engine');
        const evalSpy = jest
            .spyOn(penEngine, 'evaluatePenPath')
            .mockReturnValue({
                contours: [],
                handles: [
                    {
                        id: 'pp-1',
                        segmentIndex: 0,
                        t: 0.5,
                        cx: 100,
                        cy: 0,
                        lx: 100,
                        ly: 20,
                        rx: 100,
                        ry: -20,
                        leftWidth: 20,
                        rightWidth: 20,
                        angleDeg: 0,
                        nx: 0,
                        ny: 1
                    }
                ]
            });
        try {
            const drawingData = {
                isInterpolated: false,
                shapes: [makePenContourShape()]
            };
            const oe = makeStubOutlineEditor({
                selectedPenPointIds: new Set(['0:stale-id']),
                getCurrentDrawingDataFromStack: () => drawingData,
                transformMouseToComponentSpace: () => ({
                    glyphX: 500,
                    glyphY: 500
                }),
                checkOutlineWriteAllowed: jest.fn(() => false)
            });
            const ev = { clientX: 10, clientY: 10, altKey: false };
            const canvasEdit = Symbol('canvas edit');
            // Stale selection is cleared and falls back to all handles, then blocked by read-only check.
            expect(oe.handlePenEditMouseDown(ev, canvasEdit)).toBe(false);
            expect(oe.selectedPenPointIds.size).toBe(0);
            expect(oe.checkOutlineWriteAllowed).toHaveBeenCalledWith(
                'Adjust pen thickness',
                canvasEdit
            );
            expect(oe.activePenThicknessDrag).toBeNull();

            // When write is allowed, thickness drag starts with all handles.
            oe.checkOutlineWriteAllowed.mockReturnValue(true);
            expect(oe.handlePenEditMouseDown(ev, canvasEdit)).toBe(true);
            expect(oe.activePenThicknessDrag).not.toBeNull();
            expect(oe.activePenThicknessDrag.entries.length).toBeGreaterThan(0);
        } finally {
            evalSpy.mockRestore();
        }
    });

    test('PM-162: closeRustDoc cleanly unregisters proxy cache entries and closes handle', () => {
        const handle = openRustDoc({
            upm: 1000,
            axes: [],
            masters: [],
            instances: [],
            glyphs: []
        });
        const glyphsProxy = createRustDocArrayProxyAtPath(handle, ['glyphs']);
        expect(glyphsProxy.length).toBe(0);
        expect(closeRustDoc(handle)).toBe(true);
    });

    test('PM-164: _parkGlyphDoc does not insert about-to-be-destroyed doc into _encodedDocCache', () => {
        const fontData = {
            upm: 1000,
            axes: [],
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: {},
                    kerning: {}
                }
            ],
            instances: [],
            glyphs: [
                {
                    id: 'g-park',
                    name: 'A',
                    codepoints: [65],
                    layers: [
                        {
                            id: 'L1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: []
                        }
                    ]
                }
            ],
            features: { features: [], prefixes: {}, classes: {} }
        };
        const engine = new PatchSyncEngine('win-pm164');
        engine.initFromJson(fontData);
        const doc = engine._docForId('glyph:g-park');
        expect(doc).toBeTruthy();
        engine._encodedDocCache.clear();
        const encodeSpy = jest.spyOn(engine, '_encodeDocCached');
        expect(engine._parkGlyphDoc('g-park')).toBe(true);
        expect(encodeSpy).not.toHaveBeenCalled();
        expect(engine._encodedDocCache.has(doc)).toBe(false);
        engine.destroy();
    });
});
