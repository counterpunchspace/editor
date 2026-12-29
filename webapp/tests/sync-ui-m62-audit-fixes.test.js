/**
 * @jest-environment jsdom
 *
 * Cycle 62 Sync, Model & UI Audit Fixes:
 *  - SY-1 (P1): AddGlyphsDialog & applyCompositionPlan must recognize unhydrated
 *               sparse-catalog codepoints, hydrate sparse composition targets,
 *               check _hasKnownGlyphName before addGlyph, and guard font
 *               switches across awaits in addSelected().
 *  - SY-2 (P1): GlyphOverview.commitOverviewSidebearing and
 *               hydrateSelectedUnhydratedGlyphs must route local sparse fonts
 *               through window.fontManager.ensureSparseHydration instead of
 *               window.cloudPlugin.
 *  - SY-3 (P1): FontInfoManager Features & Compile Filters mutators
 *               (setSelectedAutomatic, onManageFeaturesChanged,
 *               setCompileFilterActive, linkCompileFilter, unlinkCompileFilter,
 *               reorderFeaturesList, commitFeatureStructureChange) must catch
 *               refused edits, call reportRefusedEdit, and restore/re-render UI.
 *  - SY-4 (P1): GlyphCanvas.pasteWholeGlyphsDocument must roll back added
 *               glyphs and call reportRefusedEdit when endTransaction() throws;
 *               canvas property-panel mutators must catch refused edits,
 *               restore compile context, call reportRefusedEdit, and refresh
 *               updatePropertyPanel (plus fontBefore guard across awaits).
 */

const { Font } = require('../js/babelfont-model');
const fontManager = require('../js/font-manager').default;
const { AddGlyphsDialog } = require('../js/add-glyphs-dialog');
const { applyCompositionPlan } = require('../js/skills/composition-applicator');
const { fontInfoManager } = require('../js/font-info');
const { GlyphCanvas } = require('../js/glyph-canvas');
const editRefusalNotice = require('../js/glyph-canvas/edit-refusal-notice');
require('../js/glyph-overview');

function makeFontData(overrides = {}) {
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
            prefixes: { p1: { code: '# prefix', automatic: false } },
            classes: { c1: { code: 'A', automatic: false } },
            features: [
                ['liga', { code: 'sub f i by f_i;', automatic: true }],
                ['kern', { code: 'pos A V -20;', automatic: false }]
            ]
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
        ],
        format_specific: {},
        ...overrides
    };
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

describe('SY-1: AddGlyphsDialog & applyCompositionPlan sparse catalog and stale-font guards', () => {
    test('recordIsPresent recognizes unhydrated sparse catalog codepoints under a different glyph name', () => {
        const font = new Font(
            makeFontData({
                glyphOrder: ['A', 'uni00C1'],
                glyphCatalog: {
                    'g-A': {
                        glyphId: 'g-A',
                        name: 'A',
                        codepoints: [0x0041],
                        latestGlyphRevision: 'r1',
                        generation: 1
                    },
                    'g-uni00C1': {
                        glyphId: 'g-uni00C1',
                        name: 'uni00C1',
                        codepoints: [0x00c1],
                        latestGlyphRevision: 'r1',
                        generation: 1
                    }
                }
            })
        );
        window.currentFontModel = font;

        const dialog = new AddGlyphsDialog();
        const isPresent = dialog.recordIsPresent({
            glyph_name: 'Aacute',
            codepoint: 0x00c1,
            general_category: 'Lu'
        });
        expect(isPresent).toBe(true);
    });

    test('applyCompositionPlan skips plan.create entries already known in sparse catalog', () => {
        const font = new Font(
            makeFontData({
                glyphOrder: ['A', 'B'],
                glyphCatalog: {
                    'g-A': {
                        glyphId: 'g-A',
                        name: 'A',
                        codepoints: [0x0041],
                        latestGlyphRevision: 'r1',
                        generation: 1
                    },
                    'g-B': {
                        glyphId: 'g-B',
                        name: 'B',
                        codepoints: [0x0042],
                        latestGlyphRevision: 'r1',
                        generation: 1
                    }
                }
            })
        );
        window.currentFontModel = font;

        // B is unhydrated (not in font.glyphs) but exists in glyphCatalog.
        // Without _hasKnownGlyphName guard, font.addGlyph('B') throws duplicate.
        expect(() => {
            applyCompositionPlan(
                font,
                {
                    create: [
                        {
                            name: 'B',
                            category: 'Base',
                            codepoints: [0x0042],
                            width: 600,
                            anchors: []
                        }
                    ],
                    clearShells: [],
                    composites: [],
                    ccmpAdd: {},
                    ccmpRemove: [],
                    ccmpComponents: {},
                    supportingCount: 0
                },
                'Add glyphs'
            );
        }).not.toThrow();
        expect(font.findGlyph('B')).toBeUndefined();
    });

    test('addSelected aborts without mutating stale font when active font switches during awaits', async () => {
        const font1 = new Font(makeFontData());
        const font2 = new Font(makeFontData());
        window.currentFontModel = font1;

        const planner = require('../js/skills/composition-planner');
        jest.spyOn(planner, 'planGlyphAdditions').mockResolvedValue({
            create: [
                {
                    name: 'B',
                    category: 'Base',
                    codepoints: [0x0042],
                    width: 600,
                    anchors: []
                }
            ],
            clearShells: [],
            composites: [],
            ccmpAdd: {},
            ccmpRemove: [],
            ccmpComponents: {},
            supportingCount: 0
        });

        const addGlyphSpy = jest.spyOn(font1, 'addGlyph');
        const dialog = new AddGlyphsDialog();
        const record = {
            glyph_name: 'B',
            codepoint: 0x0042,
            general_category: 'Lu'
        };
        dialog.results = [record];
        dialog.selectedKeys = new Set(['u:66']);
        dialog.getSourcePlugin = () => ({
            canAddGlyphs: async () => {
                // Simulate user switching fonts while quota check is in flight
                window.currentFontModel = font2;
                return { allowed: true };
            }
        });
        dialog.close = jest.fn();

        await dialog.addSelected();

        expect(addGlyphSpy).not.toHaveBeenCalled();
        expect(font1.findGlyph('B')).toBeUndefined();
    });

    test('addSelected hydrates unhydrated sparse targets from plan.clearShells/composites before applying', async () => {
        const font = new Font(
            makeFontData({
                glyphOrder: ['A', 'acutecomb', 'Aacute'],
                glyphCatalog: {
                    'g-A': {
                        glyphId: 'g-A',
                        name: 'A',
                        codepoints: [0x0041],
                        latestGlyphRevision: 'r1',
                        generation: 1
                    },
                    'g-acutecomb': {
                        glyphId: 'g-acutecomb',
                        name: 'acutecomb',
                        codepoints: [0x0301],
                        latestGlyphRevision: 'r1',
                        generation: 1
                    },
                    'g-Aacute': {
                        glyphId: 'g-Aacute',
                        name: 'Aacute',
                        codepoints: [0x00c1],
                        latestGlyphRevision: 'r1',
                        generation: 1
                    }
                }
            })
        );
        window.currentFontModel = font;

        const hydratedCalls = [];
        window.patchSyncEngine = {
            hasSparseWorkingSet: () => true,
            listSparseWriteBlockers: () => [],
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            setTransactionIntent: jest.fn(),
            recordAdd: jest.fn(),
            recordChange: jest.fn(),
            recordRemove: jest.fn()
        };
        window.fontManager = {
            isLocalSparseFont: () => true,
            ensureSparseHydration: jest.fn(async ({ glyphNames }) => {
                hydratedCalls.push([...glyphNames]);
            })
        };

        const planner = require('../js/skills/composition-planner');
        jest.spyOn(planner, 'planGlyphAdditions').mockResolvedValue({
            create: [],
            clearShells: ['Aacute'],
            composites: [],
            ccmpAdd: {},
            ccmpRemove: [],
            ccmpComponents: {},
            supportingCount: 0
        });

        const dialog = new AddGlyphsDialog();
        const record = {
            glyph_name: 'C',
            codepoint: 0x0043,
            general_category: 'Lu'
        };
        dialog.results = [record];
        dialog.selectedKeys = new Set(['u:67']);
        dialog.isOpen = () => true;
        dialog.getSourcePlugin = () => null;
        dialog.close = jest.fn();

        await dialog.addSelected();

        expect(hydratedCalls.length).toBeGreaterThan(0);
        expect(hydratedCalls[0]).toContain('Aacute');
    });
});

describe('SY-2: GlyphOverview routes local sparse hydration through fontManager.ensureSparseHydration', () => {
    test('commitOverviewSidebearing hydrates referenced metrics-key glyph via fontManager on local sparse fonts', async () => {
        const fontData = makeFontData({
            glyphOrder: ['A', 'O']
        });
        const font = new Font(fontData);
        window.currentFontModel = font;

        let oHydrated = false;
        const localEnsureSpy = jest.fn(async ({ glyphNames }) => {
            if (glyphNames.includes('O')) {
                oHydrated = true;
                fontData.glyphs.push({
                    id: 'g-O',
                    name: 'O',
                    codepoints: [79],
                    layers: [
                        {
                            id: 'l-O-1',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 700,
                            shapes: []
                        }
                    ]
                });
            }
        });
        const cloudPrepareSpy = jest.fn(async () => false);

        window.fontManager = {
            isLocalSparseFont: () => true,
            ensureSparseHydration: localEnsureSpy,
            setEditingCompileContext: jest.fn()
        };
        window.cloudPlugin = {
            prepareMetricsKeyInput: cloudPrepareSpy
        };
        window.patchSyncEngine = {
            listNonResidentMetricsKeyReferences: jest.fn((raw) =>
                raw === '=O' && !oHydrated ? ['O'] : []
            ),
            listSparseWriteBlockers: () => [],
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            recordChange: jest.fn()
        };

        const applySidebearingInput = jest.fn(() => ({ rejected: false }));
        const updatePropertyPanel = jest.fn();
        const fakeOverview = {
            getSelectedGlyphNames: () => ['A'],
            getSelectedOverviewDrawings: () => [{ applySidebearingInput }],
            canEditSparseGlyphs: () => true,
            updatePropertyPanel
        };

        const proto = window.GlyphOverview.prototype;
        await proto.commitOverviewSidebearing.call(fakeOverview, 'left', '=O');

        expect(localEnsureSpy).toHaveBeenCalledWith({
            glyphNames: ['O'],
            purpose: 'ui'
        });
        expect(cloudPrepareSpy).not.toHaveBeenCalled();
        expect(applySidebearingInput).toHaveBeenCalledWith('left', '=O');
    });

    test('hydrateSelectedUnhydratedGlyphs uses fontManager.ensureSparseHydration on local sparse fonts', async () => {
        const localEnsureSpy = jest.fn(async () => {});
        const cloudHydrateSpy = jest.fn(async () => []);

        window.fontManager = {
            isLocalSparseFont: () => true,
            ensureSparseHydration: localEnsureSpy
        };
        window.cloudPlugin = {
            hydrateOverviewGlyphs: cloudHydrateSpy
        };
        window.patchSyncEngine = {
            listSparseWriteBlockers: () => []
        };

        const reconcileTileHydration = jest.fn();
        const fakeOverview = {
            getSelectedGlyphNames: () => ['O'],
            isGlyphHydrated: () => false,
            isGlyphResidentForEdit: () => false,
            isSparseHiddenSupportGlyph: () => false,
            reconcileTileHydration
        };

        const proto = window.GlyphOverview.prototype;
        await proto.hydrateSelectedUnhydratedGlyphs.call(fakeOverview);

        expect(localEnsureSpy).toHaveBeenCalledWith({
            glyphNames: ['O'],
            purpose: 'ui'
        });
        expect(cloudHydrateSpy).not.toHaveBeenCalled();
        expect(reconcileTileHydration).toHaveBeenCalledTimes(1);
    });
});

describe('SY-3: FontInfoManager Features & Compile Filters refused-edit handling', () => {
    test('setSelectedAutomatic reverts checkbox and calls reportRefusedEdit when applySyntheticChangeSet throws', () => {
        const font = new Font(makeFontData());
        window.currentFontModel = font;

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.id = 'feature-automatic-checkbox';
        // Browser already flipped checkbox from true -> false before handler fires
        checkbox.checked = false;
        document.body.appendChild(checkbox);

        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});

        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            applySyntheticChangeSet: jest.fn(() => {
                throw new Error('Cloud asset is read-only');
            })
        };

        fontInfoManager._featureCodeEdit = {
            kind: 'clean',
            item: { type: 'feature', key: 0 }
        };

        expect(() => {
            fontInfoManager.setSelectedAutomatic(
                false,
                'Toggle automatic generation'
            );
        }).not.toThrow();

        expect(checkbox.checked).toBe(true);
        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(window.patchSyncEngine.endTransaction).toHaveBeenCalledTimes(1);
    });

    test('onManageFeaturesChanged reverts checkbox and calls reportRefusedEdit when unchecking is refused', async () => {
        const font = new Font(makeFontData());
        font.setCounterpunchManagesFeatures(true);
        window.currentFontModel = font;

        const tab = document.createElement('div');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.id = 'feature-manage-checkbox';
        // User unchecked it in the DOM
        box.checked = false;
        tab.appendChild(box);
        document.body.appendChild(tab);

        const prevFeaturesTab = fontInfoManager.featuresTab;
        fontInfoManager.featuresTab = tab;
        const loadAllListsSpy = jest
            .spyOn(fontInfoManager, 'loadAllLists')
            .mockImplementation(() => {});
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

        try {
            await expect(
                fontInfoManager.onManageFeaturesChanged(box)
            ).resolves.toBeUndefined();

            expect(box.checked).toBe(true);
            expect(reportSpy).toHaveBeenCalledTimes(1);
            expect(loadAllListsSpy).toHaveBeenCalled();
            expect(window.patchSyncEngine.endTransaction).toHaveBeenCalledTimes(
                1
            );
        } finally {
            fontInfoManager.featuresTab = prevFeaturesTab;
        }
    });

    test('setCompileFilterActive catches refused edit, calls reportRefusedEdit, and re-renders compile filters', async () => {
        const font = new Font(
            makeFontData({
                format_specific: {
                    'com.counterpunch.compile-filters': [
                        { id: 'de.yanone.harakat', active: false }
                    ]
                }
            })
        );
        window.currentFontModel = font;

        const renderSpy = jest
            .spyOn(fontInfoManager, 'renderCompileFiltersContent')
            .mockResolvedValue();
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

        await expect(
            fontInfoManager.setCompileFilterActive('de.yanone.harakat', true)
        ).resolves.toBeUndefined();

        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(renderSpy).toHaveBeenCalledTimes(1);
        expect(window.patchSyncEngine.endTransaction).toHaveBeenCalledTimes(1);
    });

    test('reorderFeaturesList and commitFeatureStructureChange catch refused edits and call reportRefusedEdit', () => {
        const font = new Font(makeFontData());
        window.currentFontModel = font;

        const loadFeaturesSpy = jest
            .spyOn(fontInfoManager, 'loadFeaturesList')
            .mockImplementation(() => {});
        const loadAllSpy = jest
            .spyOn(fontInfoManager, 'loadAllLists')
            .mockImplementation(() => {});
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

        expect(() => {
            fontInfoManager.reorderFeaturesList(0, 2);
        }).not.toThrow();
        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(loadFeaturesSpy).toHaveBeenCalledTimes(1);

        expect(() => {
            fontInfoManager.commitFeatureStructureChange({
                label: 'Add prefix',
                historyTarget: null,
                mutate: (features) => {
                    features.prefixes.p2 = { code: '', automatic: false };
                },
                select: null
            });
        }).not.toThrow();
        expect(reportSpy).toHaveBeenCalledTimes(2);
        expect(loadAllSpy).toHaveBeenCalledTimes(1);
    });
});

describe('SY-4: GlyphCanvas paste rollback on endTransaction throw & property-panel refusal handling', () => {
    test('pasteWholeGlyphsDocument rolls back added glyphs and reports refusal when endTransaction throws', () => {
        const data = makeFontData();
        const font = new Font(data);
        window.currentFontModel = font;
        jest.spyOn(fontManager, 'currentFont', 'get').mockReturnValue({
            babelfontData: data,
            fontModel: font,
            syncJsonFromModel: jest.fn()
        });

        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});

        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            recordAdd: jest.fn(),
            endTransaction: jest.fn(() => {
                throw new Error('Shard exceeds 5 MiB limit');
            })
        };

        const pasteDoc = {
            version: 1,
            source: 'counterpunch',
            glyphs: [
                {
                    name: 'B',
                    codepoints: [66],
                    layers: [
                        {
                            id: 'l-B-1',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 600,
                            shapes: []
                        }
                    ]
                }
            ]
        };

        expect(() => {
            GlyphCanvas.prototype.pasteWholeGlyphsDocument.call({}, pasteDoc);
        }).not.toThrow();

        expect(data.glyphs.map((g) => g.name)).toEqual(['A']);
        expect(reportSpy).toHaveBeenCalledTimes(1);
    });

    test('commitPropertyPanelValue restores compile context, calls reportRefusedEdit, and refreshes property panel on refusal', async () => {
        const font = new Font(makeFontData());
        window.currentFontModel = font;
        jest.spyOn(fontManager, 'currentFont', 'get').mockReturnValue({
            babelfontData: font.getRustDocView(),
            fontModel: font,
            documentState: { changeVersion: 1 }
        });
        fontManager.lastChangeSource = 'initial-source';
        fontManager.lastEditType = 'outline-only';
        const setCtxSpy = jest.spyOn(fontManager, 'setEditingCompileContext');

        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        const updatePropertyPanel = jest.fn();

        const fakeDrawing = {
            width: 600,
            isAutomaticAlignedDrawing: () => false,
            applySidebearingInput: jest.fn(() => {
                throw new Error('Cloud asset is read-only');
            })
        };
        const fakeCanvas = {
            getCurrentEditingDrawingModel: () => fakeDrawing,
            setSidebearingKeyCompileContext: () => {
                fontManager.setEditingCompileContext(
                    'keyboard-sidebearing',
                    null
                );
            },
            updatePropertyPanel,
            outlineEditor: {
                setSidebearingValue: jest.fn(() => false),
                performHitDetection: jest.fn()
            },
            render: jest.fn()
        };

        await expect(
            GlyphCanvas.prototype.commitPropertyPanelValue.call(
                fakeCanvas,
                'left',
                '=A'
            )
        ).resolves.toBeUndefined();

        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(updatePropertyPanel).toHaveBeenCalledTimes(1);
        expect(setCtxSpy).toHaveBeenLastCalledWith(
            'initial-source',
            'outline-only'
        );
    });

    test('commitPropertyPanelValue aborts if active font changes during sparse hydration await', async () => {
        const font1 = new Font(makeFontData());
        const font2 = new Font(makeFontData());
        window.currentFontModel = font1;

        window.fontManager = {
            isLocalSparseFont: () => true,
            ensureSparseHydration: jest.fn(async () => {
                window.currentFontModel = font2;
            })
        };
        window.patchSyncEngine = {
            listNonResidentMetricsKeyReferences: () => ['O']
        };

        const applySidebearingInput = jest.fn();
        const updatePropertyPanel = jest.fn();
        const fakeCanvas = {
            getCurrentEditingDrawingModel: () => ({
                isAutomaticAlignedDrawing: () => false,
                applySidebearingInput
            }),
            updatePropertyPanel
        };

        await GlyphCanvas.prototype.commitPropertyPanelValue.call(
            fakeCanvas,
            'left',
            '=O'
        );

        expect(applySidebearingInput).not.toHaveBeenCalled();
        expect(updatePropertyPanel).toHaveBeenCalledTimes(1);
    });

    test('commitNumericPropertyPanelEdit and updateTextModeKerningGroupMembership catch refused edits, call reportRefusedEdit, and refresh property panel', async () => {
        const font = new Font(makeFontData());
        window.currentFontModel = font;
        jest.spyOn(fontManager, 'currentFont', 'get').mockReturnValue({
            babelfontData: font.getRustDocView(),
            fontModel: font
        });

        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        const updatePropertyPanel = jest.fn();

        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            recordChange: jest.fn(() => {
                throw new Error('Cloud asset is read-only');
            })
        };

        const fakeCanvas = {
            getCurrentEditingDrawingModel: () =>
                font.findGlyph('A').drawings[0],
            outlineEditor: { draggingSomething: false },
            updatePropertyPanel,
            scheduleTextModeKerningCompile: jest.fn(),
            invalidateTextModeKerningOverlayCache: jest.fn(),
            render: jest.fn()
        };

        await expect(
            GlyphCanvas.prototype.commitNumericPropertyPanelEdit.call(
                fakeCanvas,
                '100',
                'Set anchor position',
                'keyboard-anchor',
                () => {
                    throw new Error('Cloud asset is read-only');
                },
                jest.fn()
            )
        ).resolves.toBeUndefined();

        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(updatePropertyPanel).toHaveBeenCalledTimes(1);

        expect(() => {
            GlyphCanvas.prototype.updateTextModeKerningGroupMembership.call(
                fakeCanvas,
                'first',
                'A',
                'A_grp',
                true
            );
        }).not.toThrow();

        expect(reportSpy).toHaveBeenCalledTimes(2);
        expect(updatePropertyPanel).toHaveBeenCalledTimes(2);
    });
});
