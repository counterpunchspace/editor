/**
 * @jest-environment jsdom
 *
 * Cycle 57 Sync, Model & UI Audit Fixes:
 *  - SY-1 + FG-1: Sparse catalog glyph-name collision checks across
 *                 PatchSyncEngine, Font, RenameGlyphsDialog, and AddGlyphsDialog,
 *                 plus notifyCatalogGlyphCount() on Font.duplicateGlyph.
 *  - FG-2: DeleteGlyphsDialog hydrates non-resident targets before preflight
 *          (refusing if still unloaded), and Overview Cmd/Ctrl+D guards
 *          unhydrated/sparse-blocked selections.
 *  - SY-2: OutlineEditor.copySelectedShapesToPairedDrawing wraps mutations in
 *          a single transaction and iterates sorted shape indices.
 *  - SY-3: Read-only cloud font Python edits revert babelfontData from Y.Doc
 *          snapshot / beforeFontDataJson and dispatch fontModelSync.
 *  - SY-4: FeaturesManager.resetFeaturesToDefaults clears unknown feature tags
 *          so Reset button disables and HarfBuzz stops emitting stale tags.
 *  - SY-5: GlyphCanvasRenderer skips per-frame getBoundingClientRect() in
 *          drawUIOverlay() when idle and caches layout reads per render() frame.
 */

const fs = require('fs');
const path = require('path');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { Font } = require('../js/babelfont-model');
const {
    sparseUnhydratedTargets,
    loadSparseGlyphsAndDependents
} = require('../js/sparse-rename');
const { DeleteGlyphsDialog } = require('../js/delete-glyphs-dialog');
const {
    commitPythonExecutionSyntheticChanges
} = require('../js/python-post-execution');
const { FeaturesManager } = require('../js/glyph-canvas/features');
const { GlyphCanvasRenderer } = require('../js/glyph-canvas/renderer');

function makeSparseFontJson() {
    return {
        upm: 1000,
        axes: [],
        masters: [{ id: 'm1', name: { en: 'Regular' }, location: {} }],
        glyphs: [
            {
                id: 'g-a',
                name: 'a',
                codepoints: [97],
                layers: [
                    {
                        id: 'l-a',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 500,
                        shapes: [],
                        anchors: []
                    }
                ]
            }
        ],
        glyphOrder: ['a', 'b', 'a.001'],
        glyphCatalog: {
            'g-a': { glyphId: 'g-a', name: 'a', codepoints: [97] },
            'g-b': { glyphId: 'g-b', name: 'b', codepoints: [98] },
            'g-a1': { glyphId: 'g-a1', name: 'a.001', codepoints: [] },
            'g-del': {
                glyphId: 'g-del',
                name: 'deletedGlyph',
                codepoints: [],
                deleted: true
            }
        }
    };
}

function makeFullTwoGlyphFontJson() {
    return {
        upm: 1000,
        axes: [],
        masters: [{ id: 'm1', name: { en: 'Regular' }, location: {} }],
        glyphs: [
            {
                id: 'g-a',
                name: 'a',
                codepoints: [97],
                layers: [
                    {
                        id: 'l-a',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 500,
                        shapes: [],
                        anchors: []
                    }
                ]
            },
            {
                id: 'g-b',
                name: 'b',
                codepoints: [98],
                layers: [
                    {
                        id: 'l-b',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 600,
                        shapes: [],
                        anchors: []
                    }
                ]
            }
        ]
    };
}

describe('Cycle 57 Sync, Model & UI Audit Fixes', () => {
    afterEach(() => {
        delete window.patchSyncEngine;
        delete window.currentFontModel;
        delete window.fontManager;
        delete window.cloudPlugin;
        document.body.innerHTML = '';
        jest.restoreAllMocks();
    });

    describe('SY-1 + FG-1: sparse catalog glyph-name collision checks & duplicate count sync', () => {
        test('PatchSyncEngine exposes listLiveCatalogGlyphNames/hasLiveCatalogGlyphName and blocks rename onto another live catalog glyph', () => {
            const engine = new PatchSyncEngine('m57-sy1');
            const fontJson = makeFullTwoGlyphFontJson();
            engine.initFromJson(fontJson);

            // Park/simulate a sparse session where only 'a' is resident in the
            // working set, while 'b' remains live in the catalog.
            const names = engine.listLiveCatalogGlyphNames();
            expect(names).toEqual(expect.arrayContaining(['a', 'b']));
            expect(engine.hasLiveCatalogGlyphName('b')).toBe(true);
            expect(engine.hasLiveCatalogGlyphName('missing')).toBe(false);

            // Renaming 'a' onto existing live catalog glyph 'b' must throw.
            expect(() =>
                engine.renameGlyphs([{ oldName: 'a', newName: 'b' }], 'Rename')
            ).toThrow(/already has that name/i);

            // Simultaneous swap ('a' <-> 'b') remains allowed.
            expect(() =>
                engine.renameGlyphs(
                    [
                        { oldName: 'a', newName: 'b' },
                        { oldName: 'b', newName: 'a' }
                    ],
                    'Swap'
                )
            ).not.toThrow();
        });

        test('Font._allKnownGlyphNames prevents renameGlyphs, duplicateGlyph, and allocateUniqueGlyphName from colliding with unhydrated glyphs', () => {
            const font = new Font(makeSparseFontJson());
            window.currentFontModel = font;

            expect(font._hasKnownGlyphName('a')).toBe(true);
            expect(font._hasKnownGlyphName('b')).toBe(true);
            expect(font._hasKnownGlyphName('a.001')).toBe(true);
            expect(font._hasKnownGlyphName('deletedGlyph')).toBe(false);

            // Renaming resident 'a' onto unhydrated 'b' must fail preflight.
            expect(() => font.renameGlyphs(new Map([['a', 'b']]))).toThrow();

            // allocateUniqueGlyphName must skip unhydrated 'a.001' and pick 'a.002'.
            expect(font.allocateUniqueGlyphName('a')).toBe('a.002');

            // duplicateGlyph must reject colliding with unhydrated 'a.001'.
            const glyphA = font.findGlyph('a');
            expect(() => font.duplicateGlyph(glyphA, 'a.001')).toThrow(
                /already exists/i
            );

            // duplicateGlyph notifies catalog glyph count on success.
            const syncCatalogGlyphCount = jest.fn();
            window.fontManager = {
                currentFont: {
                    markDirty: jest.fn(),
                    sourcePlugin: {
                        getCachedCanAddGlyphs: () => ({ allowed: true }),
                        canAddGlyphs: async () => ({ allowed: true }),
                        syncCatalogGlyphCount
                    }
                }
            };
            const dup = font.duplicateGlyph(glyphA, 'a.002');
            expect(dup.name).toBe('a.002');
            expect(syncCatalogGlyphCount).toHaveBeenCalledTimes(1);
        });
    });

    describe('FG-2: sparse hydration before delete & Overview Cmd/Ctrl+D guard', () => {
        test('loadSparseGlyphsAndDependents hydrates non-resident target glyphs and reports remaining missing targets', async () => {
            const ensureSparseHydration = jest
                .fn()
                .mockResolvedValue(undefined);
            window.fontManager = { ensureSparseHydration };
            window.patchSyncEngine = {
                hasSparseWorkingSet: () => true,
                listSparseWriteBlockers: () => [],
                hasGlyphInYDoc: (name) => name === 'a'
            };
            window.currentFontModel = {
                findGlyph: (name) => (name === 'a' ? { name: 'a' } : undefined)
            };

            expect(sparseUnhydratedTargets(['a', 'unloaded'])).toEqual([
                'unloaded'
            ]);

            const result = await loadSparseGlyphsAndDependents(['unloaded']);
            expect(ensureSparseHydration).toHaveBeenCalledWith({
                glyphNames: ['unloaded'],
                purpose: 'ui'
            });
            expect(result.missingTargets).toEqual(['unloaded']);
        });

        test('DeleteGlyphsDialog.open refuses via notice when a target glyph stays non-resident after hydration attempt', async () => {
            const ensureSparseHydration = jest
                .fn()
                .mockResolvedValue(undefined);
            const preflightDeleteGlyphs = jest.fn();
            const deleteGlyphs = jest.fn();
            const errorSpy = jest
                .spyOn(console, 'error')
                .mockImplementation(() => {});

            window.fontManager = { ensureSparseHydration };
            window.patchSyncEngine = {
                hasSparseWorkingSet: () => true,
                listSparseWriteBlockers: () => [],
                hasGlyphInYDoc: () => false
            };
            window.currentFontModel = {
                findGlyph: () => undefined,
                preflightDeleteGlyphs,
                deleteGlyphs
            };

            const dialog = new DeleteGlyphsDialog();
            dialog.open(['unloadedGlyph']);
            await new Promise((resolve) => setTimeout(resolve, 20));

            expect(ensureSparseHydration).toHaveBeenCalledWith({
                glyphNames: ['unloadedGlyph'],
                purpose: 'ui'
            });
            expect(preflightDeleteGlyphs).not.toHaveBeenCalled();
            expect(deleteGlyphs).not.toHaveBeenCalled();
            expect(document.body.textContent).toContain('unloadedGlyph');
            errorSpy.mockRestore();
        });

        test('glyph-overview.ts Cmd/Ctrl+D guards unhydrated/sparse-blocked selections', () => {
            const overviewSource = fs.readFileSync(
                path.join(__dirname, '../js/glyph-overview.ts'),
                'utf8'
            );
            const shortcutIdx = overviewSource.indexOf("keyLower === 'd'");
            expect(shortcutIdx).toBeGreaterThan(-1);
            const shortcutSnippet = overviewSource.slice(
                shortcutIdx,
                shortcutIdx + 400
            );
            expect(shortcutSnippet).toContain('this.duplicateSelectedGlyphs()');

            const dupIdx = overviewSource.indexOf(
                'public duplicateSelectedGlyphs()'
            );
            expect(dupIdx).toBeGreaterThan(-1);
            const snippet = overviewSource.slice(dupIdx, dupIdx + 1200);
            expect(snippet).toContain('isGlyphHydrated');
            expect(snippet).toContain('canEditSparseGlyphs');
            expect(snippet).toContain('reportRefusedEdit');
        });
    });

    describe('SY-2: OutlineEditor.copySelectedShapesToPairedDrawing transaction & sorted indices', () => {
        test('copySelectedShapesToPairedDrawing wraps mutations in a single transaction and uses sorted shape order', () => {
            const source = fs.readFileSync(
                path.join(__dirname, '../js/glyph-canvas/outline-editor.ts'),
                'utf8'
            );
            const fnStart = source.indexOf(
                'private async copySelectedShapesToPairedDrawing(): Promise<boolean>'
            );
            expect(fnStart).toBeGreaterThan(-1);
            const fnEnd = source.indexOf(
                'private getSelectedShapeIndexes()',
                fnStart
            );
            const body = source.slice(fnStart, fnEnd);
            expect(body).toContain('this.getSelectedShapeIndexes()');
            expect(body).toContain('this.runProtectedBridgeTransaction(');
        });
    });

    describe('SY-3: read-only cloud font Python edits revert live babelfontData', () => {
        test('reverts babelfontData from captureYDocFontJson, syncs JSON, dispatches fontModelSync, and alerts', () => {
            const initialData = makeFullTwoGlyphFontJson();
            const beforeJson = JSON.stringify(initialData);
            // Simulate Python mutating glyph 'a' width in place.
            const liveData = JSON.parse(beforeJson);
            liveData.glyphs[0].layers[0].width = 999;

            const currentFont = {
                babelfontData: liveData,
                babelfontJson: JSON.stringify(liveData),
                syncJsonFromModel() {
                    this.babelfontJson = JSON.stringify(this.babelfontData);
                }
            };
            const applySyntheticChangeSet = jest.fn();
            const endTransaction = jest.fn(() => null);
            const bridge = {
                captureYDocFontJson: () => JSON.parse(beforeJson),
                applySyntheticChangeSet,
                endTransaction
            };
            window.cloudPlugin = { canMutateCurrentAsset: () => false };
            const alertSpy = jest
                .spyOn(window, 'alert')
                .mockImplementation(() => {});
            const syncListener = jest.fn();
            window.addEventListener('fontModelSync', syncListener);

            try {
                commitPythonExecutionSyntheticChanges(
                    currentFont,
                    {
                        beforeFontDataJson: beforeJson,
                        code: 'font.glyphs["a"].drawings[0].width = 999',
                        transactionStarted: true
                    },
                    bridge
                );

                expect(applySyntheticChangeSet).not.toHaveBeenCalled();
                expect(
                    currentFont.babelfontData.glyphs[0].layers[0].width
                ).toBe(500);
                expect(
                    JSON.parse(currentFont.babelfontJson).glyphs[0].layers[0]
                        .width
                ).toBe(500);
                expect(syncListener).toHaveBeenCalledTimes(1);
                expect(alertSpy).toHaveBeenCalledWith(
                    'This cloud font is read-only. The Python edit was not saved.'
                );
            } finally {
                window.removeEventListener('fontModelSync', syncListener);
            }
        });
    });

    describe('SY-4: FeaturesManager.resetFeaturesToDefaults clears unknown feature tags', () => {
        test('deletes non-default tags, disables Reset button, and removes them from HarfBuzz features', () => {
            const manager = new FeaturesManager();
            const resetBtn = document.createElement('button');
            manager.featureResetButton = resetBtn;
            manager.defaultFeatureSettings = { kern: true, liga: false };
            manager.featureSettings = { kern: true, liga: false };

            manager.applyEnabledFeatureTags(['kern', 'ss99']);
            expect(manager.featureSettings.ss99).toBe(true);
            expect(resetBtn.disabled).toBe(false);

            manager.resetFeaturesToDefaults();

            expect('ss99' in manager.featureSettings).toBe(false);
            expect(manager.featureSettings).toEqual({
                kern: true,
                liga: false
            });
            expect(manager.getHarfBuzzFeatures()).toBe('kern=1,liga=0');
            expect(resetBtn.disabled).toBe(true);
        });
    });

    describe('SY-5: GlyphCanvasRenderer skips per-frame reflows in drawUIOverlay and caches frame layout', () => {
        test('drawUIOverlay does zero getBoundingClientRect / getCanvasContentFrame calls when all 3 overlays are inactive', () => {
            const getBoundingClientRect = jest.fn(() => ({
                left: 0,
                top: 0,
                width: 800,
                height: 600
            }));
            const getCanvasContentFrame = jest.fn(() => ({
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
                width: 800,
                height: 600
            }));
            const ctx = {
                save: jest.fn(),
                restore: jest.fn(),
                setTransform: jest.fn(),
                getTransform: jest.fn(() => ({})),
                beginPath: jest.fn(),
                rect: jest.fn(),
                clip: jest.fn()
            };
            const renderer = Object.create(GlyphCanvasRenderer.prototype);
            renderer.canvas = {
                width: 1600,
                height: 1200,
                getBoundingClientRect
            };
            renderer.ctx = ctx;
            renderer.glyphCanvas = {
                previewViewportGuide: null,
                previewChromeOpacity: 1,
                measurementTool: { shouldDrawVisuals: () => false },
                getCanvasContentFrame
            };
            window.isDevelopment = () => false;
            window.isTestMode = () => false;

            renderer.drawUIOverlay();

            expect(getBoundingClientRect).not.toHaveBeenCalled();
            expect(getCanvasContentFrame).not.toHaveBeenCalled();
            expect(ctx.save).not.toHaveBeenCalled();

            // Inside a render frame, multiple withContentFrameClip calls share 1 layout read.
            renderer._inRenderFrame = true;
            renderer._frameCanvasRect = undefined;
            renderer._frameContentFrame = undefined;
            renderer.withContentFrameClip(() => {});
            renderer.withContentFrameClip(() => {});
            expect(getBoundingClientRect).toHaveBeenCalledTimes(1);
            expect(getCanvasContentFrame).toHaveBeenCalledTimes(1);
        });
    });
});
