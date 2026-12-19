const confirmDialog = require('../js/ui/confirm-dialog');
const fontManager = require('../js/font-manager').default;
const { Font } = require('../js/babelfont-model');
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');

function rect(x0, y0, x1, y1) {
    return {
        nodes: [
            { x: x0, y: y0, nodetype: 'Line' },
            { x: x1, y: y0, nodetype: 'Line' },
            { x: x1, y: y1, nodetype: 'Line' },
            { x: x0, y: y1, nodetype: 'Line' }
        ],
        closed: true
    };
}

function makeDrawing(id, station, shapes) {
    return {
        width: 600,
        id,
        master: { type: 'DefaultForMaster', master: station },
        shapes,
        anchors: [],
        guides: []
    };
}

function makeFont(familyName = 'Boolean Stale Test') {
    return Font.fromData({
        upm: 1000,
        version: [1, 0],
        axes: [
            {
                name: { dflt: 'Weight' },
                tag: 'wght',
                id: 'weight',
                min: 100,
                default: 400,
                max: 900,
                hidden: false
            }
        ],
        cross_axis_mappings: [],
        instances: [],
        masters: ['M0', 'M1'].map((id, index) => ({
            name: { dflt: index ? 'Regular' : 'Light' },
            id,
            location: { wght: index ? 400 : 100 },
            guides: [],
            metrics: {},
            kerning: new Map()
        })),
        glyphs: [
            {
                name: 'A',
                category: 'Base',
                exported: true,
                codepoints: [65],
                layers: [
                    makeDrawing('L0', 'M0', [
                        rect(0, 0, 300, 300),
                        rect(100, 100, 400, 400)
                    ]),
                    makeDrawing('L1', 'M1', [
                        rect(0, 0, 300, 300),
                        rect(100, 100, 400, 400)
                    ])
                ]
            },
            {
                name: 'B',
                category: 'Base',
                exported: true,
                codepoints: [66],
                layers: [
                    makeDrawing('BL0', 'M0', [
                        rect(0, 0, 200, 200),
                        rect(50, 50, 250, 250)
                    ]),
                    makeDrawing('BL1', 'M1', [
                        rect(0, 0, 200, 200),
                        rect(50, 50, 250, 250)
                    ])
                ]
            }
        ],
        note: '',
        date: new Date('2020-01-01T00:00:00.000Z'),
        names: { family_name: { dflt: familyName } },
        features: { classes: {}, prefixes: {}, features: [] }
    });
}

function booleanResultPath(nodeCount = 4) {
    return {
        closed: true,
        nodes: Array.from({ length: nodeCount }, (_, index) => ({
            x: index * 100,
            y: index % 2 === 0 ? 0 : 200,
            nodetype: 'Line'
        }))
    };
}

function createHarness() {
    const font = makeFont('Font A');
    const glyphA = font.findGlyph('A');
    const glyphB = font.findGlyph('B');
    let activeGlyph = glyphA;
    let activeDrawing = glyphA.drawings[1];

    const bridge = {
        beginTransaction: jest.fn(),
        endTransaction: jest.fn(),
        abortTransaction: jest.fn()
    };

    window.currentFontModel = font;
    window.patchSyncEngine = bridge;

    const editor = Object.create(OutlineEditor.prototype);
    editor.active = true;
    editor.pathBooleanInFlight = false;
    editor.selectedPoints = [
        { contourIndex: 0, nodeIndex: 0 },
        { contourIndex: 1, nodeIndex: 0 }
    ];
    editor.selectedComponents = [];
    editor.glyphCanvas = {
        render: jest.fn(),
        updatePropertyPanel: jest.fn()
    };
    editor.getCurrentDrawingModel = () => activeDrawing;
    editor.getCurrentGlyphModel = () => activeGlyph;
    editor.getCurrentDrawingDataFromStack = () => ({ isInterpolated: false });
    editor.checkOutlineWriteAllowed = jest.fn(() => true);
    editor.syncCurrentExactDrawingDataFromModel = jest.fn();
    editor.commitStructuralOutlineChange = jest.fn();
    editor.performHitDetection = jest.fn();

    return {
        font,
        glyphA,
        glyphB,
        bridge,
        editor,
        setActive(glyph, drawing) {
            activeGlyph = glyph;
            activeDrawing = drawing;
        }
    };
}

describe('OutlineEditor.applySelectedPathBoolean stale-context and transaction safety', () => {
    const originalFontModel = window.currentFontModel;
    const originalPatchSyncEngine = window.patchSyncEngine;
    const originalFontCompilation = window.fontCompilation;
    let showProceedDialogSpy;

    beforeEach(() => {
        showProceedDialogSpy = jest
            .spyOn(confirmDialog, 'showProceedDialog')
            .mockResolvedValue(true);
    });

    afterEach(() => {
        showProceedDialogSpy?.mockRestore();
        window.currentFontModel = originalFontModel;
        window.patchSyncEngine = originalPatchSyncEngine;
        window.fontCompilation = originalFontCompilation;
    });

    test('aborts cleanly when window.currentFontModel switches during requestBooleanOpPaths', async () => {
        const { glyphA, bridge, editor } = createHarness();
        const shapesBefore = glyphA.drawings.map((d) => [...d.shapes]);

        window.fontCompilation = {
            requestBooleanOpPaths: jest.fn(async () => {
                window.currentFontModel = makeFont('Font B');
                return [[booleanResultPath(4)], [booleanResultPath(6)]];
            })
        };

        const applied = await editor.applySelectedPathBoolean('union');

        expect(applied).toBe(false);
        expect(editor.pathBooleanInFlight).toBe(false);
        expect(showProceedDialogSpy).not.toHaveBeenCalled();
        expect(bridge.beginTransaction).not.toHaveBeenCalled();
        expect(editor.commitStructuralOutlineChange).not.toHaveBeenCalled();
        glyphA.drawings.forEach((d, idx) => {
            expect(d.shapes).toEqual(shapesBefore[idx]);
        });
    });

    test('aborts cleanly when active glyph or drawing switches during showProceedDialog', async () => {
        const { glyphA, glyphB, bridge, editor, setActive } = createHarness();
        const shapesBefore = glyphA.drawings.map((d) => [...d.shapes]);

        window.fontCompilation = {
            requestBooleanOpPaths: jest.fn(async () => [
                [booleanResultPath(4)],
                [booleanResultPath(6)]
            ])
        };
        showProceedDialogSpy.mockImplementation(async () => {
            setActive(glyphB, glyphB.drawings[1]);
            return true;
        });

        const applied = await editor.applySelectedPathBoolean('union');

        expect(applied).toBe(false);
        expect(editor.pathBooleanInFlight).toBe(false);
        expect(showProceedDialogSpy).toHaveBeenCalledTimes(1);
        expect(bridge.beginTransaction).not.toHaveBeenCalled();
        expect(editor.commitStructuralOutlineChange).not.toHaveBeenCalled();
        glyphA.drawings.forEach((d, idx) => {
            expect(d.shapes).toEqual(shapesBefore[idx]);
        });
    });

    test('aborts cleanly when a shape at pathShapeIndexes is removed or reordered across await', async () => {
        const { glyphA, bridge, editor } = createHarness();
        const linkedDrawing = glyphA.drawings[0];
        const activeDrawing = glyphA.drawings[1];

        window.fontCompilation = {
            requestBooleanOpPaths: jest.fn(async () => {
                // Simulate a remote collab edit reordering shapes on the linked drawing.
                const firstRaw = linkedDrawing.shapes[0].toJSON();
                linkedDrawing.removeShape(0);
                linkedDrawing.insertShapeAt(1, firstRaw);
                return [[booleanResultPath(4)], [booleanResultPath(4)]];
            })
        };

        const activeShapesBefore = [...activeDrawing.shapes];
        const applied = await editor.applySelectedPathBoolean('union');

        expect(applied).toBe(false);
        expect(editor.pathBooleanInFlight).toBe(false);
        expect(bridge.beginTransaction).not.toHaveBeenCalled();
        expect(editor.commitStructuralOutlineChange).not.toHaveBeenCalled();
        expect(activeDrawing.shapes).toEqual(activeShapesBefore);
        expect(linkedDrawing.shapes).toHaveLength(2);
    });

    test('aborts cleanly when a shape is removed while showProceedDialog is open', async () => {
        const { glyphA, bridge, editor } = createHarness();
        const activeDrawing = glyphA.drawings[1];

        window.fontCompilation = {
            requestBooleanOpPaths: jest.fn(async () => [
                [booleanResultPath(4)],
                [booleanResultPath(6)]
            ])
        };
        showProceedDialogSpy.mockImplementation(async () => {
            activeDrawing.removeShape(1);
            return true;
        });

        const applied = await editor.applySelectedPathBoolean('union');

        expect(applied).toBe(false);
        expect(editor.pathBooleanInFlight).toBe(false);
        expect(bridge.beginTransaction).not.toHaveBeenCalled();
        expect(editor.commitStructuralOutlineChange).not.toHaveBeenCalled();
        expect(activeDrawing.shapes).toHaveLength(1);
        expect(glyphA.drawings[0].shapes).toHaveLength(2);
    });

    test('calls bridge.abortTransaction instead of endTransaction if mutation throws', async () => {
        const { bridge, editor } = createHarness();
        window.fontCompilation = {
            requestBooleanOpPaths: jest.fn(async () => [
                [booleanResultPath(4)],
                [booleanResultPath(4)]
            ])
        };
        editor.commitStructuralOutlineChange.mockImplementation(() => {
            throw new Error('simulated commit failure');
        });

        await expect(editor.applySelectedPathBoolean('union')).resolves.toBe(
            false
        );

        expect(editor.pathBooleanInFlight).toBe(false);
        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.endTransaction).not.toHaveBeenCalled();
    });

    test('normal non-stale boolean succeeds and calls bridge.endTransaction', async () => {
        const { glyphA, bridge, editor } = createHarness();
        window.fontCompilation = {
            requestBooleanOpPaths: jest.fn(async () => [
                [booleanResultPath(4)],
                [booleanResultPath(4)]
            ])
        };

        const applied = await editor.applySelectedPathBoolean('union');

        expect(applied).toBe(true);
        expect(editor.pathBooleanInFlight).toBe(false);
        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).not.toHaveBeenCalled();
        expect(editor.commitStructuralOutlineChange).toHaveBeenCalledWith(
            'Union paths',
            expect.objectContaining({ reuseTransaction: true })
        );
        expect(glyphA.drawings[0].shapes).toHaveLength(1);
        expect(glyphA.drawings[1].shapes).toHaveLength(1);
        expect(editor.performHitDetection).toHaveBeenCalledWith(null);
        expect(editor.glyphCanvas.updatePropertyPanel).toHaveBeenCalled();
        expect(editor.glyphCanvas.render).toHaveBeenCalled();
    });

    test('succeeds on real BabelfontModel when findGlyph/findDrawingById return fresh wrappers on every lookup', async () => {
        const { font, bridge, editor } = createHarness();
        let activeGlyphName = 'A';
        let activeDrawingId = 'L1';

        // Match real OutlineEditor lookup semantics: fresh Glyph/Drawing/Shape
        // wrappers on every call over the same backing Babelfont data.
        editor.getCurrentGlyphModel = () =>
            window.currentFontModel.findGlyph(activeGlyphName);
        editor.getCurrentDrawingModel = () =>
            window.currentFontModel
                .findGlyph(activeGlyphName)
                ?.findDrawingById(activeDrawingId) ?? null;

        // Sanity-check that the real model indeed returns fresh wrappers.
        expect(editor.getCurrentDrawingModel()).not.toBe(
            editor.getCurrentDrawingModel()
        );
        expect(editor.getCurrentDrawingModel().data).toBe(
            editor.getCurrentDrawingModel().data
        );

        window.fontCompilation = {
            requestBooleanOpPaths: jest.fn(async () => [
                [booleanResultPath(4)],
                [booleanResultPath(6)]
            ])
        };

        const applied = await editor.applySelectedPathBoolean('union');

        expect(applied).toBe(true);
        expect(editor.pathBooleanInFlight).toBe(false);
        expect(showProceedDialogSpy).toHaveBeenCalledTimes(1);
        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).not.toHaveBeenCalled();
        expect(font.findGlyph('A').findDrawingById('L0').shapes).toHaveLength(
            1
        );
        expect(font.findGlyph('A').findDrawingById('L1').shapes).toHaveLength(
            1
        );
    });

    test('still aborts with fresh BabelfontModel wrappers when backing shapes or glyph change across await', async () => {
        const { font, bridge, editor } = createHarness();
        let activeGlyphName = 'A';
        let activeDrawingId = 'L1';

        editor.getCurrentGlyphModel = () =>
            window.currentFontModel.findGlyph(activeGlyphName);
        editor.getCurrentDrawingModel = () =>
            window.currentFontModel
                .findGlyph(activeGlyphName)
                ?.findDrawingById(activeDrawingId) ?? null;

        // Case 1: backing shape is replaced on the linked drawing across await.
        window.fontCompilation = {
            requestBooleanOpPaths: jest.fn(async () => {
                const linked = font.findGlyph('A').findDrawingById('L0');
                linked.removeShape(0);
                linked.insertShapeAt(0, rect(10, 10, 290, 290));
                return [[booleanResultPath(4)], [booleanResultPath(4)]];
            })
        };

        expect(await editor.applySelectedPathBoolean('union')).toBe(false);
        expect(bridge.beginTransaction).not.toHaveBeenCalled();
        expect(font.findGlyph('A').findDrawingById('L1').shapes).toHaveLength(
            2
        );

        // Case 2: active glyph switches during showProceedDialog.
        window.fontCompilation = {
            requestBooleanOpPaths: jest.fn(async () => [
                [booleanResultPath(4)],
                [booleanResultPath(6)]
            ])
        };
        showProceedDialogSpy.mockImplementation(async () => {
            activeGlyphName = 'B';
            activeDrawingId = 'BL1';
            return true;
        });

        expect(await editor.applySelectedPathBoolean('union')).toBe(false);
        expect(bridge.beginTransaction).not.toHaveBeenCalled();
        expect(font.findGlyph('A').findDrawingById('L1').shapes).toHaveLength(
            2
        );
        expect(font.findGlyph('B').findDrawingById('BL1').shapes).toHaveLength(
            2
        );
    });
});

function makeStationBatchResult() {
    return {
        update: new Uint8Array([1, 2, 3]),
        metadata: {
            changedGlyphs: ['A'],
            layerTargets: [{ glyphName: 'A', layerId: 'L1' }],
            layerOperations: [
                {
                    glyphName: 'A',
                    layerId: 'L1',
                    oldValue: { id: 'L1', width: 600 },
                    newValue: { id: 'L1', width: 650 }
                }
            ],
            mastersOperation: null
        }
    };
}

describe('GA-1: station reinterpolate stale-context and write-guard safety', () => {
    const originalFontModel = window.currentFontModel;
    const originalPatchSyncEngine = window.patchSyncEngine;
    const originalFontManager = window.fontManager;
    const originalGlyphCanvas = window.glyphCanvas;
    let currentFontSpy;
    let batchSpy;

    afterEach(() => {
        currentFontSpy?.mockRestore();
        currentFontSpy = null;
        batchSpy?.mockRestore();
        batchSpy = null;
        window.currentFontModel = originalFontModel;
        window.patchSyncEngine = originalPatchSyncEngine;
        window.fontManager = originalFontManager;
        window.glyphCanvas = originalGlyphCanvas;
    });

    function createOutlineEditorStationHarness() {
        const fontA = makeFont('Font A');
        const fontB = makeFont('Font B');
        const openedFontA = { fontModel: fontA };
        const openedFontB = { fontModel: fontB };
        let currentOpenedFont = openedFontA;

        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockImplementation(() => currentOpenedFont);

        const bridge = {
            applyLocalGeneratedYjsUpdate: jest.fn(),
            assertLocalWriteAllowed: jest.fn()
        };

        window.fontManager = fontManager;
        window.currentFontModel = fontA;
        window.patchSyncEngine = bridge;

        const editor = Object.create(OutlineEditor.prototype);
        editor.prepareStructuralOutlineCompile = jest.fn();
        editor.refreshAfterStructuralDrawingEdit = jest
            .fn()
            .mockResolvedValue(undefined);

        return {
            fontA,
            fontB,
            openedFontA,
            openedFontB,
            bridge,
            editor,
            setCurrentOpenedFont(next) {
                currentOpenedFont = next;
            }
        };
    }

    test('OutlineEditor.reinterpolateAllDrawingsForStation aborts cleanly when fontManager.currentFont switches across await', async () => {
        const { openedFontB, bridge, editor, setCurrentOpenedFont } =
            createOutlineEditorStationHarness();

        batchSpy = jest
            .spyOn(fontManager, 'buildWorkerReinterpolateStationDrawingsBatch')
            .mockImplementation(async () => {
                setCurrentOpenedFont(openedFontB);
                return makeStationBatchResult();
            });

        await editor.reinterpolateAllDrawingsForStation('M1');

        expect(bridge.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
        expect(editor.refreshAfterStructuralDrawingEdit).not.toHaveBeenCalled();
    });

    test('OutlineEditor.reinterpolateAllDrawingsForStation aborts cleanly when window.currentFontModel switches across await', async () => {
        const { fontB, bridge, editor } = createOutlineEditorStationHarness();

        batchSpy = jest
            .spyOn(fontManager, 'buildWorkerReinterpolateStationDrawingsBatch')
            .mockImplementation(async () => {
                window.currentFontModel = fontB;
                return makeStationBatchResult();
            });

        await editor.reinterpolateAllDrawingsForStation('M1');

        expect(bridge.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
        expect(editor.refreshAfterStructuralDrawingEdit).not.toHaveBeenCalled();
    });

    test('OutlineEditor.reinterpolateAllDrawingsForStation aborts cleanly when window.patchSyncEngine swaps across await', async () => {
        const { bridge, editor } = createOutlineEditorStationHarness();
        const swappedBridge = {
            applyLocalGeneratedYjsUpdate: jest.fn(),
            assertLocalWriteAllowed: jest.fn()
        };

        batchSpy = jest
            .spyOn(fontManager, 'buildWorkerReinterpolateStationDrawingsBatch')
            .mockImplementation(async () => {
                window.patchSyncEngine = swappedBridge;
                return makeStationBatchResult();
            });

        await editor.reinterpolateAllDrawingsForStation('M1');

        expect(bridge.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
        expect(
            swappedBridge.applyLocalGeneratedYjsUpdate
        ).not.toHaveBeenCalled();
        expect(editor.refreshAfterStructuralDrawingEdit).not.toHaveBeenCalled();
    });

    test('OutlineEditor.reinterpolateAllDrawingsForStation aborts when write lock is revoked across await', async () => {
        const { bridge, editor } = createOutlineEditorStationHarness();
        let readOnly = false;
        bridge.assertLocalWriteAllowed.mockImplementation(() => {
            if (readOnly) {
                throw new Error('Font became read-only');
            }
        });

        batchSpy = jest
            .spyOn(fontManager, 'buildWorkerReinterpolateStationDrawingsBatch')
            .mockImplementation(async () => {
                readOnly = true;
                return makeStationBatchResult();
            });

        await expect(
            editor.reinterpolateAllDrawingsForStation('M1')
        ).rejects.toThrow('Font became read-only');

        expect(bridge.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
        expect(editor.refreshAfterStructuralDrawingEdit).not.toHaveBeenCalled();
    });

    test('Station.reinterpolateDrawings aborts cleanly when font or bridge switches during hydrateAllLocalGlyphs', async () => {
        const fontA = makeFont('Font A');
        const fontB = makeFont('Font B');
        const reinterpolateAllDrawingsForStation = jest.fn();
        const bridgeA = {
            applyLocalGeneratedYjsUpdate: jest.fn(),
            assertLocalWriteAllowed: jest.fn()
        };
        const bridgeB = {
            applyLocalGeneratedYjsUpdate: jest.fn(),
            assertLocalWriteAllowed: jest.fn()
        };

        // Case 1: font switches during hydrateAllLocalGlyphs
        window.currentFontModel = fontA;
        window.patchSyncEngine = bridgeA;
        window.glyphCanvas = {
            outlineEditor: { reinterpolateAllDrawingsForStation }
        };
        window.fontManager = {
            currentFont: { fontModel: fontA },
            hydrateAllLocalGlyphs: jest.fn(async () => {
                window.currentFontModel = fontB;
            }),
            buildWorkerReinterpolateStationDrawingsBatch: jest.fn()
        };

        await fontA.findStation('M1').reinterpolateDrawings();

        expect(reinterpolateAllDrawingsForStation).not.toHaveBeenCalled();
        expect(
            window.fontManager.buildWorkerReinterpolateStationDrawingsBatch
        ).not.toHaveBeenCalled();
        expect(bridgeA.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();

        // Case 2: bridge swaps during hydrateAllLocalGlyphs
        window.currentFontModel = fontA;
        window.patchSyncEngine = bridgeA;
        window.fontManager.hydrateAllLocalGlyphs = jest.fn(async () => {
            window.patchSyncEngine = bridgeB;
        });

        await fontA.findStation('M1').reinterpolateDrawings();

        expect(reinterpolateAllDrawingsForStation).not.toHaveBeenCalled();
        expect(bridgeA.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
        expect(bridgeB.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
    });

    test('Station.reinterpolateDrawings aborts when write lock is revoked during hydrateAllLocalGlyphs', async () => {
        const fontA = makeFont('Font A');
        const reinterpolateAllDrawingsForStation = jest.fn();
        let readOnly = false;
        const bridge = {
            applyLocalGeneratedYjsUpdate: jest.fn(),
            assertLocalWriteAllowed: jest.fn(() => {
                if (readOnly) {
                    throw new Error('Read-only session');
                }
            })
        };

        window.fontManager = fontManager;
        window.currentFontModel = fontA;
        window.patchSyncEngine = bridge;
        window.glyphCanvas = {
            outlineEditor: { reinterpolateAllDrawingsForStation }
        };
        window.fontManager = {
            currentFont: { fontModel: fontA },
            hydrateAllLocalGlyphs: jest.fn(async () => {
                readOnly = true;
            }),
            buildWorkerReinterpolateStationDrawingsBatch: jest.fn()
        };

        await expect(
            fontA.findStation('M1').reinterpolateDrawings()
        ).rejects.toThrow('Read-only session');

        expect(reinterpolateAllDrawingsForStation).not.toHaveBeenCalled();
        expect(bridge.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
    });

    test('Station.reinterpolateDrawings fallback path aborts when font, bridge, or write lock changes during worker batch', async () => {
        const fontA = makeFont('Font A');
        const fontB = makeFont('Font B');
        const bridgeA = {
            applyLocalGeneratedYjsUpdate: jest.fn(),
            assertLocalWriteAllowed: jest.fn()
        };
        const bridgeB = {
            applyLocalGeneratedYjsUpdate: jest.fn(),
            assertLocalWriteAllowed: jest.fn()
        };

        window.glyphCanvas = null;

        // Case 1: font switches during worker batch
        window.currentFontModel = fontA;
        window.patchSyncEngine = bridgeA;
        window.fontManager = {
            currentFont: { fontModel: fontA },
            hydrateAllLocalGlyphs: jest.fn().mockResolvedValue(undefined),
            buildWorkerReinterpolateStationDrawingsBatch: jest.fn(async () => {
                window.currentFontModel = fontB;
                return makeStationBatchResult();
            })
        };

        await fontA.findStation('M1').reinterpolateDrawings();
        expect(bridgeA.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();

        // Case 2: bridge swaps during worker batch
        window.currentFontModel = fontA;
        window.patchSyncEngine = bridgeA;
        window.fontManager.buildWorkerReinterpolateStationDrawingsBatch =
            jest.fn(async () => {
                window.patchSyncEngine = bridgeB;
                return makeStationBatchResult();
            });

        await fontA.findStation('M1').reinterpolateDrawings();
        expect(bridgeA.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
        expect(bridgeB.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();

        // Case 3: write lock revoked during worker batch
        let readOnly = false;
        bridgeA.assertLocalWriteAllowed.mockImplementation(() => {
            if (readOnly) {
                throw new Error('Write lock revoked');
            }
        });
        window.currentFontModel = fontA;
        window.patchSyncEngine = bridgeA;
        window.fontManager.buildWorkerReinterpolateStationDrawingsBatch =
            jest.fn(async () => {
                readOnly = true;
                return makeStationBatchResult();
            });

        await expect(
            fontA.findStation('M1').reinterpolateDrawings()
        ).rejects.toThrow('Write lock revoked');
        expect(bridgeA.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
    });

    test('Font.addStation aborts cleanly when font or bridge switches during hydrateAllLocalGlyphs', async () => {
        const fontA = makeFont('Font A');
        const fontB = makeFont('Font B');
        const markDirtyB = jest.fn();
        const bridgeA = {
            applyLocalGeneratedYjsUpdate: jest.fn(),
            assertLocalWriteAllowed: jest.fn()
        };
        const bridgeB = {
            applyLocalGeneratedYjsUpdate: jest.fn(),
            assertLocalWriteAllowed: jest.fn()
        };
        const newStation = {
            name: { dflt: 'Bold' },
            id: 'M2',
            location: { wght: 700 },
            guides: [],
            metrics: {},
            kerning: new Map()
        };

        // Case 1: font switches during hydrateAllLocalGlyphs (must not fall through to local fallback)
        window.currentFontModel = fontA;
        window.patchSyncEngine = bridgeA;
        window.fontManager = {
            currentFont: { fontModel: fontA, markDirty: jest.fn() },
            hydrateAllLocalGlyphs: jest.fn(async () => {
                window.currentFontModel = fontB;
                window.patchSyncEngine = bridgeB;
                window.fontManager.currentFont = {
                    fontModel: fontB,
                    markDirty: markDirtyB
                };
            }),
            buildWorkerAddStationWithInterpolatedDrawingsBatch: jest.fn()
        };

        const addedOnFontSwitch = await fontA.addStation(newStation);

        expect(addedOnFontSwitch).toBeNull();
        expect(fontA.stations).toHaveLength(2);
        expect(fontB.stations).toHaveLength(2);
        expect(markDirtyB).not.toHaveBeenCalled();
        expect(
            window.fontManager
                .buildWorkerAddStationWithInterpolatedDrawingsBatch
        ).not.toHaveBeenCalled();
        expect(bridgeA.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
        expect(bridgeB.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();

        // Case 2: bridge swaps during hydrateAllLocalGlyphs
        window.currentFontModel = fontA;
        window.patchSyncEngine = bridgeA;
        window.fontManager.currentFont = {
            fontModel: fontA,
            markDirty: jest.fn()
        };
        window.fontManager.hydrateAllLocalGlyphs = jest.fn(async () => {
            window.patchSyncEngine = bridgeB;
        });

        const addedOnBridgeSwap = await fontA.addStation(newStation);

        expect(addedOnBridgeSwap).toBeNull();
        expect(fontA.stations).toHaveLength(2);
        expect(
            window.fontManager
                .buildWorkerAddStationWithInterpolatedDrawingsBatch
        ).not.toHaveBeenCalled();
        expect(bridgeA.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
        expect(bridgeB.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
    });

    test('Font.addStation aborts when write access is revoked before or during hydrateAllLocalGlyphs', async () => {
        const fontA = makeFont('Font A');
        let readOnly = true;
        const bridge = {
            applyLocalGeneratedYjsUpdate: jest.fn(),
            assertLocalWriteAllowed: jest.fn(() => {
                if (readOnly) {
                    throw new Error('Read-only session');
                }
            })
        };
        const newStation = {
            name: { dflt: 'Bold' },
            id: 'M2',
            location: { wght: 700 },
            guides: [],
            metrics: {},
            kerning: new Map()
        };

        window.fontManager = fontManager;
        window.currentFontModel = fontA;
        window.patchSyncEngine = bridge;
        window.fontManager = {
            currentFont: { fontModel: fontA, markDirty: jest.fn() },
            hydrateAllLocalGlyphs: jest.fn(async () => {
                readOnly = true;
            }),
            buildWorkerAddStationWithInterpolatedDrawingsBatch: jest.fn()
        };

        // Revoked before hydrateAllLocalGlyphs
        await expect(fontA.addStation(newStation)).rejects.toThrow(
            'Read-only session'
        );
        expect(bridge.assertLocalWriteAllowed).toHaveBeenCalledWith(
            'edit “Add station”'
        );
        expect(window.fontManager.hydrateAllLocalGlyphs).not.toHaveBeenCalled();
        expect(fontA.stations).toHaveLength(2);

        // Revoked during hydrateAllLocalGlyphs
        readOnly = false;
        await expect(fontA.addStation(newStation)).rejects.toThrow(
            'Read-only session'
        );
        expect(window.fontManager.hydrateAllLocalGlyphs).toHaveBeenCalledTimes(
            1
        );
        expect(fontA.stations).toHaveLength(2);
        expect(
            window.fontManager
                .buildWorkerAddStationWithInterpolatedDrawingsBatch
        ).not.toHaveBeenCalled();
        expect(bridge.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
    });

    test('Font.removeStationsByIds aborts cleanly when font or bridge switches during hydrateAllLocalGlyphs', async () => {
        const fontA = makeFont('Font A');
        const fontB = makeFont('Font B');
        const markDirtyB = jest.fn();
        const bridgeA = {
            applyLocalGeneratedYjsUpdate: jest.fn(),
            assertLocalWriteAllowed: jest.fn()
        };
        const bridgeB = {
            applyLocalGeneratedYjsUpdate: jest.fn(),
            assertLocalWriteAllowed: jest.fn()
        };

        // Case 1: font switches during hydrateAllLocalGlyphs (must not fall through to local fallback)
        window.currentFontModel = fontA;
        window.patchSyncEngine = bridgeA;
        window.fontManager = {
            currentFont: { fontModel: fontA, markDirty: jest.fn() },
            hydrateAllLocalGlyphs: jest.fn(async () => {
                window.currentFontModel = fontB;
                window.patchSyncEngine = bridgeB;
                window.fontManager.currentFont = {
                    fontModel: fontB,
                    markDirty: markDirtyB
                };
            }),
            buildWorkerRemoveStationsBatch: jest.fn()
        };

        const removedOnFontSwitch = await fontA.removeStationsByIds(['M1']);

        expect(removedOnFontSwitch).toBe(false);
        expect(fontA.stations).toHaveLength(2);
        expect(fontB.stations).toHaveLength(2);
        expect(markDirtyB).not.toHaveBeenCalled();
        expect(
            window.fontManager.buildWorkerRemoveStationsBatch
        ).not.toHaveBeenCalled();
        expect(bridgeA.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
        expect(bridgeB.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();

        // Case 2: bridge swaps during hydrateAllLocalGlyphs
        window.currentFontModel = fontA;
        window.patchSyncEngine = bridgeA;
        window.fontManager.currentFont = {
            fontModel: fontA,
            markDirty: jest.fn()
        };
        window.fontManager.hydrateAllLocalGlyphs = jest.fn(async () => {
            window.patchSyncEngine = bridgeB;
        });

        const removedOnBridgeSwap = await fontA.removeStationsByIds(['M1']);

        expect(removedOnBridgeSwap).toBe(false);
        expect(fontA.stations).toHaveLength(2);
        expect(
            window.fontManager.buildWorkerRemoveStationsBatch
        ).not.toHaveBeenCalled();
        expect(bridgeA.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
        expect(bridgeB.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
    });

    test('Font.removeStationsByIds aborts when write access is revoked before or during hydrateAllLocalGlyphs', async () => {
        const fontA = makeFont('Font A');
        let readOnly = true;
        const bridge = {
            applyLocalGeneratedYjsUpdate: jest.fn(),
            assertLocalWriteAllowed: jest.fn(() => {
                if (readOnly) {
                    throw new Error('Read-only session');
                }
            })
        };

        window.fontManager = fontManager;
        window.currentFontModel = fontA;
        window.patchSyncEngine = bridge;
        window.fontManager = {
            currentFont: { fontModel: fontA, markDirty: jest.fn() },
            hydrateAllLocalGlyphs: jest.fn(async () => {
                readOnly = true;
            }),
            buildWorkerRemoveStationsBatch: jest.fn()
        };

        // Revoked before hydrateAllLocalGlyphs
        await expect(fontA.removeStationsByIds(['M1'])).rejects.toThrow(
            'Read-only session'
        );
        expect(bridge.assertLocalWriteAllowed).toHaveBeenCalledWith(
            'edit “Remove station”'
        );
        expect(window.fontManager.hydrateAllLocalGlyphs).not.toHaveBeenCalled();
        expect(fontA.stations).toHaveLength(2);

        // Revoked during hydrateAllLocalGlyphs
        readOnly = false;
        await expect(fontA.removeStationsByIds(['M1'])).rejects.toThrow(
            'Read-only session'
        );
        expect(window.fontManager.hydrateAllLocalGlyphs).toHaveBeenCalledTimes(
            1
        );
        expect(fontA.stations).toHaveLength(2);
        expect(
            window.fontManager.buildWorkerRemoveStationsBatch
        ).not.toHaveBeenCalled();
        expect(bridge.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
    });
});
