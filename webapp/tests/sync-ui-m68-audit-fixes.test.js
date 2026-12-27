/**
 * @jest-environment jsdom
 *
 * Cycle 68 Sync, Model & UI Audit Fixes:
 *  - SY-1 (P1): axis-map-editor.ts ensureUniqueUserspace infinite loop when
 *               adjacent integer map points occupy a boundary (e.g. ital [0,1]
 *               or wght [899, 900]).
 *  - SY-2 (P1): localized-string-editor.ts openModal wiping unsaved edits on
 *               Add/Remove localization and failing to focus the newly added
 *               locale input.
 *  - SY-3 (P1): delete-glyphs-dialog.ts DeleteGlyphsDialog.open missing
 *               window.currentFontModel !== activeFont guard after awaiting
 *               confirmation.
 *  - SY-4 (P1): convert-to-counterpunch-dialog.ts &
 *               automatic-features-takeover.ts committing partial transactions
 *               on throw instead of calling abortTransaction(), plus missing
 *               fontBefore guard across modal confirmation.
 */

jest.mock('../js/sparse-rename', () => ({
    loadSparseGlyphsAndDependents: jest.fn(async () => ({
        missingTargets: [],
        blockers: []
    }))
}));

const { AxisMapEditor } = require('../js/axis-map-editor');
const {
    createLocalizedStringEditor
} = require('../js/localized-string-editor');
const { DeleteGlyphsDialog } = require('../js/delete-glyphs-dialog');
const {
    openConvertToCounterpunchDialog
} = require('../js/convert-to-counterpunch-dialog');
const {
    enableAutomaticFeatures
} = require('../js/automatic-features-takeover');
const {
    featureGeneratorEngine
} = require('../js/skills/feature-generator-engine');
const rustDocStore = require('../js/rust-doc-store');
const fontDiffModel = require('../js/font-diff/font-diff-model');
const { glyphDataIndex } = require('../js/glyph-data');
const { skillManager } = require('../js/skills/skill-manager');
const editRefusalNotice = require('../js/glyph-canvas/edit-refusal-notice');

async function flushMicrotasks(turns = 20) {
    for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
    }
}

describe('Cycle 68 SY-1: AxisMapEditor.ensureUniqueUserspace boundary collision termination', () => {
    test('Add point on saturated ital [0, 1] map terminates and commits a unique integer point', () => {
        const onCommit = jest.fn();
        const editor = new AxisMapEditor({
            axis: {
                tag: 'ital',
                min: 0,
                max: 1,
                default: 0,
                map: [
                    [0, 0],
                    [1, 1]
                ]
            },
            onCommit
        });
        document.body.appendChild(editor.element);
        try {
            const addButton = Array.from(
                editor.element.querySelectorAll('button')
            ).find((btn) => btn.textContent === 'Add point');
            expect(addButton).toBeTruthy();

            addButton.click();

            expect(onCommit).toHaveBeenCalledTimes(1);
            const committed = onCommit.mock.calls[0][0];
            expect(committed).toHaveLength(3);
            const userspaceValues = committed.map(([u]) => u);
            expect(new Set(userspaceValues).size).toBe(3);
            expect(userspaceValues).toEqual([0, 1, 2]);
        } finally {
            editor.element.remove();
        }
    });

    test('Add point between adjacent max-boundary points [899, 900] terminates and picks free interior value 898', () => {
        const onCommit = jest.fn();
        const editor = new AxisMapEditor({
            axis: {
                tag: 'wght',
                min: 100,
                max: 900,
                default: 400,
                map: [
                    [100, 100],
                    [899, 899],
                    [900, 900]
                ]
            },
            onCommit
        });
        document.body.appendChild(editor.element);
        try {
            // Select the 899 point (second row) and click Add point:
            // suggested = (899 + 900) / 2 = 899.5 → Math.round = 900, colliding with both 900 and 899.
            const rows = editor.element.querySelectorAll(
                '.fontinfo-axis-map-row'
            );
            expect(rows).toHaveLength(3);
            rows[1].click();

            const addButton = Array.from(
                editor.element.querySelectorAll('button')
            ).find((btn) => btn.textContent === 'Add point');
            expect(addButton).toBeTruthy();
            addButton.click();

            expect(onCommit).toHaveBeenCalledTimes(1);
            const committed = onCommit.mock.calls[0][0];
            expect(committed).toHaveLength(4);
            const userspaceValues = committed.map(([u]) => u);
            expect(new Set(userspaceValues).size).toBe(4);
            expect(userspaceValues).toEqual([100, 898, 899, 900]);
        } finally {
            editor.element.remove();
        }
    });
});

describe('Cycle 68 SY-2: LocalizedStringEditor modal preserves unsaved edits and focuses newly added locale', () => {
    afterEach(() => {
        document.body.innerHTML = '';
    });

    test('Add localization preserves unsaved edits in existing rows and focuses the newly added input', () => {
        const onCommit = jest.fn();
        const handle = createLocalizedStringEditor({
            label: 'Family name',
            value: { dflt: 'Original' },
            onCommit
        });
        document.body.appendChild(handle.element);

        handle.element
            .querySelector('.localized-string-locales-button')
            .click();

        const modal = document.querySelector('.localized-string-modal');
        expect(modal).toBeTruthy();

        const dfltInput = modal.querySelector('.localized-string-modal-input');
        expect(dfltInput.value).toBe('Original');
        dfltInput.value = 'Edited Name';

        const localeSelect = modal.querySelector(
            '.localized-string-locale-select'
        );
        const addedLocale = localeSelect.value;
        expect(addedLocale).toBeTruthy();

        modal.querySelector('.localized-string-add-locale-btn').click();

        const inputsAfterAdd = Array.from(
            modal.querySelectorAll('.localized-string-modal-input')
        );
        expect(inputsAfterAdd).toHaveLength(2);
        expect(inputsAfterAdd[0].value).toBe('Edited Name');
        expect(document.activeElement).toBe(inputsAfterAdd[1]);

        inputsAfterAdd[1].value = 'Localized Name';
        modal.querySelector('.localized-string-save-btn').click();

        expect(onCommit.mock.calls[0][0]).toEqual({
            dflt: 'Edited Name',
            [addedLocale]: 'Localized Name'
        });
    });

    test('Remove localization preserves unsaved edits in remaining rows', () => {
        const onCommit = jest.fn();
        const handle = createLocalizedStringEditor({
            label: 'Family name',
            value: { dflt: 'Default', DEU: 'Deutsch' },
            onCommit
        });
        document.body.appendChild(handle.element);

        handle.element
            .querySelector('.localized-string-locales-button')
            .click();

        const modal = document.querySelector('.localized-string-modal');
        const inputs = Array.from(
            modal.querySelectorAll('.localized-string-modal-input')
        );
        expect(inputs).toHaveLength(2);
        inputs[0].value = 'Updated Default';

        const removeButtons = modal.querySelectorAll(
            '.localized-string-remove-locale-btn'
        );
        removeButtons[1].click();

        const remainingInputs = Array.from(
            modal.querySelectorAll('.localized-string-modal-input')
        );
        expect(remainingInputs).toHaveLength(1);
        expect(remainingInputs[0].value).toBe('Updated Default');

        modal.querySelector('.localized-string-save-btn').click();
        expect(onCommit.mock.calls[0][0]).toEqual({
            dflt: 'Updated Default'
        });
    });
});

describe('Cycle 68 SY-3: DeleteGlyphsDialog font-switch guard across confirmation modal', () => {
    let savedCurrentFontModel;

    beforeEach(() => {
        savedCurrentFontModel = window.currentFontModel;
        document.body.innerHTML = '';
    });

    afterEach(() => {
        window.currentFontModel = savedCurrentFontModel;
        document.body.innerHTML = '';
        jest.restoreAllMocks();
    });

    test('does not call deleteGlyphs on stale font if window.currentFontModel changed while confirm dialog was open', async () => {
        const staleFont = {
            preflightDeleteGlyphs: jest.fn(() => ({
                featureReferences: 0,
                metricsKeyReferences: 0,
                componentReferences: 0,
                kerningPairReferences: 0,
                featureHits: [],
                metricsHits: [],
                componentGlyphNames: [],
                kerningLtrHits: [],
                kerningRtlHits: [],
                kerningStations: []
            })),
            deleteGlyphs: jest.fn()
        };
        const newFont = {
            deleteGlyphs: jest.fn()
        };
        window.currentFontModel = staleFont;

        const dialog = new DeleteGlyphsDialog();
        dialog.open(['a']);
        await flushMicrotasks();

        const deleteBtn = document.querySelector('[data-action="delete"]');
        expect(deleteBtn).toBeTruthy();

        // Simulate a font switch while the confirmation dialog is open.
        window.currentFontModel = newFont;

        deleteBtn.click();
        await flushMicrotasks();

        expect(staleFont.deleteGlyphs).not.toHaveBeenCalled();
        expect(newFont.deleteGlyphs).not.toHaveBeenCalled();
    });
});

describe('Cycle 68 SY-4: Convert to Counterpunch & enableAutomaticFeatures transaction abort and font-switch guard', () => {
    let savedCurrentFontModel;
    let savedFontManager;
    let savedPatchSyncEngine;
    let savedShowSystemNotification;
    let reportSpy;

    beforeEach(() => {
        savedCurrentFontModel = window.currentFontModel;
        savedFontManager = window.fontManager;
        savedPatchSyncEngine = window.patchSyncEngine;
        savedShowSystemNotification = window.showSystemNotification;
        reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        window.showSystemNotification = jest.fn(async () => {});
        document.body.innerHTML = '';
    });

    afterEach(() => {
        window.currentFontModel = savedCurrentFontModel;
        window.fontManager = savedFontManager;
        window.patchSyncEngine = savedPatchSyncEngine;
        window.showSystemNotification = savedShowSystemNotification;
        reportSpy.mockRestore();
        document.body.innerHTML = '';
        jest.restoreAllMocks();
    });

    test('enableAutomaticFeatures aborts transaction instead of committing when applyTakeover throws', () => {
        const beginTransaction = jest.fn();
        const endTransaction = jest.fn();
        const abortTransaction = jest.fn();
        window.patchSyncEngine = {
            beginTransaction,
            endTransaction,
            abortTransaction
        };
        window.currentFontModel = {
            setCounterpunchManagesFeatures: jest.fn()
        };
        const boom = new Error('takeover failed');
        jest.spyOn(featureGeneratorEngine, 'applyTakeover').mockImplementation(
            () => {
                throw boom;
            }
        );

        expect(() =>
            enableAutomaticFeatures('Manage automatic features')
        ).toThrow(boom);
        expect(beginTransaction).toHaveBeenCalledTimes(1);
        expect(abortTransaction).toHaveBeenCalledTimes(1);
        expect(endTransaction).not.toHaveBeenCalled();
    });

    test('openConvertToCounterpunchDialog aborts transaction when a later step throws', async () => {
        const beginTransaction = jest.fn();
        const endTransaction = jest.fn();
        const abortTransaction = jest.fn();
        window.patchSyncEngine = {
            beginTransaction,
            endTransaction,
            abortTransaction
        };
        window.fontManager = {
            currentFont: {},
            isLocalSparseFont: () => false
        };
        const boom = new Error('component conversion failed');
        const font = {
            docHandle: 1,
            convertToCounterpunch: jest.fn(() => {
                throw boom;
            })
        };
        window.currentFontModel = font;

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
        ).mockReturnValue({ renames: [['uni00E1', 'aacute']], skipped: [] });
        jest.spyOn(rustDocStore, 'copyRustDoc').mockReturnValue(2);
        jest.spyOn(rustDocStore, 'closeRustDoc').mockImplementation(() => {});
        const restoreSpy = jest
            .spyOn(rustDocStore, 'restoreRustDocFromHandle')
            .mockImplementation(() => {});
        jest.spyOn(rustDocStore, 'getRustDocRevision').mockReturnValue(1);
        jest.spyOn(
            rustDocStore,
            'runRustConvertToCounterpunch'
        ).mockReturnValue({
            renamed: [['uni00E1', 'aacute']],
            skippedRenames: [],
            convertedGlyphNames: ['aacute'],
            compositeGlyphCount: 1,
            kerningGroupChangeCount: 0,
            migratedKerningPairCount: 0,
            enabledManagedKerningGroups: false,
            removedFeatureCount: 0,
            keptFeatureCount: 0,
            generatedFeatureCount: 0
        });
        jest.spyOn(rustDocStore, 'runRustApplyFeatureTakeover').mockReturnValue(
            {
                removedCount: 0,
                keptCount: 0,
                generatedCount: 0,
                retainedKeys: []
            }
        );
        jest.spyOn(fontDiffModel, 'computeFontDiff').mockReturnValue({
            isEmpty: false,
            summary: {
                totalOperations: 1,
                glyphsAdded: 0,
                glyphsModified: 1,
                glyphsRemoved: 0,
                glyphsRenamed: 1,
                kerningChanged: 0,
                featuresChanged: 0,
                fontInfoChanged: 0
            },
            renames: [
                { id: 'rename:uni00E1->aacute', from: 'uni00E1', to: 'aacute' }
            ],
            glyphs: [],
            kerning: [],
            features: [],
            fontInfo: [],
            operations: []
        });

        openConvertToCounterpunchDialog();
        await flushMicrotasks();

        const convertBtn = document.querySelector('[data-action="convert"]');
        expect(convertBtn).toBeTruthy();
        expect(convertBtn.disabled).toBe(false);

        convertBtn.click();
        await flushMicrotasks();

        expect(font.convertToCounterpunch).toHaveBeenCalledTimes(1);
        expect(restoreSpy).toHaveBeenCalledWith(1, 2);
        expect(beginTransaction).toHaveBeenCalledTimes(1);
        expect(abortTransaction).toHaveBeenCalledTimes(1);
        expect(endTransaction).not.toHaveBeenCalled();
        expect(reportSpy).toHaveBeenCalledWith(boom);
    });

    test('openConvertToCounterpunchDialog does not convert a newly switched font on confirm', async () => {
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn()
        };
        window.fontManager = {
            currentFont: {},
            isLocalSparseFont: () => false
        };
        const oldFont = {
            docHandle: 1,
            convertToCounterpunch: jest.fn()
        };
        const newFont = {
            docHandle: 2,
            convertToCounterpunch: jest.fn()
        };
        window.currentFontModel = oldFont;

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
        ).mockReturnValue({ renames: [['uni00E1', 'aacute']], skipped: [] });
        jest.spyOn(rustDocStore, 'copyRustDoc').mockReturnValue(3);
        jest.spyOn(rustDocStore, 'closeRustDoc').mockImplementation(() => {});
        jest.spyOn(rustDocStore, 'getRustDocRevision').mockReturnValue(1);
        jest.spyOn(
            rustDocStore,
            'runRustConvertToCounterpunch'
        ).mockReturnValue({
            renamed: [['uni00E1', 'aacute']],
            skippedRenames: [],
            convertedGlyphNames: ['aacute'],
            compositeGlyphCount: 1,
            kerningGroupChangeCount: 0,
            migratedKerningPairCount: 0,
            enabledManagedKerningGroups: false,
            removedFeatureCount: 0,
            keptFeatureCount: 0,
            generatedFeatureCount: 0
        });
        jest.spyOn(rustDocStore, 'runRustApplyFeatureTakeover').mockReturnValue(
            {
                removedCount: 0,
                keptCount: 0,
                generatedCount: 0,
                retainedKeys: []
            }
        );
        jest.spyOn(fontDiffModel, 'computeFontDiff').mockReturnValue({
            isEmpty: false,
            summary: {
                totalOperations: 1,
                glyphsAdded: 0,
                glyphsModified: 1,
                glyphsRemoved: 0,
                glyphsRenamed: 1,
                kerningChanged: 0,
                featuresChanged: 0,
                fontInfoChanged: 0
            },
            renames: [
                { id: 'rename:uni00E1->aacute', from: 'uni00E1', to: 'aacute' }
            ],
            glyphs: [],
            kerning: [],
            features: [],
            fontInfo: [],
            operations: []
        });

        openConvertToCounterpunchDialog();
        await flushMicrotasks();

        const convertBtn = document.querySelector('[data-action="convert"]');
        expect(convertBtn.disabled).toBe(false);

        // Switch font while the modal is open.
        window.currentFontModel = newFont;

        convertBtn.click();
        await flushMicrotasks();

        expect(oldFont.convertToCounterpunch).not.toHaveBeenCalled();
        expect(newFont.convertToCounterpunch).not.toHaveBeenCalled();
        expect(window.patchSyncEngine.beginTransaction).not.toHaveBeenCalled();
    });
});
