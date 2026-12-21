const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');
const {
    committedEntriesTouchAxes,
    handleCommittedChangeRefresh
} = require('../js/change-bridge-init');
const { Font } = require('../js/babelfont-model');

describe('Cycle 11 Wave 1 App Fixes', () => {
    describe('PM-78: reconcileSelectionAfterModelSync unwinds broken component stacks', () => {
        test('unwinds glyphStack to root when componentIndex no longer references stacked glyphName', async () => {
            const prevFontModel = window.currentFontModel;
            try {
                const aDrawing = { id: 'M1', shapes: [] };
                const compDrawing = {
                    id: 'M1',
                    shapes: [
                        // Component 0 now points to 'b', not 'a'
                        {
                            isComponent: () => true,
                            asComponent: () => ({ reference: 'b' })
                        }
                    ]
                };
                window.currentFontModel = {
                    findGlyph: (name) =>
                        name === 'a'
                            ? {
                                  findDrawingById: (id) =>
                                      id === 'M1' ? aDrawing : null
                              }
                            : null
                };

                const oe = Object.create(OutlineEditor.prototype);
                oe.active = true;
                oe.selectedDrawingId = 'M1';
                oe.isInterpolating = false;
                oe.drawingData = { isInterpolated: false };
                oe._keyboardPreviewCommitState = { kind: 'idle' };
                oe.glyphCanvas = { getCurrentGlyphName: () => 'adieresis' };
                oe.reconcileRootFeatureVariationSelectionAfterModelSync =
                    jest.fn();
                oe.parseGlyphStack = () => [
                    { glyphName: 'adieresis', layerId: 'M1' },
                    { glyphName: 'a', layerId: 'M1', componentIndex: 0 }
                ];
                oe.getCurrentDrawingId = () => 'M1';
                // Target drawing 'a/M1' still exists, so without PM-78 it would return false!
                oe.getCurrentDrawingModel = () => aDrawing;
                oe.getRootDrawingModel = () => compDrawing;
                oe.clearAllSelections = jest.fn();
                oe.buildGlyphStack = jest.fn();
                oe.autoSelectMatchingDrawing = jest.fn(async () => {});

                const reconciled = await oe.reconcileSelectionAfterModelSync({
                    skipRender: true
                });
                expect(reconciled).toBe(true);
                expect(oe.clearAllSelections).toHaveBeenCalledTimes(1);
                expect(oe.buildGlyphStack).toHaveBeenCalledWith(
                    'adieresis',
                    'M1',
                    []
                );
                expect(oe.autoSelectMatchingDrawing).toHaveBeenCalledWith({
                    skipRender: true
                });
            } finally {
                window.currentFontModel = prevFontModel;
            }
        });
    });

    describe('PM-79: committedEntriesTouchAxes unwraps semanticChangeLogEntries & guards undo sync', () => {
        test('committedEntriesTouchAxes detects nested semanticChangeLogEntries axis edits', () => {
            expect(
                committedEntriesTouchAxes([
                    {
                        path: 'glyphs.a.layers.M1.width',
                        semanticChangeLogEntries: [{ path: 'axes.0.default' }]
                    }
                ])
            ).toBe(true);
            expect(
                committedEntriesTouchAxes([
                    { path: 'glyphs.a.layers.M1.width' }
                ])
            ).toBe(false);
        });
    });

    describe('PM-80: glyphOrder reorder triggers syncGlyphs without full overview cache wipe', () => {
        test('syncs glyph list via syncGlyphs and skips full render on glyphOrder reorder', async () => {
            const prevOverview = window.glyphOverviewInstance;
            const prevFm = window.fontManager;
            const prevFontModel = window.currentFontModel;
            const prevGc = window.glyphCanvas;
            const syncGlyphs = jest.fn(async () => {});
            const renderFull = jest.fn(async () => {});
            const refreshChangedGlyphTiles = jest.fn(async () => {});
            try {
                window.glyphOverviewInstance = {
                    syncGlyphs,
                    render: renderFull,
                    refreshChangedGlyphTiles,
                    isVisible: () => true
                };
                window.currentFontModel = {
                    glyphs: [
                        { name: 'b', codepoints: [98] },
                        { name: 'a', codepoints: [97] }
                    ]
                };
                window.fontManager = {
                    currentFont: {
                        fontModel: window.currentFontModel,
                        babelfontData: {}
                    },
                    expandComponentDependents: () => []
                };
                window.glyphCanvas = {
                    currentGlyphName: null,
                    captureIdleViewLock: () => false,
                    reapplyIdleViewLock: jest.fn(),
                    render: jest.fn(),
                    textRunEditor: {
                        getGlyphNames: () => [],
                        shapedGlyphs: []
                    },
                    outlineEditor: { active: false }
                };

                await handleCommittedChangeRefresh(
                    [
                        {
                            path: 'glyphOrder',
                            op: 'replace',
                            compileChangeSource: 'model-edit',
                            compileEditType: null
                        }
                    ],
                    'remote',
                    {
                        requestCompile: jest.fn(async () => {}),
                        awaitWorkerSync: async () => {}
                    }
                );

                expect(syncGlyphs).toHaveBeenCalledTimes(1);
                expect(renderFull).not.toHaveBeenCalled();
            } finally {
                window.glyphOverviewInstance = prevOverview;
                window.fontManager = prevFm;
                window.currentFontModel = prevFontModel;
                window.glyphCanvas = prevGc;
            }
        });
    });

    describe('PM-81: Drawing structural edits use targeted per-glyph reverse component index invalidation', () => {
        test('Drawing.removeShape calls invalidateReverseComponentIndexForGlyphs([glyph.name]) instead of full invalidation', () => {
            const font = new Font({
                upm: 1000,
                masters: [
                    { id: 'M1', name: { dflt: 'Regular' }, location: {} }
                ],
                glyphs: [
                    {
                        name: 'a',
                        layers: [{ id: 'M1', width: 500, shapes: [] }]
                    },
                    {
                        name: 'adieresis',
                        layers: [
                            {
                                id: 'M1',
                                width: 500,
                                shapes: [
                                    {
                                        reference: 'a',
                                        transform: {
                                            translation: [0, 0],
                                            scale: [1, 1],
                                            rotation: 0,
                                            skew: [0, 0]
                                        }
                                    }
                                ]
                            }
                        ]
                    }
                ]
            });
            const targetedSpy = jest.spyOn(
                font,
                'invalidateReverseComponentIndexForGlyphs'
            );
            const fullSpy = jest.spyOn(font, 'invalidateReverseComponentIndex');
            try {
                const drawing = font
                    .findGlyph('adieresis')
                    .findDrawingById('M1');
                drawing.removeShape(0, { skipAutomaticRebuild: true });
                expect(targetedSpy).toHaveBeenCalledWith(['adieresis']);
                expect(fullSpy).not.toHaveBeenCalled();
            } finally {
                targetedSpy.mockRestore();
                fullSpy.mockRestore();
            }
        });
    });
});
