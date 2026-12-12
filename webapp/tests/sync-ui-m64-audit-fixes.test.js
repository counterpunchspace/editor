/**
 * @jest-environment jsdom
 *
 * Cycle 64 Sync, Model & UI Audit Fixes:
 *  - SY-1 (P0): reinterpolateDrawingByIdOrThrow aborts transaction and restores
 *               original drawing inside withSuppressedModelRecording on failure
 *               (no empty-layer commit to Y.Doc); read-only fonts leave
 *               drawings untouched in both reinterpolateDrawingById and
 *               deleteDrawingById.
 *  - SY-2 (P1): rebasePythonExecutionBaseline parses real change-log.ts paths
 *               (colon/dot format + 'font') while keeping leading-'/' support.
 *  - SY-3 (P1): OutlineEditor withSuppressedModelRecording mutators and
 *               _syncCurrentGlyphToYDoc preflight assertLocalWriteAllowed so
 *               read-only fonts abort before mutating currentFontModel or
 *               canvas drawingData.
 */

const { Font } = require('../js/babelfont-model');
const {
    PatchSyncEngine,
    ReadOnlyFontError
} = require('../js/patch-sync-engine');
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');
const {
    rebasePythonExecutionBaseline
} = require('../js/python-execution-baseline');
const fontManagerModule = require('../js/font-manager');
const fontManager = fontManagerModule.default ?? fontManagerModule.fontManager;
const fontInterpolationModule = require('../js/font-interpolation');
const fontInterpolation =
    fontInterpolationModule.default ??
    fontInterpolationModule.fontInterpolation;
const editRefusalNotice = require('../js/glyph-canvas/edit-refusal-notice');

function makeTwoMasterFontData() {
    return {
        upm: 1000,
        axes: [
            {
                id: 'axis-wght',
                tag: 'wght',
                name: { en: 'Weight' },
                min: 400,
                default: 400,
                max: 700
            }
        ],
        masters: [
            {
                id: 'M1',
                name: { en: 'Regular' },
                location: { wght: 400 },
                kerning: {},
                metrics: {}
            },
            {
                id: 'M2',
                name: { en: 'Bold' },
                location: { wght: 700 },
                kerning: {},
                metrics: {}
            }
        ],
        first_kern_groups: {},
        second_kern_groups: {},
        glyphOrder: ['A'],
        glyphs: [
            {
                id: 'g-A',
                name: 'A',
                codepoints: [65],
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 600,
                        shapes: [
                            {
                                closed: true,
                                nodes: [
                                    { id: 'n0', x: 0, y: 0, nodetype: 'Line' },
                                    {
                                        id: 'n1',
                                        x: 200,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n2',
                                        x: 200,
                                        y: 500,
                                        nodetype: 'Line'
                                    },
                                    { id: 'n3', x: 0, y: 500, nodetype: 'Line' }
                                ]
                            },
                            {
                                closed: true,
                                nodes: [
                                    {
                                        id: 'n4',
                                        x: 50,
                                        y: 50,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n5',
                                        x: 150,
                                        y: 50,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n6',
                                        x: 150,
                                        y: 450,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n7',
                                        x: 50,
                                        y: 450,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ],
                        anchors: [{ name: 'top', x: 100, y: 520 }]
                    },
                    {
                        id: 'M2',
                        master: { type: 'DefaultForMaster', master: 'M2' },
                        width: 640,
                        shapes: [
                            {
                                id: 'p-1',
                                closed: true,
                                nodes: [
                                    { id: 'n0', x: 0, y: 0, nodetype: 'Line' },
                                    {
                                        id: 'n1',
                                        x: 240,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n2',
                                        x: 240,
                                        y: 500,
                                        nodetype: 'Line'
                                    },
                                    { id: 'n3', x: 0, y: 500, nodetype: 'Line' }
                                ]
                            },
                            {
                                id: 'p-2',
                                closed: true,
                                nodes: [
                                    {
                                        id: 'n4',
                                        x: 60,
                                        y: 50,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n5',
                                        x: 180,
                                        y: 50,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n6',
                                        x: 180,
                                        y: 450,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n7',
                                        x: 60,
                                        y: 450,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ],
                        anchors: [{ name: 'top', x: 120, y: 520 }]
                    }
                ]
            }
        ]
    };
}

function makeStubOutlineEditor(font) {
    const editor = Object.create(OutlineEditor.prototype);
    const glyph = font.findGlyph('A');
    const drawingM1 = glyph.findDrawingById('M1');
    editor.selectedDrawingId = 'M1';
    editor.drawingData = JSON.parse(JSON.stringify(drawingM1.toJSON()));
    editor.renderVerticalMetrics = null;
    editor.selectedPoints = [];
    editor.selectedComponents = [];
    editor.selectedAnchors = [];
    editor.selectedGuideHandle = null;
    editor.activePathDrawingSession = null;
    editor.glyphCanvas = {
        getCurrentGlyphName: () => 'A',
        updatePropertyPanel: jest.fn(),
        render: jest.fn()
    };
    editor.getCurrentGlyphModel = () => glyph;
    editor.getCurrentDrawingModel = () => glyph.findDrawingById('M1');
    editor.getCurrentDrawingId = () => 'M1';
    editor.getCurrentDrawingDataFromStack = () => editor.drawingData;
    editor.getDrawingListGlyphName = () => 'A';
    editor.getAuthoringGlyphName = (name) => name;
    editor.getGlyphViewByName = () => glyph;
    editor.getFeatureVariationDrawingIdsForGlyphName = () => null;
    editor.getUserspaceLocationForDrawing = () => ({ wght: 400 });
    editor.getDesignspaceLocationForDrawing = () => ({ wght: 400 });
    editor.getCommittedCompileMetadata = (source) => ({
        editSource: source,
        changeSource: source,
        editType: null
    });
    editor.prepareCommittedStructuralOutlineChange = jest.fn(() => false);
    editor.refreshAfterStructuralDrawingEdit = jest.fn(async () => {});
    editor.refreshSelectedDrawingWithoutAnimation = jest.fn(async () => {});
    editor.selectDrawing = jest.fn(async () => {});
    editor.selectInterpolatedUserspaceLocation = jest.fn(async () => {});
    editor.clearAllSelections = jest.fn();
    editor.updateDrawingSelection = jest.fn();
    editor.performHitDetection = jest.fn();
    editor.remapSelectionAfterShapeMove = jest.fn();
    editor.syncCurrentExactDrawingDataFromModel = jest.fn(() => {
        const cur = glyph.findDrawingById('M1');
        if (cur) {
            editor.drawingData = JSON.parse(JSON.stringify(cur.toJSON()));
        }
    });
    editor.syncCurrentContourDataFromModel = jest.fn();
    editor.queueStructuralOutlineCompileFromModel = jest.fn();
    editor.getCurrentGlyphStructuralDrawingTargets = () => [
        { glyphName: 'A', layerId: 'M1' },
        { glyphName: 'A', layerId: 'M2' }
    ];
    editor.getSyncTransactionBridge = () => window.patchSyncEngine;
    return editor;
}

describe('Cycle 64 Sync, Model & UI Audit Fixes', () => {
    const savedPatchSyncEngine = window.patchSyncEngine;
    const savedCurrentFontModel = window.currentFontModel;

    beforeEach(() => {
        editRefusalNotice.resetReadOnlyRefusalNoticesForTests();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        window.patchSyncEngine = savedPatchSyncEngine;
        window.currentFontModel = savedCurrentFontModel;
    });

    function mockCurrentFont(fontObj) {
        jest.spyOn(fontManager, 'currentFont', 'get').mockReturnValue(fontObj);
    }

    describe('SY-1 (P0): reinterpolateDrawingByIdOrThrow & deleteDrawingById transaction/rollback & read-only guards', () => {
        test('writable font: failed interpolateGlyph aborts transaction and preserves original drawing shapes/anchors in Y.Doc and model', async () => {
            const raw = makeTwoMasterFontData();
            const font = new Font(raw);
            const engine = new PatchSyncEngine();
            engine.initFromJson(raw);

            window.patchSyncEngine = engine;
            window.currentFontModel = font;
            mockCurrentFont({
                fontModel: font,
                babelfontData: raw,
                markDirty: jest.fn(),
                requestRecompileWithoutDataChange: jest.fn()
            });

            const editor = makeStubOutlineEditor(font);
            const beforeM1Json = JSON.parse(
                JSON.stringify(
                    font.findGlyph('A').findDrawingById('M1').toJSON()
                )
            );
            const beforeYdocM1 = engine
                .captureYDocFontJson()
                .glyphs.find((g) => g.name === 'A')
                .layers.find((l) => l.id === 'M1');
            // Exercise the JS fallback path where removeDrawingById ran before addDrawing
            engine.applyLocalGeneratedYjsUpdate = undefined;
            const beforeHistoryLen = engine.getChangeLog().length;
            // Exercise the JS fallback path (lines 10143–10294)
            engine.applyLocalGeneratedYjsUpdate = undefined;

            jest.spyOn(fontInterpolation, 'interpolateGlyph').mockRejectedValue(
                new Error('Masters are incompatible')
            );
            jest.spyOn(
                editRefusalNotice,
                'reportRefusedEdit'
            ).mockImplementation(() => {});

            const result = await editor.reinterpolateDrawingById('M1', {
                glyphName: 'A'
            });
            expect(result).toBeNull();

            // Model still has the original M1 shapes and anchors intact
            const afterModelM1 = font.findGlyph('A').findDrawingById('M1');
            expect(afterModelM1).toBeTruthy();
            expect(
                afterModelM1
                    .toJSON()
                    .shapes.map(({ closed, nodes }) => ({ closed, nodes }))
            ).toEqual(
                beforeM1Json.shapes.map(({ closed, nodes }) => ({
                    closed,
                    nodes
                }))
            );
            expect(afterModelM1.toJSON().anchors).toEqual(beforeM1Json.anchors);

            // Y.Doc must NOT have been overwritten with an empty layer, and no
            // spurious 'Reinterpolate drawing' history entry may be committed.
            const ydocJson = engine.captureYDocFontJson();
            const ydocGlyphA = ydocJson.glyphs.find((g) => g.name === 'A');
            const ydocM1 = ydocGlyphA.layers.find((l) => l.id === 'M1');
            expect(ydocM1).toBeTruthy();
            expect(ydocM1).toEqual(beforeYdocM1);
            expect(engine.getChangeLog().length).toBe(beforeHistoryLen);
        });

        test('read-only font: reinterpolateDrawingById leaves drawing untouched in memory', async () => {
            const raw = makeTwoMasterFontData();
            const font = new Font(raw);
            const engine = new PatchSyncEngine();
            engine.initFromJson(raw);
            engine.setReadOnly('This cloud font is read-only.');

            window.patchSyncEngine = engine;
            window.currentFontModel = font;
            mockCurrentFont({
                fontModel: font,
                babelfontData: raw,
                markDirty: jest.fn(),
                requestRecompileWithoutDataChange: jest.fn()
            });

            const editor = makeStubOutlineEditor(font);
            const beforeM1Json = JSON.parse(
                JSON.stringify(
                    font.findGlyph('A').findDrawingById('M1').toJSON()
                )
            );
            const beforeYdocM1 = engine
                .captureYDocFontJson()
                .glyphs.find((g) => g.name === 'A')
                .layers.find((l) => l.id === 'M1');
            // Exercise the JS fallback path where removeDrawingById ran before addDrawing
            engine.applyLocalGeneratedYjsUpdate = undefined;
            const interpolateSpy = jest
                .spyOn(fontInterpolation, 'interpolateGlyph')
                .mockResolvedValue(beforeM1Json);
            const reportSpy = jest
                .spyOn(editRefusalNotice, 'reportRefusedEdit')
                .mockImplementation(() => {});

            const result = await editor.reinterpolateDrawingById('M1', {
                glyphName: 'A'
            });
            expect(result).toBeNull();
            expect(reportSpy).toHaveBeenCalledTimes(1);
            expect(reportSpy.mock.calls[0][0]).toBeInstanceOf(
                ReadOnlyFontError
            );
            expect(interpolateSpy).not.toHaveBeenCalled();

            // Original drawing must still exist in memory with all shapes intact
            const afterModelM1 = font.findGlyph('A').findDrawingById('M1');
            expect(afterModelM1).toBeTruthy();
            expect(afterModelM1.toJSON().shapes).toEqual(beforeM1Json.shapes);
        });

        test('read-only font: deleteDrawingById refuses before removing drawing from model or clearing selection', async () => {
            const raw = makeTwoMasterFontData();
            const font = new Font(raw);
            const engine = new PatchSyncEngine();
            engine.initFromJson(raw);
            engine.setReadOnly('This cloud font is read-only.');

            window.patchSyncEngine = engine;
            window.currentFontModel = font;
            mockCurrentFont({
                fontModel: font,
                babelfontData: raw,
                markDirty: jest.fn(),
                requestRecompileWithoutDataChange: jest.fn()
            });

            const editor = makeStubOutlineEditor(font);
            const reportSpy = jest
                .spyOn(editRefusalNotice, 'reportRefusedEdit')
                .mockImplementation(() => {});

            const deleted = await editor.deleteDrawingById('M1', {
                glyphName: 'A'
            });
            expect(deleted).toBe(false);
            expect(reportSpy).toHaveBeenCalledTimes(1);
            expect(reportSpy.mock.calls[0][0]).toBeInstanceOf(
                ReadOnlyFontError
            );
            expect(font.findGlyph('A').findDrawingById('M1')).toBeTruthy();
            expect(editor.selectedDrawingId).toBe('M1');
            expect(editor.drawingData).toBeTruthy();
        });
    });

    describe('SY-2 (P1): rebasePythonExecutionBaseline parses real change-log.ts paths', () => {
        test('folds colon-formatted glyph/layer paths, dotted glyph names, master paths, glyph add/delete, and font-wide rebase', () => {
            const before = {
                upm: 1000,
                masters: [{ id: 'M1', kerning: { 'a,b': -10 } }],
                glyphs: [
                    { name: 'a', layers: [{ id: 'M1', width: 500 }] },
                    { name: 'a.ss01', layers: [{ id: 'M1', width: 510 }] },
                    { name: 'obsolete', layers: [{ id: 'M1', width: 400 }] }
                ]
            };
            const live = {
                upm: 1000,
                masters: [{ id: 'M1', kerning: { 'a,b': -45 } }],
                glyphs: [
                    { name: 'a', layers: [{ id: 'M1', width: 620 }] },
                    { name: 'a.ss01', layers: [{ id: 'M1', width: 630 }] },
                    { name: 'added', layers: [{ id: 'M1', width: 700 }] }
                ]
            };

            const rebased = JSON.parse(
                rebasePythonExecutionBaseline(JSON.stringify(before), live, [
                    'glyphs.a:layers.M1:width',
                    'glyphs.a.ss01:layers.M1:width',
                    'masters.M1.kerning',
                    'glyphs.obsolete:',
                    'glyphs.added:'
                ])
            );

            expect(
                rebased.glyphs.find((g) => g.name === 'a').layers[0].width
            ).toBe(620);
            expect(
                rebased.glyphs.find((g) => g.name === 'a.ss01').layers[0].width
            ).toBe(630);
            expect(rebased.masters[0].kerning).toEqual({ 'a,b': -45 });
            expect(
                rebased.glyphs.find((g) => g.name === 'obsolete')
            ).toBeUndefined();
            expect(
                rebased.glyphs.find((g) => g.name === 'added').layers[0].width
            ).toBe(700);
        });

        test("folds font-wide 'font' path into full rebase while preserving leading-'/' compatibility", () => {
            const before = { upm: 1000, glyphs: [] };
            const live = { upm: 2048, glyphs: [{ name: 'x', layers: [] }] };

            expect(
                JSON.parse(
                    rebasePythonExecutionBaseline(
                        JSON.stringify(before),
                        live,
                        ['font']
                    )
                )
            ).toEqual(live);

            const slashBefore = {
                glyphs: [{ name: 'a', layers: [{ id: 'M1', width: 500 }] }]
            };
            const slashLive = {
                glyphs: [{ name: 'a', layers: [{ id: 'M1', width: 640 }] }]
            };
            const slashNext = JSON.parse(
                rebasePythonExecutionBaseline(
                    JSON.stringify(slashBefore),
                    slashLive,
                    ['/glyphs/a/layers/M1/width']
                )
            );
            expect(slashNext.glyphs[0].layers[0].width).toBe(640);
        });
    });

    describe('SY-3 (P1): OutlineEditor withSuppressedModelRecording mutators refuse before mutating read-only fonts', () => {
        test('reorderSelectedShapes leaves active and linked drawings untouched on read-only font', () => {
            const raw = makeTwoMasterFontData();
            const font = new Font(raw);
            const engine = new PatchSyncEngine();
            engine.initFromJson(raw);
            engine.setReadOnly('This cloud font is read-only.');

            window.patchSyncEngine = engine;
            window.currentFontModel = font;
            mockCurrentFont({ fontModel: font, babelfontData: raw });

            const editor = makeStubOutlineEditor(font);
            editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
            editor.canReorderSelectedShapes = () => true;
            const reportSpy = jest
                .spyOn(editRefusalNotice, 'reportRefusedEdit')
                .mockImplementation(() => {});

            const beforeM1FirstX = font
                .findGlyph('A')
                .findDrawingById('M1')
                .toJSON()
                .shapes.map((s) => s.nodes[0].x);
            const beforeM2FirstX = font
                .findGlyph('A')
                .findDrawingById('M2')
                .toJSON()
                .shapes.map((s) => s.nodes[0].x);

            const moved = editor.moveSelectedShapes('forward');
            expect(moved).toBe(false);
            expect(reportSpy).toHaveBeenCalledTimes(1);
            expect(reportSpy.mock.calls[0][0]).toBeInstanceOf(
                ReadOnlyFontError
            );
            expect(
                font
                    .findGlyph('A')
                    .findDrawingById('M1')
                    .toJSON()
                    .shapes.map((s) => s.nodes[0].x)
            ).toEqual(beforeM1FirstX);
            expect(
                font
                    .findGlyph('A')
                    .findDrawingById('M2')
                    .toJSON()
                    .shapes.map((s) => s.nodes[0].x)
            ).toEqual(beforeM2FirstX);
        });

        test('deleteSelectedNodes leaves active and linked drawings untouched on read-only font', async () => {
            const raw = makeTwoMasterFontData();
            const font = new Font(raw);
            const engine = new PatchSyncEngine();
            engine.initFromJson(raw);
            engine.setReadOnly('This cloud font is read-only.');

            window.patchSyncEngine = engine;
            window.currentFontModel = font;
            mockCurrentFont({ fontModel: font, babelfontData: raw });

            const editor = makeStubOutlineEditor(font);
            editor.selectedPoints = [
                { contourIndex: 0, nodeIndex: 0 },
                { contourIndex: 0, nodeIndex: 1 },
                { contourIndex: 0, nodeIndex: 2 },
                { contourIndex: 0, nodeIndex: 3 }
            ];
            const reportSpy = jest
                .spyOn(editRefusalNotice, 'reportRefusedEdit')
                .mockImplementation(() => {});

            await editor.deleteSelectedNodes();
            expect(reportSpy).toHaveBeenCalledTimes(1);
            expect(reportSpy.mock.calls[0][0]).toBeInstanceOf(
                ReadOnlyFontError
            );
            expect(
                font.findGlyph('A').findDrawingById('M1').toJSON().shapes
            ).toHaveLength(2);
            expect(
                font.findGlyph('A').findDrawingById('M2').toJSON().shapes
            ).toHaveLength(2);
        });

        test('_syncCurrentGlyphToYDoc throws ReadOnlyFontError before mutating directModelDrawing in memory', () => {
            const raw = makeTwoMasterFontData();
            const font = new Font(raw);
            const engine = new PatchSyncEngine();
            engine.initFromJson(raw);
            engine.setReadOnly('This cloud font is read-only.');

            window.patchSyncEngine = engine;
            window.currentFontModel = font;
            mockCurrentFont({ fontModel: font, babelfontData: raw });

            const editor = makeStubOutlineEditor(font);
            // Simulate a local canvas edit in drawingData that hasn't been synced to model yet
            editor.drawingData.width = 999;

            expect(() => {
                editor._syncCurrentGlyphToYDoc(
                    'Drag point',
                    undefined,
                    undefined,
                    null,
                    {
                        changedDrawingTargets: [
                            { glyphName: 'A', layerId: 'M1' }
                        ],
                        workerReplayTargets: [{ glyphName: 'A', layerId: 'M1' }]
                    },
                    {
                        editSource: 'drag',
                        changeSource: 'drag-outline',
                        editType: null
                    }
                );
            }).toThrow(ReadOnlyFontError);

            // directModelDrawing must still have original width 600, NOT 999
            expect(font.findGlyph('A').findDrawingById('M1').width).toBe(600);
        });
    });

    describe('PM-292: Font._allKnownGlyphNames() & Font.renameGlyphs() glyphOrder freshness', () => {
        test('_allKnownGlyphNames uses bridge.listLiveCatalogGlyphNames when window.currentFontModel is a rebuilt wrapper sharing the same _data', () => {
            const baseData = makeTwoMasterFontData();
            baseData.glyphs[0].id = 'id-a';
            const raw = {
                ...baseData,
                glyphOrder: ['A'],
                glyphCatalog: {
                    'id-a': { glyphId: 'id-a', name: 'A', deleted: false }
                }
            };
            const staleWrapper = Font.fromData(raw);
            const rebuiltWrapper = Font.fromData(staleWrapper.getRustDocView());
            expect(staleWrapper).not.toBe(rebuiltWrapper);
            expect(staleWrapper.docHandle).toBe(rebuiltWrapper.docHandle);

            const engine = new PatchSyncEngine('pm292-stale-wrapper');
            engine.initFromJson(staleWrapper.getRustDocView());
            window.patchSyncEngine = engine;
            window.currentFontModel = rebuiltWrapper;

            // Simulate rename A -> A.tmp committed to bridge & glyphs, while
            // raw.glyphCatalog still holds stale pre-projection 'A'.
            staleWrapper.renameGlyphs(new Map([['A', 'A.tmp']]));
            expect(staleWrapper.findGlyph('A.tmp')).toBeTruthy();
            expect(staleWrapper.findGlyph('A')).toBeFalsy();

            // Even through the stale pre-onAfterSync wrapper, _allKnownGlyphNames
            // must consult bridge.listLiveCatalogGlyphNames() (which filters out
            // stale catalog 'A' via live font-core glyphOrder), so renaming back
            // A.tmp -> A succeeds instead of throwing `Error: already exists`.
            expect(staleWrapper._allKnownGlyphNames().has('A')).toBe(false);
            expect(() => {
                staleWrapper.renameGlyphs(new Map([['A.tmp', 'A']]));
            }).not.toThrow();
            expect(staleWrapper.findGlyph('A')).toBeTruthy();
            expect(staleWrapper.findGlyph('A.tmp')).toBeFalsy();
        });

        test('standalone Font.renameGlyphs updates _data.glyphOrder so A -> B -> A does not throw already exists', () => {
            window.patchSyncEngine = null;
            window.changeBridge = null;
            window.currentFontModel = null;

            const raw = {
                ...makeTwoMasterFontData(),
                glyphOrder: ['A', 'B']
            };
            const font = Font.fromData(raw);

            font.renameGlyphs(new Map([['A', 'A.tmp']]));
            expect(font.getRustDocView().glyphOrder).toEqual(['A.tmp', 'B']);
            expect(font._allKnownGlyphNames().has('A')).toBe(false);

            expect(() => {
                font.renameGlyphs(new Map([['A.tmp', 'A']]));
            }).not.toThrow();
            expect(font.getRustDocView().glyphOrder).toEqual(['A', 'B']);
            expect(font.findGlyph('A')).toBeTruthy();
            expect(font.findGlyph('A.tmp')).toBeFalsy();
        });
    });
});
