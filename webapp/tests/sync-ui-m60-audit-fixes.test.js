/**
 * @jest-environment jsdom
 *
 * Cycle 60 Sync, Model & UI Audit Fixes:
 *  - SY-1 (P1): Atomic rollback-on-throw in createLiveMutableProxy,
 *               ensureModelFormatSpecific, and setFormatSpecificKey.
 *  - SY-2 (P1): Hydrate unhydrated sparse targets + dependents in
 *               RenameGlyphsDialog.rename() with fontBefore guard and notices.
 *  - SY-3 (P1): Revert babelfontData + invalidateReverseComponentIndex +
 *               dispatch fontModelSync when applySyntheticChangeSet or
 *               endTransaction throws in commitPythonExecutionSyntheticChanges.
 *  - SY-4 (P1): Await hydrateAllLocalGlyphs() on local sparse fonts in
 *               confirmAutomaticFeaturesTakeover() with fontBefore guard.
 *  - SY-5 (P2): Catch refused edits in KerningEditorDialog.commitCellValue()
 *               and deleteSelectedRow(), clear skipNextCommit, report refusal,
 *               and re-render table.
 */

const { Font } = require('../js/babelfont-model');
const {
    commitPythonExecutionSyntheticChanges
} = require('../js/python-post-execution');
const {
    confirmAutomaticFeaturesTakeover
} = require('../js/automatic-features-takeover');
const {
    featureGeneratorEngine
} = require('../js/skills/feature-generator-engine');
const { RenameGlyphsDialog } = require('../js/rename-glyphs-dialog');
const { KerningEditorDialog } = require('../js/kerning-editor-dialog');

function makeFontData() {
    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'm1',
                name: { en: 'Regular' },
                location: {},
                kerning: { 'A:V': -50 },
                metrics: { xHeight: 500 }
            }
        ],
        first_kern_groups: { A: ['A'] },
        second_kern_groups: { V: ['V'] },
        glyphOrder: ['A', 'V'],
        glyphs: [
            {
                id: 'g-A',
                name: 'A',
                codepoints: [65],
                layers: [
                    {
                        id: 'l-A-1',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 600
                    }
                ]
            },
            {
                id: 'g-V',
                name: 'V',
                codepoints: [86],
                layers: [
                    {
                        id: 'l-V-1',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 600
                    }
                ]
            }
        ]
    };
}

function installThrowingBridge({
    throwOnChange = false,
    throwOnRemove = false
} = {}) {
    window.patchSyncEngine = {
        recordAdd: jest.fn(),
        recordChange: jest.fn(() => {
            if (throwOnChange) {
                throw new Error('SparseWriteBlockedError: change refused');
            }
        }),
        recordRemove: jest.fn(() => {
            if (throwOnRemove) {
                throw new Error('SparseWriteBlockedError: remove refused');
            }
        }),
        beginTransaction: jest.fn(),
        endTransaction: jest.fn()
    };
}

afterEach(() => {
    delete window.patchSyncEngine;
    delete window.currentFontModel;
    delete window.fontManager;
    delete window.cloudPlugin;
    delete window.glyphOverviewInstance;
    delete window.glyphCanvas;
    document.body.innerHTML = '';
    jest.restoreAllMocks();
});

describe('SY-1: Atomic rollback-on-throw in createLiveMutableProxy and format_specific helpers', () => {
    test('rolls back object set (new key and existing key) and deleteProperty on live proxy throw', () => {
        const data = makeFontData();
        const font = new Font(data);
        const station = font.stations[0];

        installThrowingBridge({ throwOnChange: true, throwOnRemove: true });

        // New key
        expect(() => {
            station.kerning['A:T'] = -30;
        }).toThrow('change refused');
        expect(
            Object.prototype.hasOwnProperty.call(data.masters[0].kerning, 'A:T')
        ).toBe(false);

        // Existing key
        expect(() => {
            station.kerning['A:V'] = -90;
        }).toThrow('change refused');
        expect(data.masters[0].kerning['A:V']).toBe(-50);

        // Delete existing key
        expect(() => {
            delete station.kerning['A:V'];
        }).toThrow('remove refused');
        expect(data.masters[0].kerning['A:V']).toBe(-50);
    });

    test('rolls back array mutators, index set, length set, and deleteProperty on live proxy throw', () => {
        const data = makeFontData();
        const font = new Font(data);

        installThrowingBridge({ throwOnChange: true, throwOnRemove: true });

        expect(() => {
            font.first_kern_groups.A.push('Aacute');
        }).toThrow('change refused');
        expect(data.first_kern_groups.A).toEqual(['A']);

        expect(() => {
            font.first_kern_groups.A[0] = 'Agrave';
        }).toThrow('change refused');
        expect(data.first_kern_groups.A).toEqual(['A']);

        expect(() => {
            font.first_kern_groups.A.length = 0;
        }).toThrow('change refused');
        expect(data.first_kern_groups.A).toEqual(['A']);

        expect(() => {
            delete font.first_kern_groups.A[0];
        }).toThrow('change refused');
        expect(data.first_kern_groups.A).toEqual(['A']);
    });

    test('rolls back ensureModelFormatSpecific and setFormatSpecificKey on throw', () => {
        const data = makeFontData();
        const font = new Font(data);
        const glyphV = font.findGlyph('V');

        installThrowingBridge({ throwOnChange: true, throwOnRemove: true });

        // Setting leftMetricsKey when format_specific did not exist must remove format_specific on throw
        expect(data.glyphs[1].format_specific).toBeUndefined();
        expect(() => {
            glyphV.leftMetricsKey = '=A';
        }).toThrow('change refused');
        expect(data.glyphs[1].format_specific).toBeUndefined();

        // Pre-populate an existing metrics key, then verify update and delete rollback
        delete window.patchSyncEngine;
        glyphV.leftMetricsKey = '=A';
        expect(glyphV.leftMetricsKey).toBe('=A');

        installThrowingBridge({ throwOnChange: true, throwOnRemove: true });
        expect(() => {
            glyphV.leftMetricsKey = '=A+10';
        }).toThrow('change refused');
        expect(glyphV.leftMetricsKey).toBe('=A');

        expect(() => {
            glyphV.leftMetricsKey = undefined;
        }).toThrow('remove refused');
        expect(glyphV.leftMetricsKey).toBe('=A');
    });
});

describe('SY-2: RenameGlyphsDialog hydrates unhydrated sparse targets and guards font switch', () => {
    function mountRenameDialogDom() {
        document.body.innerHTML = `
            <div id="rename-glyphs-modal" style="display:none">
                <button id="rename-glyphs-modal-close-btn"></button>
                <div id="rename-glyphs-modal-content"></div>
            </div>
        `;
    }

    test('hydrates unhydrated selected glyph even when sparseRenameBlockers is empty', async () => {
        mountRenameDialogDom();
        const dialog = new RenameGlyphsDialog();

        let zHydrated = false;
        const renameGlyphs = jest.fn();
        const makeMockGlyph = (name) => ({
            name,
            _collectRenameReferences: () => ({ references: [], components: [] })
        });
        const font = {
            glyphs: [makeMockGlyph('a')],
            _allKnownGlyphNames: () => new Set(['a', 'z']),
            findGlyph: (name) =>
                name === 'a' || (name === 'z' && zHydrated)
                    ? makeMockGlyph(name)
                    : null,
            renameGlyphs
        };
        window.currentFontModel = font;
        window.glyphOverviewInstance = {
            getSelectedGlyphNames: () => ['z']
        };
        window.patchSyncEngine = {
            hasSparseWorkingSet: () => true,
            listSparseWriteBlockers: () => []
        };
        const ensureSparseHydration = jest.fn(async ({ glyphNames }) => {
            if (glyphNames.includes('z')) {
                zHydrated = true;
            }
        });
        window.fontManager = { ensureSparseHydration };

        dialog.open();
        dialog.searchInput.value = 'z';
        dialog.replaceInput.value = 'z.alt';
        dialog.updatePreview();

        await dialog.rename();

        expect(ensureSparseHydration).toHaveBeenCalledWith({
            glyphNames: ['z'],
            purpose: 'ui'
        });
        expect(renameGlyphs).toHaveBeenCalledTimes(1);
        expect(renameGlyphs.mock.calls[0][0]).toEqual(
            new Map([['z', 'z.alt']])
        );
    });

    test('aborts without renaming if target remains unhydrated or font switches during hydration', async () => {
        mountRenameDialogDom();
        const dialog = new RenameGlyphsDialog();

        const renameGlyphs = jest.fn();
        const makeMockGlyph = (name) => ({
            name,
            _collectRenameReferences: () => ({ references: [], components: [] })
        });
        const fontA = {
            glyphs: [makeMockGlyph('a')],
            _allKnownGlyphNames: () => new Set(['a', 'z']),
            findGlyph: (name) => (name === 'a' ? makeMockGlyph('a') : null),
            renameGlyphs
        };
        window.currentFontModel = fontA;
        window.glyphOverviewInstance = {
            getSelectedGlyphNames: () => ['z']
        };
        window.patchSyncEngine = {
            hasSparseWorkingSet: () => true,
            listSparseWriteBlockers: () => []
        };
        window.fontManager = {
            ensureSparseHydration: jest.fn(async () => {
                // Hydration fails to load z
            })
        };

        dialog.open();
        dialog.searchInput.value = 'z';
        dialog.replaceInput.value = 'z.alt';
        dialog.updatePreview();

        await dialog.rename();
        expect(renameGlyphs).not.toHaveBeenCalled();

        // Now test font switch mid-await
        const fontB = {
            glyphs: [{ name: 'z' }],
            _allKnownGlyphNames: () => new Set(['z']),
            findGlyph: () => ({ name: 'z' }),
            renameGlyphs: jest.fn()
        };
        window.fontManager = {
            ensureSparseHydration: jest.fn(async () => {
                window.currentFontModel = fontB;
            })
        };
        await dialog.rename();
        expect(renameGlyphs).not.toHaveBeenCalled();
        expect(fontB.renameGlyphs).not.toHaveBeenCalled();
    });
});

describe('SY-3: commitPythonExecutionSyntheticChanges reverts babelfontData on bridge throw', () => {
    test('reverts babelfontData, invalidates reverse index, and dispatches fontModelSync when applySyntheticChangeSet throws', () => {
        const original = makeFontData();
        const mutated = JSON.parse(JSON.stringify(original));
        mutated.glyphs[0].layers[0].width = 999;

        const invalidateReverseComponentIndex = jest.fn();
        const currentFont = {
            babelfontData: mutated,
            babelfontJson: JSON.stringify(mutated),
            fontModel: { invalidateReverseComponentIndex },
            syncJsonFromModel() {
                this.babelfontJson = JSON.stringify(this.babelfontData);
            }
        };
        const bridge = {
            captureYDocFontJson: jest.fn(() =>
                JSON.parse(JSON.stringify(original))
            ),
            applySyntheticChangeSet: jest.fn(() => {
                throw new Error(
                    'SparseWriteBlockedError: synthetic edit refused'
                );
            }),
            endTransaction: jest.fn(),
            setRecordingSuppressed: jest.fn()
        };
        const historyContext = {
            beforeFontDataJson: JSON.stringify(original),
            code: 'CurrentFont().glyphs[0].drawings[0].width = 999',
            label: 'Python script',
            transactionStarted: true,
            releaseRecordingSuppression: jest.fn()
        };

        const syncListener = jest.fn();
        window.addEventListener('fontModelSync', syncListener);

        expect(() => {
            commitPythonExecutionSyntheticChanges(
                currentFont,
                historyContext,
                bridge,
                { succeeded: true }
            );
        }).toThrow('synthetic edit refused');

        window.removeEventListener('fontModelSync', syncListener);
        expect(currentFont.babelfontData.glyphs[0].layers[0].width).toBe(600);
        expect(invalidateReverseComponentIndex).toHaveBeenCalledTimes(1);
        expect(syncListener).toHaveBeenCalledTimes(1);
    });

    test('reverts babelfontData when endTransaction throws', () => {
        const original = makeFontData();
        const mutated = JSON.parse(JSON.stringify(original));
        mutated.glyphs[0].layers[0].width = 888;

        const invalidateReverseComponentIndex = jest.fn();
        const currentFont = {
            babelfontData: mutated,
            babelfontJson: JSON.stringify(mutated),
            fontModel: { invalidateReverseComponentIndex },
            syncJsonFromModel() {
                this.babelfontJson = JSON.stringify(this.babelfontData);
            }
        };
        const bridge = {
            captureYDocFontJson: jest.fn(() =>
                JSON.parse(JSON.stringify(original))
            ),
            applySyntheticChangeSet: jest.fn(),
            endTransaction: jest.fn(() => {
                throw new Error('ShardSizeLimitError: transaction refused');
            }),
            setRecordingSuppressed: jest.fn()
        };
        const historyContext = {
            beforeFontDataJson: JSON.stringify(original),
            code: 'CurrentFont().glyphs[0].drawings[0].width = 888',
            label: 'Python script',
            transactionStarted: true,
            releaseRecordingSuppression: jest.fn()
        };

        const syncListener = jest.fn();
        window.addEventListener('fontModelSync', syncListener);

        expect(() => {
            commitPythonExecutionSyntheticChanges(
                currentFont,
                historyContext,
                bridge,
                { succeeded: true }
            );
        }).toThrow('transaction refused');

        window.removeEventListener('fontModelSync', syncListener);
        expect(currentFont.babelfontData.glyphs[0].layers[0].width).toBe(600);
        expect(invalidateReverseComponentIndex).toHaveBeenCalledTimes(1);
        expect(syncListener).toHaveBeenCalledTimes(1);
    });
});

describe('SY-4: confirmAutomaticFeaturesTakeover hydrates local sparse fonts before previewTakeover', () => {
    test('awaits hydrateAllLocalGlyphs before ensureReady/previewTakeover on local sparse fonts', async () => {
        const order = [];
        const font = { name: 'local-sparse' };
        window.currentFontModel = font;
        const hydrateAllLocalGlyphs = jest.fn(async () => {
            order.push('hydrate');
        });
        window.fontManager = {
            isLocalSparseFont: () => true,
            hydrateAllLocalGlyphs
        };
        jest.spyOn(featureGeneratorEngine, 'ensureReady').mockImplementation(
            async () => {
                order.push('ensureReady');
            }
        );
        jest.spyOn(
            featureGeneratorEngine,
            'previewTakeover'
        ).mockImplementation(() => {
            order.push('previewTakeover');
            return null;
        });

        const result = await confirmAutomaticFeaturesTakeover();
        expect(result).toBe(false);
        expect(hydrateAllLocalGlyphs).toHaveBeenCalledTimes(1);
        expect(order).toEqual(['hydrate', 'ensureReady', 'previewTakeover']);
    });

    test('does not hydrate when not local sparse, and aborts if font switches mid-await', async () => {
        const fontA = { name: 'A' };
        const fontB = { name: 'B' };
        window.currentFontModel = fontA;
        const hydrateAllLocalGlyphs = jest.fn(async () => {});
        window.fontManager = {
            isLocalSparseFont: () => false,
            hydrateAllLocalGlyphs
        };
        jest.spyOn(featureGeneratorEngine, 'ensureReady').mockResolvedValue();
        const previewSpy = jest
            .spyOn(featureGeneratorEngine, 'previewTakeover')
            .mockReturnValue(null);

        await confirmAutomaticFeaturesTakeover();
        expect(hydrateAllLocalGlyphs).not.toHaveBeenCalled();
        expect(previewSpy).toHaveBeenCalledTimes(1);

        // Now switch font during hydrateAllLocalGlyphs
        previewSpy.mockClear();
        window.fontManager = {
            isLocalSparseFont: () => true,
            hydrateAllLocalGlyphs: jest.fn(async () => {
                window.currentFontModel = fontB;
            })
        };
        const switched = await confirmAutomaticFeaturesTakeover();
        expect(switched).toBe(false);
        expect(previewSpy).not.toHaveBeenCalled();
    });
});

describe('SY-5: KerningEditorDialog catches refused edits, clears skipNextCommit, and re-renders', () => {
    test('commitCellValue and deleteSelectedRow recover cleanly when kerning write is refused', async () => {
        document.body.innerHTML = `
            <div id="kerning-editor-modal" style="display:none">
                <button id="kerning-editor-modal-close-btn"></button>
                <div id="kerning-editor-modal-content"></div>
            </div>
        `;
        const data = makeFontData();
        const font = new Font(data);
        window.currentFontModel = font;

        const dialog = new KerningEditorDialog();
        dialog.open();

        installThrowingBridge({ throwOnChange: true, throwOnRemove: true });

        const input = document.querySelector('.kerning-editor-value-input');
        expect(input).not.toBeNull();
        expect(input.value).toBe('-50');

        input.dataset.skipNextCommit = 'true';
        input.value = '-80';
        await expect(
            dialog.commitCellValue(input, -80)
        ).resolves.toBeUndefined();

        expect(input.dataset.skipNextCommit).toBeUndefined();
        const rerenderedInput = document.querySelector(
            '.kerning-editor-value-input'
        );
        expect(rerenderedInput.value).toBe('-50');

        // Also test deleteSelectedRow refusal
        dialog.selectedFirst = 'A';
        dialog.selectedSecond = 'V';
        dialog.syncRowSelection();
        expect(() => dialog.deleteSelectedRow()).not.toThrow();
        const afterDeleteInput = document.querySelector(
            '.kerning-editor-value-input'
        );
        expect(afterDeleteInput.value).toBe('-50');
    });
});
