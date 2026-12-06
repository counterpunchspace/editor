/**
 * @jest-environment jsdom
 *
 * Cycle 63 Sync, Model & UI Audit Fixes:
 *  - SY-1 (P1): Node.nodetype, Node.smooth, and Path node mutators calling
 *               recordGranularNodesChange must roll back in-memory data on throw.
 *  - SY-2 (P1): Text-mode kerning refusal must not permanently wedge
 *               textModeKerningWrites (busy = true); commitLiveKerningPreview
 *               and commitComponentReferenceChange must report refused edits
 *               and refresh the property panel instead of leaking throws.
 *  - SY-3 (P1): Compile Filter & Transient Anchor read-only / refused-edit /
 *               stale-font-switch guards across compile-filter-host.ts,
 *               font-info.ts, and outline-editor.ts.
 */

const { Font } = require('../js/babelfont-model');
const fontManagerModule = require('../js/font-manager');
const fontManager = fontManagerModule.default ?? fontManagerModule.fontManager;
const { GlyphCanvas } = require('../js/glyph-canvas');
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');
const { InFlightPacer } = require('../js/in-flight-pacer');
const { fontInfoManager } = require('../js/font-info');
const compileFilterHost = require('../js/compile-filter-host');
const editRefusalNotice = require('../js/glyph-canvas/edit-refusal-notice');

function makeReadOnlyError(message = 'This cloud font is read-only.') {
    const error = new Error(message);
    error.name = 'ReadOnlyFontError';
    error.reason = 'read-only';
    return error;
}

function makePathFontData(closed = true) {
    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'm1',
                name: { en: 'Regular' },
                location: {},
                kerning: {},
                metrics: {}
            }
        ],
        first_kern_groups: {},
        second_kern_groups: {},
        glyphOrder: ['A', 'B'],
        glyphs: [
            {
                id: 'g-A',
                name: 'A',
                codepoints: [65],
                layers: [
                    {
                        id: 'l-A-1',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 600,
                        shapes: [
                            {
                                id: 'p-1',
                                closed,
                                nodes: closed
                                    ? [
                                          {
                                              id: 'n0',
                                              x: 0,
                                              y: 0,
                                              nodetype: 'Line'
                                          },
                                          {
                                              id: 'n1',
                                              x: 100,
                                              y: 0,
                                              nodetype: 'Line'
                                          },
                                          {
                                              id: 'n2',
                                              x: 100,
                                              y: 100,
                                              nodetype: 'Line'
                                          },
                                          {
                                              id: 'n3',
                                              x: 0,
                                              y: 100,
                                              nodetype: 'Line'
                                          }
                                      ]
                                    : [
                                          {
                                              id: 'n0',
                                              x: 0,
                                              y: 0,
                                              nodetype: 'Move'
                                          },
                                          {
                                              id: 'n1',
                                              x: 100,
                                              y: 0,
                                              nodetype: 'Line'
                                          },
                                          {
                                              id: 'n2',
                                              x: 100,
                                              y: 100,
                                              nodetype: 'Line'
                                          }
                                      ]
                            }
                        ]
                    }
                ]
            },
            {
                id: 'g-B',
                name: 'B',
                codepoints: [66],
                layers: [
                    {
                        id: 'l-B-1',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 600,
                        shapes: [
                            {
                                id: 'c-1',
                                reference: 'A',
                                transform: [1, 0, 0, 1, 0, 0]
                            }
                        ]
                    }
                ]
            }
        ],
        format_specific: {}
    };
}

afterEach(() => {
    delete window.patchSyncEngine;
    delete window.currentFontModel;
    delete window.fontManager;
    delete window.cloudPlugin;
    delete window.pyodide;
    delete window.autoCompileManager;
    delete window.glyphCanvas;
    delete window.showSystemNotification;
    document.body.innerHTML = '';
    jest.restoreAllMocks();
});

describe('SY-1: Node.nodetype, Node.smooth, and Path node mutators roll back on throw', () => {
    function installThrowingBridge() {
        window.patchSyncEngine = {
            recordChange: jest.fn(() => {
                throw makeReadOnlyError('Refused by bridge');
            }),
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            isRecordingSuppressed: () => false
        };
    }

    test('Node.nodetype and Node.smooth roll back when recordGranularNodesChange throws', () => {
        const font = new Font(makePathFontData(true));
        const path = font.findGlyph('A').drawings[0].shapes[0].asPath();
        const node = path.nodes[1];
        installThrowingBridge();

        expect(() => {
            node.nodetype = 'Curve';
        }).toThrow('Refused by bridge');
        expect(node.nodetype).toBe('Line');
        expect(path.data.nodes[1].nodetype).toBe('Line');

        expect(() => {
            node.smooth = true;
        }).toThrow('Refused by bridge');
        expect(node.smooth).toBeUndefined();
        expect(path.data.nodes[1].smooth).toBeUndefined();
    });

    test('Path closed mutators roll back data.nodes when recordGranularNodesChange throws', () => {
        const font = new Font(makePathFontData(true));
        const path = font.findGlyph('A').drawings[0].shapes[0].asPath();
        const snapshot = () => JSON.parse(JSON.stringify(path.data.nodes));
        const before = snapshot();
        installThrowingBridge();

        expect(() => {
            path.nodes = [{ id: 'x', x: 5, y: 5, nodetype: 'Line' }];
        }).toThrow('Refused by bridge');
        expect(snapshot()).toEqual(before);

        expect(() => {
            path.insertNode(1, 50, 0, 'Line');
        }).toThrow('Refused by bridge');
        expect(snapshot()).toEqual(before);

        expect(() => {
            path.removeNode(1);
        }).toThrow('Refused by bridge');
        expect(snapshot()).toEqual(before);

        expect(() => {
            path._addPoint(0, 0.5);
        }).toThrow('Refused by bridge');
        expect(snapshot()).toEqual(before);

        expect(() => {
            path._setStartNode(2);
        }).toThrow('Refused by bridge');
        expect(snapshot()).toEqual(before);

        expect(() => {
            path._reverseDirection();
        }).toThrow('Refused by bridge');
        expect(snapshot()).toEqual(before);

        expect(() => {
            path._convertLineSegmentToCurve(0);
        }).toThrow('Refused by bridge');
        expect(snapshot()).toEqual(before);

        expect(() => {
            path._deleteNode(1);
        }).toThrow('Refused by bridge');
        expect(snapshot()).toEqual(before);

        expect(() => {
            path._deleteNodes([1]);
        }).toThrow('Refused by bridge');
        expect(snapshot()).toEqual(before);
    });

    test('Path open mutators (_appendLine, _splitOpenPathAtNode) roll back data.nodes on throw', () => {
        const font = new Font(makePathFontData(false));
        const path = font.findGlyph('A').drawings[0].shapes[0].asPath();
        const snapshot = () => JSON.parse(JSON.stringify(path.data.nodes));
        const before = snapshot();
        installThrowingBridge();

        expect(() => {
            path._appendLine({ x: 200, y: 100 }, 'end');
        }).toThrow('Refused by bridge');
        expect(snapshot()).toEqual(before);

        expect(() => {
            path._splitOpenPathAtNode(1);
        }).toThrow('Refused by bridge');
        expect(snapshot()).toEqual(before);
    });
});

describe('SY-2: GlyphCanvas kerning refusal pacer recovery & component reference refusal', () => {
    test('applyTextModeKerningWrite reports refusal and does not wedge textModeKerningWrites.busy', () => {
        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        const canvas = Object.create(GlyphCanvas.prototype);
        let shouldThrow = true;
        const writtenValues = [];

        canvas.textModeKerningWrites = new InFlightPacer(
            (write) => canvas.applyTextModeKerningWrite(write),
            { minGapMs: 0, maxWaitMs: 5000 }
        );
        canvas.textModeKerningCompileListenerArmed = false;
        canvas.textModeKerningHandleDrag = null;
        canvas.propertyPanel = null;
        canvas.getTextModeKerningDraftScopeKey = () => 'm1:ltr';
        canvas.writeTextModeKerningPairValue = jest.fn(
            (_station, _first, _second, value) => {
                if (shouldThrow) {
                    throw makeReadOnlyError('Read-only kerning');
                }
                writtenValues.push(value);
            }
        );
        canvas.updatePropertyPanel = jest.fn();
        canvas.focusCanvasForTextModeKerning = jest.fn();
        canvas.render = jest.fn();

        const context = {
            station: { id: 'm1' },
            selectedFirstKey: 'A',
            selectedSecondKey: 'V',
            isRTL: false
        };

        canvas.textModeKerningWrites.push('m1:ltr:A|V', {
            value: -20,
            context,
            focusCanvas: false
        });

        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(canvas.textModeKerningWrites.busy).toBe(false);
        expect(canvas.textModeKerningCompileListenerArmed).toBe(false);
        expect(canvas.updatePropertyPanel).toHaveBeenCalled();

        // Subsequent write after font becomes writable must execute immediately.
        shouldThrow = false;
        canvas.textModeKerningWrites.push('m1:ltr:A|V', {
            value: -35,
            context,
            focusCanvas: false
        });
        expect(writtenValues).toEqual([-35]);
        canvas.textModeKerningWrites.cancel();
    });

    test('commitLiveKerningPreview catches refusal, reverts overlay, reports refusal, and refreshes panel', () => {
        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        const clearOverlay = jest.fn();
        const requestRecompile = jest.fn();
        jest.spyOn(fontManager, 'clearLiveDragPreview').mockImplementation(
            clearOverlay
        );
        jest.spyOn(fontManager, 'currentFont', 'get').mockReturnValue({
            requestRecompileWithoutDataChange: requestRecompile
        });
        window.autoCompileManager = { checkAndSchedule: jest.fn() };

        const canvas = Object.create(GlyphCanvas.prototype);
        canvas._liveKerningPreview = {
            kind: 'awaiting-commit',
            session: {
                writeKey: 'm1:ltr:A|V',
                station: { id: 'm1', kerning: { 'A|V': -10 } },
                firstKey: 'A',
                secondKey: 'V',
                isRTL: false,
                targetValue: -40,
                focusCanvas: false
            },
            commitTimer: null
        };
        canvas.propertyPanel = null;
        canvas.writeTextModeKerningPairValue = jest.fn(() => {
            throw makeReadOnlyError('Refused kerning commit');
        });
        canvas.updatePropertyPanel = jest.fn();
        canvas.focusCanvasForTextModeKerning = jest.fn();

        expect(() => canvas.commitLiveKerningPreview()).not.toThrow();
        expect(clearOverlay).toHaveBeenCalled();
        expect(requestRecompile).toHaveBeenCalled();
        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(canvas.updatePropertyPanel).toHaveBeenCalled();
    });

    test('commitComponentReferenceChange catches refusal, calls reportRefusedEdit, and refreshes panel', async () => {
        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        const font = new Font(makePathFontData(true));
        const drawing = font.findGlyph('B').drawings[0];
        const component = drawing.shapes[0].asComponent();

        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            recordChange: jest.fn(() => {
                throw makeReadOnlyError('Refused component swap');
            }),
            isRecordingSuppressed: () => false
        };

        const canvas = Object.create(GlyphCanvas.prototype);
        canvas.outlineEditor = {
            selectedComponents: [0],
            prepareComponentStructuralChange: jest.fn()
        };
        canvas.updatePropertyPanel = jest.fn();
        canvas.finalizeDrawingPropertyPanelMutation = jest.fn();

        await expect(
            canvas.commitComponentReferenceChange(drawing, component, 'B')
        ).resolves.toBeUndefined();

        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(canvas.updatePropertyPanel).toHaveBeenCalled();
        expect(
            canvas.finalizeDrawingPropertyPanelMutation
        ).not.toHaveBeenCalled();
        expect(component.reference).toBe('A');
    });
});

describe('SY-3: Compile Filter & Transient Anchor read-only / refusal / font-switch guards', () => {
    test('queryTransientAnchors succeeds on read-only font with legacy min_top_harakat guide without poisoning retirement', async () => {
        const {
            markFontEditorReady
        } = require('../js/editor-startup-ready.js');
        markFontEditorReady();
        const removeGuide = jest.fn(() => {
            if (window.cloudPlugin?.canMutateCurrentAsset?.() === false) {
                throw makeReadOnlyError('Read-only font');
            }
        });
        const font = {
            stations: [
                {
                    id: 'm1',
                    guides: [{ name: 'min_top_harakat' }],
                    removeGuide
                }
            ],
            format_specific: {}
        };
        window.currentFontModel = font;
        window.cloudPlugin = { canMutateCurrentAsset: () => false };
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn()
        };
        window.pyodide = {
            globals: { has: () => true },
            runPythonAsync: jest.fn(async (code) => {
                if (code.includes('_cp_compile_filters_discover')) {
                    return JSON.stringify([]);
                }
                if (code.includes('_cp_compile_filter_transient_anchors')) {
                    return JSON.stringify([
                        {
                            pluginId: 'de.yanone.harakat',
                            name: 'top',
                            x: 100,
                            y: 700
                        }
                    ]);
                }
                return '[]';
            })
        };

        const anchors = await compileFilterHost.queryTransientAnchors(
            'alef-ar',
            'l-1'
        );
        expect(anchors).toHaveLength(1);
        expect(anchors[0].name).toBe('top');
        expect(removeGuide).not.toHaveBeenCalled();

        // Once writable, retirement must still run (not poisoned while read-only).
        window.cloudPlugin = { canMutateCurrentAsset: () => true };
        await compileFilterHost.retireLegacyCompileFilterGuides();
        expect(removeGuide).toHaveBeenCalledWith(0);
    });

    test('commitTransientAnchor aborts applyTransientAnchorDecision if active font switches during await', async () => {
        const fontA = {
            format_specific: {},
            glyphs: [],
            getPluginSetting: () => undefined
        };
        const fontB = {
            format_specific: {},
            glyphs: [],
            getPluginSetting: () => undefined
        };
        window.currentFontModel = fontA;
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn()
        };
        window.pyodide = {
            globals: { has: () => true },
            runPythonAsync: jest.fn(async () => {
                // Switch active font mid-await.
                window.currentFontModel = fontB;
                return JSON.stringify({ ok: true, y: 650, stationId: 'm1' });
            })
        };

        const result = await compileFilterHost.commitTransientAnchor({
            pluginId: 'de.yanone.harakat',
            name: 'top',
            glyphName: 'alef-ar',
            drawingId: 'l-1',
            stationId: 'm1',
            x: 100,
            y: 650,
            defaultX: 100
        });

        expect(result).toBe(false);
        expect(fontB.format_specific).toEqual({});
    });

    test('linkCompileFilter and unlinkCompileFilter catch pre-transaction refusals and report them', async () => {
        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        const renderSpy = jest
            .spyOn(fontInfoManager, 'renderCompileFiltersContent')
            .mockResolvedValue(undefined);
        jest.spyOn(
            fontInfoManager,
            'refreshActiveCanvasTransientAnchors'
        ).mockImplementation(() => {});

        const font = new Font(makePathFontData(true));
        window.currentFontModel = font;
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            recordChange: jest.fn(() => {
                throw makeReadOnlyError('Refused compile filter setting');
            }),
            isRecordingSuppressed: () => false
        };

        // linkCompileFilter for Harakat calls ensureHarakatMinimums(font) before the transaction
        await expect(
            fontInfoManager.linkCompileFilter('de.yanone.harakat')
        ).resolves.toBeUndefined();
        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(renderSpy).toHaveBeenCalledTimes(1);

        // unlinkCompileFilter calls takedownCompileFilter(pluginId) before the transaction
        window.pyodide = {
            globals: { has: (name) => name === '_cp_compile_filter_takedown' },
            runPythonAsync: jest.fn(async () => {
                throw makeReadOnlyError('Refused takedown');
            })
        };
        await expect(
            fontInfoManager.unlinkCompileFilter('custom.filter')
        ).resolves.toBeUndefined();
        expect(reportSpy).toHaveBeenCalledTimes(2);
        expect(renderSpy).toHaveBeenCalledTimes(2);
    });

    test('OutlineEditor transient anchor drag end and keyboard commit report refusal and reload anchors', async () => {
        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        jest.spyOn(
            compileFilterHost,
            'commitTransientAnchor'
        ).mockRejectedValue(makeReadOnlyError('Refused transient anchor'));

        const editor = Object.create(OutlineEditor.prototype);
        editor.isMarqueeSelecting = false;
        editor.isDraggingTransientAnchor = true;
        editor._transientDrag = {
            pluginId: 'de.yanone.harakat',
            name: 'top',
            x: 120,
            y: 720,
            defaultX: 100
        };
        editor._hasMoved = true;
        editor._transientAnchors = [
            {
                pluginId: 'de.yanone.harakat',
                name: 'top',
                x: 100,
                y: 700,
                defaultX: 100
            }
        ];
        editor.getCurrentDrawingModel = () => ({
            id: 'l-1',
            station: { master: 'm1' }
        });
        editor.getCurrentGlyphModel = () => ({ name: 'alef-ar' });
        editor.resetDragGestureState = jest.fn();
        editor.reloadTransientAnchors = jest.fn();
        editor.glyphCanvas = { render: jest.fn() };

        await editor.onMouseUp({});
        // Flush microtask queue for void commitTransientAnchor(...).then/catch
        await Promise.resolve();
        await Promise.resolve();

        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(editor.reloadTransientAnchors).toHaveBeenCalledTimes(1);

        // Keyboard commit path
        editor._transientKeyboardCommitState = {
            kind: 'scheduled',
            generation: 1,
            timer: 0,
            pending: {
                pluginId: 'de.yanone.harakat',
                name: 'top',
                glyphName: 'alef-ar',
                drawingId: 'l-1',
                stationId: 'm1',
                x: 130,
                y: 730,
                defaultX: 100
            }
        };
        await editor.commitPendingTransientAnchor(1);

        expect(reportSpy).toHaveBeenCalledTimes(2);
        expect(editor.reloadTransientAnchors).toHaveBeenCalledTimes(2);
    });
});
