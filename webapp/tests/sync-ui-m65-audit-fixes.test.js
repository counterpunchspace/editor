/**
 * @jest-environment jsdom
 *
 * Cycle 65 Sync, Model & UI Audit Fixes:
 *  - SY-1 (P1): python-ui-sync.ts isCloudFontActive() uses active cloud /
 *               linked-window signals instead of nonexistent
 *               cloudPlugin.isConnected(), so >64-glyph cloud fonts and linked
 *               windows capture beforeFontDataJson for remote baseline rebasing.
 *  - SY-2 (P1): skills/feature-generator-engine.ts regenerate() and
 *               flushPending() write font.features once (capturing true
 *               oldValue for Undo) and leave font.features unchanged on
 *               read-only refusal without firing generatedFeaturesChanged.
 *  - SY-3 (P1): patch-sync-engine.ts recording methods enforce
 *               _assertLocalWriteAllowed() before assertCloudAssetMutable():
 *               non-transactional mutations throw ReadOnlyFontError immediately,
 *               while in-transaction mutations refuse cleanly on endTransaction()
 *               with the transaction label, reset transaction depth, and roll back
 *               model mutations from Y.Doc.
 *  - SY-4 (P1): glyph-canvas/kerning-group-widget.ts ensureGroupsForPairSide()
 *               returns the live recording Proxy after initializing
 *               first_kern_groups / second_kern_groups, so the first kerning
 *               group is recorded in Y.Doc instead of being silently dropped.
 */

const { Font } = require('../js/babelfont-model');
const {
    PatchSyncEngine,
    ReadOnlyFontError
} = require('../js/patch-sync-engine');
const { openPythonEditContext } = require('../js/python-ui-sync');
const {
    featureGeneratorEngine
} = require('../js/skills/feature-generator-engine');
const {
    applyKerningGroupMembership
} = require('../js/glyph-canvas/kerning-group-widget');
const editRefusalNotice = require('../js/glyph-canvas/edit-refusal-notice');

function makeFontData(options = {}) {
    const glyphCount = options.glyphCount ?? 1;
    const glyphs = [];
    const glyphOrder = [];
    for (let i = 0; i < glyphCount; i += 1) {
        const name = i === 0 ? 'A' : `g${i}`;
        glyphOrder.push(name);
        glyphs.push({
            id: `g-${name}`,
            name,
            codepoints: i === 0 ? [65] : [],
            layers: [
                {
                    id: 'M1',
                    master: { type: 'DefaultForMaster', master: 'M1' },
                    width: 600,
                    shapes: []
                }
            ]
        });
    }
    const data = {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'M1',
                name: { en: 'Regular' },
                location: {},
                kerning: {},
                metrics: {}
            }
        ],
        features: {
            classes: {},
            prefixes: {},
            features: [['liga', { code: 'sub f i by fi;' }]]
        },
        glyphOrder,
        glyphs
    };
    if (options.includeKernGroups) {
        data.first_kern_groups = {};
        data.second_kern_groups = {};
    }
    return data;
}

function attachModelAndBridge(fontData) {
    const font = new Font(fontData);
    const bridge = new PatchSyncEngine();
    bridge.initFromJson(fontData);
    window.currentFontModel = font;
    window.patchSyncEngine = bridge;
    return { font, bridge };
}

describe('Cycle 65 Sync, Model & UI Audit Fixes', () => {
    beforeEach(() => {
        delete window.currentFontModel;
        delete window.patchSyncEngine;
        delete window.cloudPlugin;
        delete window.fontManager;
        delete window.windowRole;
        delete window.pythonExecutionHistoryContext;
        editRefusalNotice.resetReadOnlyRefusalNoticesForTests();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        window.patchSyncEngine?.destroy?.();
        delete window.currentFontModel;
        delete window.patchSyncEngine;
        delete window.cloudPlugin;
        delete window.fontManager;
        delete window.windowRole;
        delete window.pythonExecutionHistoryContext;
    });

    describe('SY-1: python-ui-sync isCloudFontActive captures beforeFontDataJson on >64-glyph cloud and linked fonts', () => {
        test('cloud font with >64 glyphs captures beforeFontDataJson when cloudPlugin.activeAssetId is set (no isConnected)', () => {
            const fontData = makeFontData({ glyphCount: 70 });
            const serialized = JSON.stringify(fontData);
            window.cloudPlugin = { activeAssetId: 'asset-cloud-1' };
            window.fontManager = {
                currentFont: {
                    babelfontData: fontData,
                    babelfontJson: serialized,
                    isCloudBacked: () => true,
                    syncJsonFromModel: jest.fn()
                }
            };

            const ctx = openPythonEditContext('pass');
            expect(ctx.beforeFontDataJson).toBe(serialized);
            expect(ctx.beforeCoreJson).toBeNull();
            expect(ctx.beforeGlyphJsonByName).toBeNull();
        });

        test('linked window with >64 glyphs captures beforeFontDataJson even without cloudPlugin.activeAssetId', () => {
            const fontData = makeFontData({ glyphCount: 70 });
            const serialized = JSON.stringify(fontData);
            window.windowRole = { isLinkedWindow: () => true };
            window.fontManager = {
                currentFont: {
                    babelfontData: fontData,
                    babelfontJson: serialized,
                    syncJsonFromModel: jest.fn()
                }
            };

            const ctx = openPythonEditContext('pass');
            expect(ctx.beforeFontDataJson).toBe(serialized);
            expect(ctx.beforeCoreJson).toBeNull();
            expect(ctx.beforeGlyphJsonByName).toBeNull();
        });
    });

    describe('SY-2: FeatureGeneratorEngine regenerate() and flushPending() preserve undo oldValue and read-only integrity', () => {
        test('regenerate() records true pre-regeneration oldValue so undo restores original font.features', async () => {
            const fontData = makeFontData();
            const { font, bridge } = attachModelAndBridge(fontData);
            const originalFeatures = JSON.parse(JSON.stringify(font.features));
            const nextFeatures = {
                classes: {},
                prefixes: {},
                features: [
                    ['liga', { code: 'sub f i by fi;' }],
                    ['ccmp', { code: 'sub a acutecomb by aacute;' }]
                ]
            };

            jest.spyOn(
                featureGeneratorEngine,
                'computeGeneratedFeatures'
            ).mockReturnValue({
                features: nextFeatures,
                changed: true,
                failed: false,
                diagnostics: []
            });

            const events = [];
            const onChanged = () => events.push('changed');
            window.addEventListener('generatedFeaturesChanged', onChanged);
            try {
                await featureGeneratorEngine.regenerate('test-gen');
                expect(font.features.features).toEqual(nextFeatures.features);
                expect(bridge.getFontJsonSnapshot().features.features).toEqual(
                    nextFeatures.features
                );
                expect(events).toHaveLength(1);

                expect(bridge.canUndo()).toBe(true);
                bridge.undo();
                expect(bridge.getFontJsonSnapshot().features.features).toEqual(
                    originalFeatures.features
                );
            } finally {
                window.removeEventListener(
                    'generatedFeaturesChanged',
                    onChanged
                );
            }
        });

        test('regenerate() on read-only font leaves font.features untouched and does not dispatch generatedFeaturesChanged', async () => {
            const fontData = makeFontData();
            const { font, bridge } = attachModelAndBridge(fontData);
            const originalFeatures = JSON.parse(JSON.stringify(font.features));
            bridge.setReadOnly('viewer');

            const nextFeatures = {
                classes: {},
                prefixes: {},
                features: [['ccmp', { code: 'sub a acutecomb by aacute;' }]]
            };
            jest.spyOn(
                featureGeneratorEngine,
                'computeGeneratedFeatures'
            ).mockReturnValue({
                features: nextFeatures,
                changed: true,
                failed: false,
                diagnostics: []
            });
            const reportSpy = jest
                .spyOn(editRefusalNotice, 'reportRefusedEdit')
                .mockImplementation(() => {});

            const events = [];
            const onChanged = () => events.push('changed');
            window.addEventListener('generatedFeaturesChanged', onChanged);
            try {
                await featureGeneratorEngine.regenerate('test-gen');
                expect(font.features.features).toEqual(
                    originalFeatures.features
                );
                expect(bridge.getFontJsonSnapshot().features.features).toEqual(
                    originalFeatures.features
                );
                expect(events).toHaveLength(0);
                expect(reportSpy).toHaveBeenCalledTimes(1);
                expect(reportSpy.mock.calls[0][0]).toBeInstanceOf(
                    ReadOnlyFontError
                );
            } finally {
                window.removeEventListener(
                    'generatedFeaturesChanged',
                    onChanged
                );
            }
        });

        test('flushPending() records true oldValue for undo and leaves read-only font.features untouched', async () => {
            const fontData = makeFontData();
            const { font, bridge } = attachModelAndBridge(fontData);
            const originalFeatures = JSON.parse(JSON.stringify(font.features));
            const nextFeatures = {
                classes: {},
                prefixes: {},
                features: [['ccmp', { code: 'sub a acutecomb by aacute;' }]]
            };
            jest.spyOn(
                featureGeneratorEngine,
                'computeGeneratedFeatures'
            ).mockReturnValue({
                features: nextFeatures,
                changed: true,
                failed: false,
                diagnostics: []
            });

            // 1. Read-only font: pending flush must not mutate font.features
            bridge.setReadOnly('viewer');
            featureGeneratorEngine.pending.push({
                font,
                batch: {
                    trigger: 'edit',
                    changes: [],
                    lifecycle: [],
                    intents: {}
                }
            });
            await featureGeneratorEngine.flushPending();
            expect(font.features.features).toEqual(originalFeatures.features);

            // 2. Writable font: pending flush commits and undo restores original
            bridge.setReadOnly(null);
            featureGeneratorEngine.pending.push({
                font,
                batch: {
                    trigger: 'edit',
                    changes: [],
                    lifecycle: [],
                    intents: {}
                }
            });
            await featureGeneratorEngine.flushPending();
            expect(font.features.features).toEqual(nextFeatures.features);
            expect(bridge.canUndo()).toBe(true);
            bridge.undo();
            expect(bridge.getFontJsonSnapshot().features.features).toEqual(
                originalFeatures.features
            );
        });
    });

    describe('SY-3: PatchSyncEngine enforces _assertLocalWriteAllowed() on read-only fonts', () => {
        test('in-transaction drawing.width setter refuses cleanly on endTransaction() with transaction label, resets depth, and rolls back model', () => {
            const fontData = makeFontData();
            const { font, bridge } = attachModelAndBridge(fontData);
            bridge.setReadOnly('viewer');

            const drawing = font.findGlyph('A').findDrawingById('M1');
            expect(drawing.width).toBe(600);

            let caught = null;
            bridge.beginTransaction('Edit width', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            try {
                drawing.width = 999;
                bridge.endTransaction();
            } catch (error) {
                caught = error;
            }

            expect(caught).toBeInstanceOf(ReadOnlyFontError);
            expect(caught.message).toContain('Edit width');
            expect(bridge.txDepth).toBe(0);
            expect(drawing.width).toBe(600);
            expect(bridge.getFontJsonSnapshot().glyphs[0].layers[0].width).toBe(
                600
            );
        });

        test('recordChange throws typed ReadOnlyFontError even when cloudPlugin.canMutateCurrentAsset() is also false', () => {
            const fontData = makeFontData();
            const { font, bridge } = attachModelAndBridge(fontData);
            bridge.setReadOnly('viewer');
            window.cloudPlugin = { canMutateCurrentAsset: () => false };

            const drawing = font.findGlyph('A').findDrawingById('M1');
            let caught = null;
            try {
                drawing.width = 777;
            } catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(ReadOnlyFontError);
            expect(drawing.width).toBe(600);
        });

        test('recordAdd, recordRemove, renameGlyphs, applySyntheticChangeSet, and syncDrawingSnapshotsFromJson throw ReadOnlyFontError under setReadOnly', () => {
            const fontData = makeFontData();
            const { bridge } = attachModelAndBridge(fontData);
            bridge.setReadOnly('viewer');

            expect(() =>
                bridge.recordAdd(['glyphs', 'B'], {
                    id: 'g-B',
                    name: 'B',
                    layers: []
                })
            ).toThrow(ReadOnlyFontError);

            expect(() =>
                bridge.recordRemove(['glyphs', 'A'], fontData.glyphs[0])
            ).toThrow(ReadOnlyFontError);

            expect(() =>
                bridge.renameGlyphs(
                    [{ oldName: 'A', newName: 'A.alt' }],
                    'Rename'
                )
            ).toThrow(ReadOnlyFontError);

            expect(() =>
                bridge.applySyntheticChangeSet(
                    'Python script',
                    [
                        {
                            op: 'set',
                            path: ['upm'],
                            oldValue: 1000,
                            newValue: 2000
                        }
                    ],
                    { compileChangeSource: 'python', compileEditType: null }
                )
            ).toThrow(ReadOnlyFontError);

            expect(() =>
                bridge.syncDrawingSnapshotsFromJson(
                    [
                        {
                            glyphName: 'A',
                            layerId: 'M1',
                            drawingJson: fontData.glyphs[0].layers[0]
                        }
                    ],
                    'Sync drawing',
                    undefined,
                    undefined,
                    null,
                    undefined,
                    null,
                    'model-edit',
                    null
                )
            ).toThrow(ReadOnlyFontError);
        });
    });

    describe('SY-4: kerning-group-widget ensureGroupsForPairSide returns live Proxy on undefined kern groups', () => {
        test('adding the first kerning group when first_kern_groups is undefined records the group in Y.Doc', () => {
            const fontData = makeFontData({ includeKernGroups: false });
            expect(fontData.first_kern_groups).toBeUndefined();
            const { font, bridge } = attachModelAndBridge(fontData);

            bridge.beginTransaction('Add kern group membership', null, {
                compileChangeSource: 'keyboard-kerning-groups',
                compileEditType: 'kerning-groups'
            });
            try {
                const changed = applyKerningGroupMembership(
                    font,
                    'first',
                    ['A'],
                    'A_group',
                    true
                );
                expect(changed).toBe(true);
            } finally {
                bridge.endTransaction();
            }

            expect(font.first_kern_groups).toEqual({ A_group: ['A'] });
            expect(bridge.getFontJsonSnapshot().first_kern_groups).toEqual({
                A_group: ['A']
            });
        });

        test('adding the first second_kern_groups entry when undefined records the group in Y.Doc', () => {
            const fontData = makeFontData({ includeKernGroups: false });
            expect(fontData.second_kern_groups).toBeUndefined();
            const { font, bridge } = attachModelAndBridge(fontData);

            bridge.beginTransaction('Add kern group membership', null, {
                compileChangeSource: 'keyboard-kerning-groups',
                compileEditType: 'kerning-groups'
            });
            try {
                const changed = applyKerningGroupMembership(
                    font,
                    'second',
                    ['A'],
                    'A_right',
                    true
                );
                expect(changed).toBe(true);
            } finally {
                bridge.endTransaction();
            }

            expect(font.second_kern_groups).toEqual({ A_right: ['A'] });
            expect(bridge.getFontJsonSnapshot().second_kern_groups).toEqual({
                A_right: ['A']
            });
        });
    });
});
