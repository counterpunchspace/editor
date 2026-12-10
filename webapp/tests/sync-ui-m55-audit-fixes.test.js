/**
 * Cycle 55 Sync, Model & UI audit tests (`FG-3`, `SY-1`..`SY-5`):
 * - FG-3: rollback-on-throw in `Path._closeOpenPath`, `Path._closeOpenPathByMerge`,
 *   `Path._openClosedPathAtNode`, and `Drawing.moveShapes`.
 * - SY-1: `OutlineEditor.invalidateTransientAnchors()` cancels pending transient
 *   keyboard commit + `commitPendingTransientAnchor()` handles rejection safely;
 *   `FontInfoManager.renameNamedItem()` aborts if the active font switches while
 *   the choice dialog is open.
 */

jest.mock('../js/ui/confirm-dialog', () => ({
    showChoiceDialog: jest.fn(),
    showConfirmDialog: jest.fn()
}));

const { Font } = require('../js/babelfont-model');
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');
const compileFilterHost = require('../js/compile-filter-host');
const { showChoiceDialog } = require('../js/ui/confirm-dialog');

describe('FG-3: Babelfont model rollback-on-throw for path close/open and shape reorder', () => {
    function buildDrawingWithOpenPath() {
        const font = Font.fromData({
            upm: 1000,
            axes: [],
            masters: [{ id: 'M1', name: { dflt: 'Regular' }, location: {} }],
            glyphs: [
                {
                    name: 'A',
                    codepoints: [0x41],
                    category: 'Base',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 600,
                            shapes: [
                                {
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Move' },
                                        { x: 100, y: 0, nodetype: 'Line' },
                                        { x: 100, y: 100, nodetype: 'Line' },
                                        { x: 0, y: 0, nodetype: 'Line' }
                                    ],
                                    closed: false
                                },
                                {
                                    nodes: [
                                        { x: 200, y: 0, nodetype: 'Line' },
                                        { x: 300, y: 0, nodetype: 'Line' },
                                        { x: 300, y: 100, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ]
                        }
                    ]
                }
            ]
        });
        const drawing = font.findGlyph('A').findDrawingById('M1');
        return { font, drawing };
    }

    test('rolls back Path._closeOpenPath, _closeOpenPathByMerge, and _openClosedPathAtNode when recordChange throws', () => {
        const prevBridge = window.patchSyncEngine;
        window.patchSyncEngine = {
            recordChange: jest.fn(() => {
                throw new Error('simulated bridge failure');
            })
        };
        try {
            // 1. _closeOpenPath
            {
                const { drawing } = buildDrawingWithOpenPath();
                const openPath = drawing.paths[0];
                const beforeNodes = JSON.parse(
                    JSON.stringify(openPath.toJSON().nodes)
                );
                expect(() => openPath._closeOpenPath()).toThrow(
                    'simulated bridge failure'
                );
                expect(openPath.closed).toBe(false);
                expect(openPath.toJSON().nodes).toEqual(beforeNodes);
                expect(openPath.nodes.map((n) => n.nodetype)).toEqual(
                    beforeNodes.map((n) => n.nodetype)
                );
            }

            // 2. _closeOpenPathByMerge
            {
                const { drawing } = buildDrawingWithOpenPath();
                const openPath = drawing.paths[0];
                const beforeNodes = JSON.parse(
                    JSON.stringify(openPath.toJSON().nodes)
                );
                expect(() => openPath._closeOpenPathByMerge()).toThrow(
                    'simulated bridge failure'
                );
                expect(openPath.closed).toBe(false);
                expect(openPath.toJSON().nodes).toEqual(beforeNodes);
                expect(openPath.nodes.length).toBe(beforeNodes.length);
            }

            // 3. _openClosedPathAtNode
            {
                const { drawing } = buildDrawingWithOpenPath();
                const closedPath = drawing.paths[1];
                const beforeNodes = JSON.parse(
                    JSON.stringify(closedPath.toJSON().nodes)
                );
                expect(() => closedPath._openClosedPathAtNode(1)).toThrow(
                    'simulated bridge failure'
                );
                expect(closedPath.closed).toBe(true);
                expect(closedPath.toJSON().nodes).toEqual(beforeNodes);
                expect(closedPath.nodes.length).toBe(beforeNodes.length);
            }
        } finally {
            window.patchSyncEngine = prevBridge;
        }
    });

    test('rolls back Drawing.moveShapes and invalidates layout cache when recordChange throws', () => {
        const prevBridge = window.patchSyncEngine;
        const { drawing } = buildDrawingWithOpenPath();
        const beforeShapes = JSON.parse(
            JSON.stringify(drawing.toJSON().shapes)
        );
        const invalidateSpy = jest.spyOn(drawing, 'invalidateLayoutCache');
        window.patchSyncEngine = {
            recordChange: jest.fn(() => {
                throw new Error('simulated bridge failure');
            })
        };
        try {
            expect(() => drawing.moveShapes([0], 'forward')).toThrow(
                'simulated bridge failure'
            );
            expect(drawing.toJSON().shapes).toEqual(beforeShapes);
            expect(drawing.shapes.length).toBe(2);
            expect(drawing.paths[0].closed).toBe(false);
            expect(drawing.paths[1].closed).toBe(true);
            // Once before recordAndMarkDirty and once during rollback.
            expect(invalidateSpy).toHaveBeenCalledTimes(2);
        } finally {
            invalidateSpy.mockRestore();
            window.patchSyncEngine = prevBridge;
        }
    });
});

describe('SY-1: Transient keyboard commit cancellation/error handling & renameNamedItem font switch guard', () => {
    let commitTransientAnchorSpy;

    beforeEach(() => {
        jest.useFakeTimers();
        commitTransientAnchorSpy = jest
            .spyOn(compileFilterHost, 'commitTransientAnchor')
            .mockResolvedValue(undefined);
        showChoiceDialog.mockReset();
    });

    afterEach(() => {
        commitTransientAnchorSpy.mockRestore();
        jest.useRealTimers();
    });

    test('OutlineEditor.invalidateTransientAnchors cancels a scheduled transient keyboard commit', () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor._transientAnchors = [];
        editor._transientAnchorKey = '';
        editor.hoveredTransientAnchor = null;
        editor.selectedTransientAnchor = {
            pluginId: 'p1',
            name: 'top',
            x: 100,
            y: 200,
            defaultX: 100
        };
        editor._transientDrag = null;
        editor.isDraggingTransientAnchor = false;
        editor.getCurrentDrawingModel = () => ({
            id: 'M1',
            station: { master: 'M1' }
        });
        editor.getCurrentGlyphModel = () => ({ name: 'A' });
        editor.refreshTransientAnchors = jest.fn();
        editor.glyphCanvas = { render: jest.fn() };

        editor.scheduleTransientAnchorKeyboardCommit();
        expect(editor._transientKeyboardCommitState.kind).toBe('scheduled');
        editor.invalidateTransientAnchors();
        expect(editor._transientKeyboardCommitState.kind).toBe('idle');

        jest.runAllTimers();
        expect(commitTransientAnchorSpy).not.toHaveBeenCalled();
    });

    test('OutlineEditor.commitPendingTransientAnchor catches rejected commitTransientAnchor without unhandled rejection', async () => {
        commitTransientAnchorSpy.mockRejectedValueOnce(
            new Error('plugin commit failed')
        );
        const editor = Object.create(OutlineEditor.prototype);
        editor.selectedTransientAnchor = {
            pluginId: 'p1',
            name: 'top',
            x: 100,
            y: 200,
            defaultX: 100
        };
        editor.getCurrentDrawingModel = () => ({
            id: 'M1',
            station: { master: 'M1' }
        });
        editor.getCurrentGlyphModel = () => ({ name: 'A' });
        editor.reloadTransientAnchors = jest.fn();

        editor.scheduleTransientAnchorKeyboardCommit();
        const gen = editor._transientKeyboardCommitState.generation;
        await expect(
            editor.commitPendingTransientAnchor(gen)
        ).resolves.toBeUndefined();
        expect(commitTransientAnchorSpy).toHaveBeenCalledTimes(1);
        expect(editor.reloadTransientAnchors).toHaveBeenCalledTimes(1);
        expect(editor._transientKeyboardCommitState.kind).toBe('idle');
    });

    test('FontInfoManager.renameNamedItem aborts when active font changes while choice dialog is open', async () => {
        const prevReadyState = document.readyState;
        const prevFontModel = window.currentFontModel;
        Object.defineProperty(document, 'readyState', {
            configurable: true,
            value: 'loading'
        });

        let resolveDialog;
        showChoiceDialog.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveDialog = resolve;
                })
        );

        const fontA = {
            features: {
                classes: {
                    vowels: { code: 'a e i o u' }
                },
                prefixes: {},
                features: [['liga', { code: 'sub @vowels by a;' }]]
            }
        };
        const fontB = {
            features: {
                classes: {
                    vowels: { code: 'x y z' }
                },
                prefixes: {},
                features: [['liga', { code: 'sub @vowels by x;' }]]
            }
        };

        try {
            const { fontInfoManager } = require('../js/font-info');
            const manager = Object.create(
                Object.getPrototypeOf(fontInfoManager)
            );
            manager.codeDataFor = (type, name) =>
                window.currentFontModel?.features?.classes?.[name] || null;
            manager.featureItemNames = () => ['vowels'];
            manager.commitFeatureStructureChange = jest.fn();
            manager.loadAllLists = jest.fn();
            manager.keyedHistoryTarget = jest.fn();
            manager.isManagedGeneratedCode = () => false;

            window.currentFontModel = fontA;
            const pendingRename = manager.renameNamedItem(
                'class',
                'vowels',
                'letters'
            );
            expect(showChoiceDialog).toHaveBeenCalledTimes(1);

            // Switch active font while the confirmation dialog is open.
            window.currentFontModel = fontB;
            resolveDialog('update');
            await pendingRename;

            expect(manager.commitFeatureStructureChange).not.toHaveBeenCalled();
        } finally {
            window.currentFontModel = prevFontModel;
            Object.defineProperty(document, 'readyState', {
                configurable: true,
                value: prevReadyState
            });
        }
    });
});

describe('SY-2: OutlineInteractionState mutual exclusion & full reset on clearState/onBlur', () => {
    test('setting any drag flag enforces mutual exclusion and updates draggingSomething', () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;

        expect(editor.interactionState).toEqual({ kind: 'idle' });
        expect(editor.draggingSomething).toBe(false);

        editor.isDraggingPoint = true;
        expect(editor.isDraggingPoint).toBe(true);
        expect(editor.isDraggingAnchor).toBe(false);
        expect(editor.draggingSomething).toBe(true);

        editor.isDraggingAnchor = true;
        expect(editor.isDraggingPoint).toBe(false);
        expect(editor.isDraggingAnchor).toBe(true);
        expect(editor.interactionState).toEqual({ kind: 'dragging-anchor' });

        // Clearing an inactive flag does not clobber the active interaction.
        editor.isDraggingPoint = false;
        expect(editor.isDraggingAnchor).toBe(true);

        editor.isDraggingAnchor = false;
        expect(editor.draggingSomething).toBe(false);
        expect(editor.interactionState).toEqual({ kind: 'idle' });
    });

    test('clearState and onBlur reset all interaction modes (no reset drift)', () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.cancelPendingDragMetricsUpdate = jest.fn();
        editor.resetLiveOutlineRefreshState = jest.fn();
        editor.resetLiveSidebearingRefreshState = jest.fn();
        editor.cancelQueuedKeyboardPreviewMoves = jest.fn();
        editor.setCommandKeyPressed = jest.fn();
        editor.isPreviewMode = false;

        for (const flag of [
            'isDraggingPoint',
            'isDraggingComponent',
            'isDraggingAnchor',
            'isDraggingSidebearing',
            'isDraggingGuide',
            'isDraggingTransientAnchor',
            'isResizingSelection',
            'isMarqueeSelecting'
        ]) {
            editor[flag] = true;
            expect(editor[flag]).toBe(true);
            editor.clearState();
            expect(editor[flag]).toBe(false);
            expect(editor.interactionState).toEqual({ kind: 'idle' });

            editor[flag] = true;
            editor.onBlur();
            expect(editor[flag]).toBe(false);
            expect(editor.interactionState).toEqual({ kind: 'idle' });
        }
    });
});

describe('SY-5: highlightSearchTermsInEditor caches getAllGlyphsInClass per class', () => {
    test('queries getAllGlyphsInClass at most once per class across reference and definition passes', () => {
        const prevReadyState = document.readyState;
        const prevAce = window.ace;
        Object.defineProperty(document, 'readyState', {
            configurable: true,
            value: 'loading'
        });
        window.ace = {
            require: jest.fn((name) => {
                if (name === 'ace/range') {
                    return {
                        Range: function Range(sr, sc, er, ec) {
                            this.sr = sr;
                            this.sc = sc;
                            this.er = er;
                            this.ec = ec;
                        }
                    };
                }
                return {};
            })
        };

        try {
            const { fontInfoManager } = require('../js/font-info');
            const manager = Object.create(
                Object.getPrototypeOf(fontInfoManager)
            );
            const addMarker = jest.fn(() => 1);
            manager.searchMarkers = [];
            manager.searchTerms = ['acute'];
            manager.classGlyphMembers = new Map([
                ['vowels', new Set(['aacute', 'eacute', 'a'])]
            ]);
            manager.getAllGlyphsInClass = jest.fn(
                () => new Set(['aacute', 'eacute', 'a'])
            );
            manager.featuresEditor = {
                getValue: () =>
                    '@vowels = [aacute eacute a];\nsub @vowels by a;',
                session: {
                    removeMarker: jest.fn(),
                    addMarker,
                    doc: {
                        indexToPosition: (idx) => ({ row: 0, column: idx })
                    }
                }
            };

            manager.highlightSearchTermsInEditor();
            // Once for both the @vowels reference pass and the @vowels = [...] definition pass.
            expect(manager.getAllGlyphsInClass).toHaveBeenCalledTimes(1);
            expect(addMarker).toHaveBeenCalled();
        } finally {
            window.ace = prevAce;
            Object.defineProperty(document, 'readyState', {
                configurable: true,
                value: prevReadyState
            });
        }
    });
});
