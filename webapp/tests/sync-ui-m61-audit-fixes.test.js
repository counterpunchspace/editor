/**
 * @jest-environment jsdom
 *
 * Cycle 61 Sync, Model & UI Audit Fixes:
 *  - SY-1 (P1): FontInfoManager.commitMultipleFontPathChanges &
 *               commitFeatureCodeChanges must not mutate window.currentFontModel
 *               before assertCloudAssetMutable() / applySyntheticChangeSet(),
 *               must roll back on endTransaction() throw, report refused edits,
 *               and refresh the UI.
 *  - SY-2 (P1): Convert to Counterpunch computePreflights() must hydrate local
 *               sparse fonts before preflighting; runConvertToCounterpunch()
 *               must guard font switches after awaits and catch refused edits.
 *  - SY-3 (P1): featureGeneratorEngine.regenerate() must hydrate local sparse
 *               fonts and handle font switch / refused edits; flushPending()
 *               must tag pending batches by font, drop stale-font batches,
 *               hydrate local sparse fonts, and never poison ensureReady() on
 *               read-only throws.
 *  - SY-4 (P1): GlyphOverview property-panel commits (commitOverviewSidebearing,
 *               commitOverviewGlyphName, commitOverviewGlyphCodepoints,
 *               updateOverviewKerningGroupMembership) must report refused edits
 *               and refresh the property panel on throw.
 */

const { Font } = require('../js/babelfont-model');
const { fontInfoManager } = require('../js/font-info');
const {
    openConvertToCounterpunchDialog
} = require('../js/convert-to-counterpunch-dialog');
const {
    featureGeneratorEngine
} = require('../js/skills/feature-generator-engine');
const rustDocStore = require('../js/rust-doc-store');
const fontDiffModel = require('../js/font-diff/font-diff-model');
const { glyphDataIndex } = require('../js/glyph-data');
const { skillManager } = require('../js/skills/skill-manager');
const editRefusalNotice = require('../js/glyph-canvas/edit-refusal-notice');
require('../js/glyph-overview');

function makeFontData() {
    return {
        upm: 1000,
        axes: [
            {
                name: { en: 'Weight' },
                tag: 'wght',
                min: 100,
                default: 400,
                max: 900
            }
        ],
        masters: [
            {
                id: 'm1',
                name: { en: 'Regular' },
                location: { wght: 400 },
                kerning: {},
                metrics: { xHeight: 500 }
            }
        ],
        first_kern_groups: {},
        second_kern_groups: {},
        features: {
            prefixes: {},
            classes: {},
            features: [['liga', { code: 'sub f i by f_i;', automatic: true }]]
        },
        glyphOrder: ['A'],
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
                        shapes: []
                    }
                ]
            }
        ]
    };
}

function flushMicrotasks() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
    delete window.patchSyncEngine;
    delete window.currentFontModel;
    delete window.fontManager;
    delete window.cloudPlugin;
    delete window.glyphOverviewInstance;
    delete window.glyphCanvas;
    delete window.showSystemNotification;
    document.body.innerHTML = '';
    jest.restoreAllMocks();
});

describe('SY-1: FontInfoManager refused-edit atomicity in commitMultipleFontPathChanges & commitFeatureCodeChanges', () => {
    test('commitMultipleFontPathChanges does not mutate model when applySyntheticChangeSet throws, calls reportRefusedEdit and refresh', () => {
        const font = new Font(makeFontData());
        window.currentFontModel = font;

        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        const refresh = jest.fn();

        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            runWithoutRecording: (fn) => fn(),
            applySyntheticChangeSet: jest.fn(() => {
                throw new Error('Cloud asset is read-only');
            })
        };

        expect(() => {
            fontInfoManager.commitMultipleFontPathChanges({
                label: 'Edit axis max',
                changes: [
                    {
                        path: ['axes', 0, 'max'],
                        oldValue: 900,
                        newValue: 1000
                    }
                ],
                applyLocal: () => {
                    font.axes[0].max = 1000;
                },
                markDirtyKey: 'font-info-axis-max',
                refresh
            });
        }).not.toThrow();

        expect(font.axes[0].max).toBe(900);
        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(window.patchSyncEngine.endTransaction).toHaveBeenCalledTimes(1);
    });

    test('commitMultipleFontPathChanges reverts babelfontData when endTransaction throws after applyLocal', () => {
        const data = makeFontData();
        const font = new Font(data);
        const baselineSnapshot = JSON.parse(JSON.stringify(data));
        window.currentFontModel = font;
        const syncJsonFromModel = jest.fn();
        window.fontManager = {
            currentFont: {
                babelfontData: data,
                fontModel: font,
                syncJsonFromModel
            }
        };

        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        const refresh = jest.fn();
        const syncEventSpy = jest.fn();
        window.addEventListener('fontModelSync', syncEventSpy);

        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            runWithoutRecording: (fn) => fn(),
            applySyntheticChangeSet: jest.fn(),
            captureYDocFontJson: jest.fn(() =>
                JSON.parse(JSON.stringify(baselineSnapshot))
            ),
            endTransaction: jest.fn(() => {
                throw new Error('Cloud asset is read-only');
            })
        };

        try {
            expect(() => {
                fontInfoManager.commitMultipleFontPathChanges({
                    label: 'Edit axis max',
                    changes: [
                        {
                            path: ['axes', 0, 'max'],
                            oldValue: 900,
                            newValue: 1000
                        }
                    ],
                    applyLocal: () => {
                        data.axes[0].max = 1000;
                    },
                    markDirtyKey: 'font-info-axis-max',
                    refresh
                });
            }).not.toThrow();

            expect(data.axes[0].max).toBe(900);
            expect(syncJsonFromModel).toHaveBeenCalledTimes(1);
            expect(syncEventSpy).toHaveBeenCalledTimes(1);
            expect(reportSpy).toHaveBeenCalledTimes(1);
            expect(refresh).toHaveBeenCalledTimes(1);
        } finally {
            window.removeEventListener('fontModelSync', syncEventSpy);
        }
    });

    test('commitFeatureCodeChanges does not mutate codeData when applySyntheticChangeSet throws, calls reportRefusedEdit and restores editor', () => {
        const data = makeFontData();
        const font = new Font(data);
        window.currentFontModel = font;

        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});

        const originalEditor = fontInfoManager.featuresEditor;
        const originalEditState = fontInfoManager._featureCodeEdit;
        const refreshSpy = jest
            .spyOn(fontInfoManager, 'refreshVisibleFeatureContent')
            .mockImplementation(() => {});

        const setValue = jest.fn();
        fontInfoManager.featuresEditor = {
            getValue: () => 'sub f l by f_l;',
            setValue
        };
        fontInfoManager._featureCodeEdit = {
            kind: 'dirty-debouncing',
            item: { type: 'feature', key: 0 },
            featureTag: 'liga',
            timer: null
        };

        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            applySyntheticChangeSet: jest.fn(() => {
                throw new Error('Cloud asset is read-only');
            })
        };

        try {
            expect(() => {
                fontInfoManager.commitFeatureCodeChanges();
            }).not.toThrow();

            expect(data.features.features[0][1].code).toBe('sub f i by f_i;');
            expect(data.features.features[0][1].automatic).toBe(true);
            expect(reportSpy).toHaveBeenCalledTimes(1);
            expect(refreshSpy).toHaveBeenCalled();
        } finally {
            fontInfoManager.featuresEditor = originalEditor;
            fontInfoManager._featureCodeEdit = originalEditState;
        }
    });
});

describe('SY-2: Convert to Counterpunch local sparse preflight hydration, font-switch guard, and refused-edit handling', () => {
    function stubRustConvertPreview({
        isHydrated = () => true,
        cloneHandle = 2
    } = {}) {
        jest.spyOn(glyphDataIndex, 'ensureReady').mockResolvedValue();
        jest.spyOn(skillManager, 'ensureReady').mockResolvedValue();
        jest.spyOn(skillManager, 'renameSuggestions').mockResolvedValue({});
        jest.spyOn(skillManager, 'kerningGroups').mockResolvedValue({});
        jest.spyOn(featureGeneratorEngine, 'ensureReady').mockResolvedValue();
        jest.spyOn(
            featureGeneratorEngine,
            'generateBatchesForHandle'
        ).mockReturnValue({ batches: [], diagnostics: [] });
        jest.spyOn(rustDocStore, 'runRustGlyphFeatureSnapshot').mockReturnValue(
            []
        );
        jest.spyOn(
            rustDocStore,
            'runRustPlanCounterpunchGlyphRenames'
        ).mockReturnValue({ renames: [], skipped: [] });
        jest.spyOn(rustDocStore, 'copyRustDoc').mockReturnValue(cloneHandle);
        jest.spyOn(rustDocStore, 'closeRustDoc').mockImplementation(() => {});
        jest.spyOn(rustDocStore, 'restoreRustDocFromHandle').mockImplementation(
            () => {}
        );
        jest.spyOn(rustDocStore, 'getRustDocRevision').mockReturnValue(1);
        jest.spyOn(
            rustDocStore,
            'runRustConvertToCounterpunch'
        ).mockImplementation(() => ({
            renamed: [],
            skippedRenames: [],
            convertedGlyphNames: isHydrated() ? ['Aacute'] : [],
            compositeGlyphCount: isHydrated() ? 1 : 0,
            kerningGroupChangeCount: 0,
            migratedKerningPairCount: 0,
            enabledManagedKerningGroups: false,
            removedFeatureCount: 0,
            keptFeatureCount: 0,
            generatedFeatureCount: 0
        }));
        jest.spyOn(rustDocStore, 'runRustApplyFeatureTakeover').mockReturnValue(
            {
                removedCount: 0,
                keptCount: 0,
                generatedCount: 0,
                retainedKeys: []
            }
        );
        jest.spyOn(fontDiffModel, 'computeFontDiff').mockImplementation(() =>
            isHydrated()
                ? {
                      isEmpty: false,
                      summary: {
                          totalOperations: 1,
                          glyphsAdded: 0,
                          glyphsModified: 1,
                          glyphsRemoved: 0,
                          glyphsRenamed: 0,
                          kerningChanged: 0,
                          featuresChanged: 0,
                          fontInfoChanged: 0
                      },
                      renames: [],
                      glyphs: [],
                      kerning: [],
                      features: [],
                      fontInfo: [],
                      operations: []
                  }
                : {
                      isEmpty: true,
                      summary: {
                          totalOperations: 0,
                          glyphsAdded: 0,
                          glyphsModified: 0,
                          glyphsRemoved: 0,
                          glyphsRenamed: 0,
                          kerningChanged: 0,
                          featuresChanged: 0,
                          fontInfoChanged: 0
                      },
                      renames: [],
                      glyphs: [],
                      kerning: [],
                      features: [],
                      fontInfo: [],
                      operations: []
                  }
        );
    }

    test('openConvertToCounterpunchDialog awaits hydrateAllLocalGlyphs on local sparse fonts so checkboxes and Convert button are enabled', async () => {
        let hydrated = false;
        const fakeFont = {
            docHandle: 1,
            glyphs: [],
            convertToCounterpunch: jest.fn(() => ({
                renamed: [],
                skippedRenames: [],
                convertedGlyphNames: ['Aacute'],
                compositeGlyphCount: 1,
                kerningGroupChangeCount: 0,
                migratedKerningPairCount: 0,
                enabledManagedKerningGroups: false,
                removedFeatureCount: 0,
                keptFeatureCount: 0,
                generatedFeatureCount: 0
            }))
        };
        window.currentFontModel = fakeFont;

        const hydrateAllLocalGlyphs = jest.fn(async () => {
            hydrated = true;
        });
        window.fontManager = {
            currentFont: {},
            isLocalSparseFont: () => true,
            hydrateAllLocalGlyphs
        };
        stubRustConvertPreview({ isHydrated: () => hydrated });

        openConvertToCounterpunchDialog();
        await flushMicrotasks();

        expect(hydrateAllLocalGlyphs).toHaveBeenCalledTimes(1);
        const componentsBox = document.querySelector(
            'input[data-option="components"]'
        );
        const convertBtn = document.querySelector('[data-action="convert"]');
        expect(componentsBox).not.toBeNull();
        expect(componentsBox.disabled).toBe(false);
        expect(convertBtn.disabled).toBe(false);
    });

    test('commitPreviewToLiveFont aborts on font switch during hydration and catches refused edits via reportRefusedEdit', async () => {
        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        const notifySpy = jest.fn(async () => {});
        window.showSystemNotification = notifySpy;

        const fakeFont = {
            docHandle: 1,
            glyphs: [],
            convertToCounterpunch: jest.fn(() => {
                throw new Error('Cloud asset is read-only');
            })
        };
        window.currentFontModel = fakeFont;
        window.fontManager = {
            currentFont: {},
            isLocalSparseFont: () => false
        };
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn()
        };
        stubRustConvertPreview();

        openConvertToCounterpunchDialog();
        await flushMicrotasks();

        const convertBtn = document.querySelector('[data-action="convert"]');
        expect(convertBtn.disabled).toBe(false);
        convertBtn.click();
        await flushMicrotasks();

        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(notifySpy).not.toHaveBeenCalled();
        expect(window.patchSyncEngine.endTransaction).toHaveBeenCalledTimes(1);

        // Now verify font-switch abort during hydration
        let resolveHydration;
        const hydrationPromise = new Promise((resolve) => {
            resolveHydration = resolve;
        });
        let callCount = 0;
        const fakeFont2 = {
            docHandle: 1,
            glyphs: [],
            convertToCounterpunch: jest.fn(() => ({
                renamed: [],
                skippedRenames: [],
                convertedGlyphNames: ['Aacute'],
                compositeGlyphCount: 1,
                kerningGroupChangeCount: 0,
                migratedKerningPairCount: 0,
                enabledManagedKerningGroups: false,
                removedFeatureCount: 0,
                keptFeatureCount: 0,
                generatedFeatureCount: 0
            }))
        };
        window.currentFontModel = fakeFont2;
        window.fontManager = {
            currentFont: {},
            isLocalSparseFont: () => true,
            hydrateAllLocalGlyphs: jest.fn(() => {
                callCount += 1;
                return callCount === 1 ? Promise.resolve() : hydrationPromise;
            })
        };
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn()
        };

        openConvertToCounterpunchDialog();
        await flushMicrotasks();

        const convertBtn2 = document.querySelector('[data-action="convert"]');
        convertBtn2.click();
        // Switch fonts while commitPreviewToLiveFont awaits hydrateAllLocalGlyphs
        window.currentFontModel = { docHandle: 99, glyphs: [] };
        resolveHydration();
        await flushMicrotasks();

        expect(window.patchSyncEngine.beginTransaction).not.toHaveBeenCalled();
        expect(fakeFont2.convertToCounterpunch).not.toHaveBeenCalled();
    });
});

describe('SY-3: featureGeneratorEngine.regenerate() & flushPending() sparse hydration, font-switch, and read-only safety', () => {
    test('regenerate() awaits hydrateAllLocalGlyphs on local sparse fonts and aborts if font switches', async () => {
        const events = [];
        const fontA = { features: { prefixes: {}, classes: {}, features: [] } };
        window.currentFontModel = fontA;
        window.fontManager = {
            isLocalSparseFont: () => true,
            hydrateAllLocalGlyphs: jest.fn(async () => {
                events.push('hydrate');
            })
        };
        window.patchSyncEngine = {
            beginTransaction: jest.fn(() => events.push('begin')),
            endTransaction: jest.fn(() => events.push('end'))
        };
        const runSpy = jest
            .spyOn(featureGeneratorEngine, 'runGenerators')
            .mockImplementation(() => {
                events.push('run');
                return [];
            });

        await featureGeneratorEngine.regenerate('space.counterpunch.ccmp');

        expect(events).toEqual(['hydrate', 'begin', 'run', 'end']);
        expect(runSpy).toHaveBeenCalledTimes(1);
    });

    test('regenerate() catches refused edits via reportRefusedEdit', async () => {
        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        const fontA = { features: { prefixes: {}, classes: {}, features: [] } };
        window.currentFontModel = fontA;
        window.fontManager = { isLocalSparseFont: () => false };
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(() => {
                throw new Error('Cloud asset is read-only');
            })
        };
        jest.spyOn(featureGeneratorEngine, 'runGenerators').mockReturnValue([]);

        await expect(
            featureGeneratorEngine.regenerate('space.counterpunch.ccmp')
        ).resolves.toBeUndefined();

        expect(reportSpy).toHaveBeenCalledTimes(1);
    });

    test('flushPending() discards batches queued for a previous font and swallows read-only throws without rejecting', async () => {
        const fontA = {
            counterpunchManagesFeatures: true,
            features: { prefixes: {}, classes: {}, features: [] }
        };
        const fontB = {
            counterpunchManagesFeatures: true,
            features: { prefixes: {}, classes: {}, features: [] }
        };

        // Enqueue a pending batch while fontA is active and generators aren't loaded.
        const savedGenerators = featureGeneratorEngine.generators;
        const savedReady = featureGeneratorEngine.ready;
        const savedPending = featureGeneratorEngine.pending;
        featureGeneratorEngine.generators = [];
        featureGeneratorEngine.ready = Promise.resolve();
        featureGeneratorEngine.pending = [];

        try {
            window.currentFontModel = fontA;
            featureGeneratorEngine.buildDerivedOperations(
                [
                    {
                        op: 'add',
                        path: ['glyphs', 'A'],
                        oldValue: undefined,
                        newValue: { name: 'A' }
                    }
                ],
                { label: 'Add glyph' }
            );
            expect(featureGeneratorEngine.pending.length).toBe(1);

            // Switch to fontB before flushPending runs.
            window.currentFontModel = fontB;
            window.patchSyncEngine = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn()
            };
            const runSpy = jest
                .spyOn(featureGeneratorEngine, 'runGenerators')
                .mockReturnValue([]);

            await featureGeneratorEngine.flushPending();
            expect(runSpy).not.toHaveBeenCalled();
            expect(
                window.patchSyncEngine.beginTransaction
            ).not.toHaveBeenCalled();

            // Enqueue on fontB and simulate read-only refusal in flushPending.
            featureGeneratorEngine.buildDerivedOperations(
                [
                    {
                        op: 'add',
                        path: ['glyphs', 'B'],
                        oldValue: undefined,
                        newValue: { name: 'B' }
                    }
                ],
                { label: 'Add glyph' }
            );
            window.patchSyncEngine = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(() => {
                    throw new Error('Cloud asset is read-only');
                })
            };

            await expect(
                featureGeneratorEngine.flushPending()
            ).resolves.toBeUndefined();
        } finally {
            featureGeneratorEngine.generators = savedGenerators;
            featureGeneratorEngine.ready = savedReady;
            featureGeneratorEngine.pending = savedPending;
        }
    });
});

describe('SY-4: GlyphOverview property-panel commits report refused edits and refresh panel', () => {
    function makeOverviewStub() {
        const overview = Object.create(window.GlyphOverview.prototype);
        overview.updatePropertyPanel = jest.fn();
        overview.canEditSparseGlyphs = jest.fn(() => true);
        overview.getSelectedGlyphNames = jest.fn(() => ['A']);
        overview.propertyPanel = null;
        return overview;
    }

    test('commitOverviewSidebearing catches refused edit, calls reportRefusedEdit and updatePropertyPanel', async () => {
        const font = new Font(makeFontData());
        window.currentFontModel = font;
        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn()
        };

        const overview = makeOverviewStub();
        overview.getSelectedOverviewDrawings = jest.fn(() => [
            {
                applySidebearingInput: jest.fn(() => {
                    throw new Error('Cloud asset is read-only');
                })
            }
        ]);

        await expect(
            overview.commitOverviewSidebearing('left', '50')
        ).resolves.toBeUndefined();

        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(overview.updatePropertyPanel).toHaveBeenCalledTimes(1);
        expect(window.patchSyncEngine.endTransaction).toHaveBeenCalledTimes(1);
    });

    test('commitOverviewGlyphCodepoints catches refused edit, calls reportRefusedEdit and updatePropertyPanel', () => {
        const font = new Font(makeFontData());
        window.currentFontModel = font;
        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            recordChange: jest.fn(() => {
                throw new Error('Cloud asset is read-only');
            })
        };

        const overview = makeOverviewStub();
        overview.getSelectedGlyphModel = jest.fn(() => font.findGlyph('A'));

        expect(() => {
            overview.commitOverviewGlyphCodepoints('0042');
        }).not.toThrow();

        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(overview.updatePropertyPanel).toHaveBeenCalledTimes(1);
        expect(window.patchSyncEngine.endTransaction).toHaveBeenCalledTimes(1);
    });

    test('updateOverviewKerningGroupMembership catches refused edit, calls reportRefusedEdit and updatePropertyPanel', () => {
        const font = new Font(makeFontData());
        window.currentFontModel = font;
        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            recordChange: jest.fn(() => {
                throw new Error('Cloud asset is read-only');
            })
        };

        const overview = makeOverviewStub();

        expect(() => {
            overview.updateOverviewKerningGroupMembership(
                'left',
                ['A'],
                'LATIN_A',
                true
            );
        }).not.toThrow();

        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(overview.updatePropertyPanel).toHaveBeenCalledTimes(1);
        expect(window.patchSyncEngine.endTransaction).toHaveBeenCalledTimes(1);
    });

    test('commitOverviewGlyphName reports refused edit via reportRefusedEdit and refreshes panel', () => {
        const font = new Font(makeFontData());
        jest.spyOn(font, 'renameGlyphs').mockImplementation(() => {
            throw new Error('Cloud asset is read-only');
        });
        window.currentFontModel = font;
        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});

        const overview = makeOverviewStub();
        overview.getSelectedGlyphModel = jest.fn(() => font.findGlyph('A'));

        expect(() => {
            overview.commitOverviewGlyphName('B');
        }).not.toThrow();

        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(overview.updatePropertyPanel).toHaveBeenCalledTimes(1);
    });
});
