/**
 * @jest-environment jsdom
 *
 * Cycle 83 General App audit regression tests:
 *  - AP-1 (P1): DeleteGlyphsDialog.open() re-entry guard, font-switch check
 *               before missingTargets/blockers refusal, and try/catch around
 *               loadSparseGlyphsAndDependents.
 *  - AP-2 (P1): convert-to-counterpunch-dialog.ts preflight rejection/font-switch
 *               handling and try/catch around pre-transaction async steps in
 *               runConvertToCounterpunch.
 *  - AP-3 (P2): plugin-settings-controls.ts radioControl() isolated radio group
 *               names for simultaneous controls sharing a setting.id.
 */

const sparseRename = require('../js/sparse-rename');
const editRefusalNotice = require('../js/glyph-canvas/edit-refusal-notice');
const rustDocStore = require('../js/rust-doc-store');
const fontDiffModel = require('../js/font-diff/font-diff-model');
const { glyphDataIndex } = require('../js/glyph-data');
const { skillManager } = require('../js/skills/skill-manager');
const {
    featureGeneratorEngine
} = require('../js/skills/feature-generator-engine');
const { DeleteGlyphsDialog } = require('../js/delete-glyphs-dialog');
const {
    openConvertToCounterpunchDialog
} = require('../js/convert-to-counterpunch-dialog');
const {
    createPluginSettingControl
} = require('../js/plugin-settings/plugin-settings-controls');

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 20) {
    for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
    }
}

function makeEmptyPreflight() {
    return {
        featureReferences: 0,
        featureHits: [],
        metricsKeyReferences: 0,
        metricsHits: [],
        componentReferences: 0,
        componentGlyphNames: [],
        kerningPairReferences: 0,
        kerningLtrHits: [],
        kerningRtlHits: [],
        kerningStations: []
    };
}

describe('Cycle 83 AP-1: DeleteGlyphsDialog.open re-entry, font-switch, and rejection guards', () => {
    let originalFontModel;
    let unhandledRejections;
    let onUnhandledRejection;

    beforeEach(() => {
        originalFontModel = window.currentFontModel;
        unhandledRejections = [];
        onUnhandledRejection = (reason) => {
            unhandledRejections.push(reason);
        };
        process.on('unhandledRejection', onUnhandledRejection);
    });

    afterEach(() => {
        process.off('unhandledRejection', onUnhandledRejection);
        window.currentFontModel = originalFontModel;
        document.body.innerHTML = '';
        jest.restoreAllMocks();
    });

    test('ignores re-entrant open() while sparse hydration or confirmation modal is active', async () => {
        const hydrate = deferred();
        jest.spyOn(
            sparseRename,
            'loadSparseGlyphsAndDependents'
        ).mockImplementation(() => hydrate.promise);

        const font = {
            preflightDeleteGlyphs: jest.fn(() => makeEmptyPreflight()),
            deleteGlyphs: jest.fn()
        };
        window.currentFontModel = font;

        const dialog = new DeleteGlyphsDialog();
        dialog.open(['a']);
        dialog.open(['a']);

        hydrate.resolve({ missingTargets: [], blockers: [] });
        await flushMicrotasks();

        expect(document.querySelectorAll('.confirm-dialog')).toHaveLength(1);

        // Calling open() while the confirmation dialog is already visible is also ignored.
        dialog.open(['a']);
        await flushMicrotasks();
        expect(document.querySelectorAll('.confirm-dialog')).toHaveLength(1);

        // Cancel closes the modal and allows a subsequent open().
        document.querySelector('[data-action="cancel"]').click();
        await flushMicrotasks();
        expect(document.querySelectorAll('.confirm-dialog')).toHaveLength(0);
        expect(unhandledRejections).toHaveLength(0);
    });

    test('does not report missingTargets/blockers refusal if font switched during sparse hydration', async () => {
        const hydrate = deferred();
        jest.spyOn(
            sparseRename,
            'loadSparseGlyphsAndDependents'
        ).mockImplementation(() => hydrate.promise);
        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});

        const fontA = {
            preflightDeleteGlyphs: jest.fn(() => makeEmptyPreflight()),
            deleteGlyphs: jest.fn()
        };
        const fontB = {
            preflightDeleteGlyphs: jest.fn(() => makeEmptyPreflight()),
            deleteGlyphs: jest.fn()
        };
        window.currentFontModel = fontA;

        const dialog = new DeleteGlyphsDialog();
        dialog.open(['a']);

        window.currentFontModel = fontB;
        hydrate.resolve({ missingTargets: ['a'], blockers: [] });
        await flushMicrotasks();

        expect(reportSpy).not.toHaveBeenCalled();
        expect(document.querySelectorAll('.confirm-dialog')).toHaveLength(0);
        expect(unhandledRejections).toHaveLength(0);
    });

    test('catches loadSparseGlyphsAndDependents rejection, reports refusal, and releases re-entry guard', async () => {
        const error = new Error('Sparse hydration network error');
        const loadSpy = jest
            .spyOn(sparseRename, 'loadSparseGlyphsAndDependents')
            .mockRejectedValueOnce(error)
            .mockResolvedValueOnce({ missingTargets: [], blockers: [] });
        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});

        const font = {
            preflightDeleteGlyphs: jest.fn(() => makeEmptyPreflight()),
            deleteGlyphs: jest.fn()
        };
        window.currentFontModel = font;

        const dialog = new DeleteGlyphsDialog();
        dialog.open(['a']);
        await flushMicrotasks();

        expect(unhandledRejections).toHaveLength(0);
        expect(reportSpy).toHaveBeenCalledWith(error);
        expect(document.querySelectorAll('.confirm-dialog')).toHaveLength(0);

        // Guard was released in finally, so a retry opens normally.
        dialog.open(['a']);
        await flushMicrotasks();
        expect(loadSpy).toHaveBeenCalledTimes(2);
        expect(document.querySelectorAll('.confirm-dialog')).toHaveLength(1);
    });
});

describe('Cycle 83 AP-2: Convert to Counterpunch preflight and convert rejection/font-switch guards', () => {
    let originalFontModel;
    let originalFontManager;
    let unhandledRejections;
    let onUnhandledRejection;

    beforeEach(() => {
        originalFontModel = window.currentFontModel;
        originalFontManager = window.fontManager;
        unhandledRejections = [];
        onUnhandledRejection = (reason) => {
            unhandledRejections.push(reason);
        };
        process.on('unhandledRejection', onUnhandledRejection);
    });

    afterEach(() => {
        process.off('unhandledRejection', onUnhandledRejection);
        window.currentFontModel = originalFontModel;
        window.fontManager = originalFontManager;
        document.body.innerHTML = '';
        jest.restoreAllMocks();
    });

    test('closes modal and reports refusal when hydrateAllLocalGlyphs rejects during preflight', async () => {
        const error = new Error('Disk read failed');
        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});

        const font = {
            preflightManualComponentConversion: jest.fn(() => ({
                convertibleGlyphNames: [],
                compositeGlyphCount: 0
            }))
        };
        window.currentFontModel = font;
        window.fontManager = {
            currentFont: { fontModel: font },
            isLocalSparseFont: () => true,
            hydrateAllLocalGlyphs: jest.fn(() => Promise.reject(error))
        };

        openConvertToCounterpunchDialog();
        await flushMicrotasks();

        expect(unhandledRejections).toHaveLength(0);
        expect(reportSpy).toHaveBeenCalledWith(error);
        expect(document.querySelector('.info-popup-overlay')).toBeNull();
    });

    test('closes modal if active font switches while preflights are in flight', async () => {
        const hydrate = deferred();
        const fontA = {
            preflightManualComponentConversion: jest.fn(() => ({
                convertibleGlyphNames: [],
                compositeGlyphCount: 0
            }))
        };
        const fontB = {
            preflightManualComponentConversion: jest.fn(() => ({
                convertibleGlyphNames: [],
                compositeGlyphCount: 0
            }))
        };
        window.currentFontModel = fontA;
        window.fontManager = {
            currentFont: { fontModel: fontA },
            isLocalSparseFont: () => true,
            hydrateAllLocalGlyphs: jest.fn(() => hydrate.promise)
        };

        openConvertToCounterpunchDialog();
        expect(document.querySelector('.info-popup-overlay')).not.toBeNull();

        window.currentFontModel = fontB;
        hydrate.resolve();
        await flushMicrotasks();

        expect(document.querySelector('.info-popup-overlay')).toBeNull();
        expect(unhandledRejections).toHaveLength(0);
    });

    test('catches convertToCounterpunch rejection on confirm and reports refusal', async () => {
        const error = new Error('Rust conversion failed');
        const reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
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
        ).mockReturnValue({ renames: [['oldA', 'A']], skipped: [] });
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
            renamed: [['oldA', 'A']],
            skippedRenames: [],
            convertedGlyphNames: [],
            compositeGlyphCount: 0,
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
                glyphsModified: 0,
                glyphsRemoved: 0,
                glyphsRenamed: 1,
                kerningChanged: 0,
                featuresChanged: 0,
                fontInfoChanged: 0
            },
            renames: [{ id: 'rename:oldA->A', from: 'oldA', to: 'A' }],
            glyphs: [],
            kerning: [],
            features: [],
            fontInfo: [],
            operations: []
        });

        const font = {
            docHandle: 1,
            convertToCounterpunch: jest.fn(() => {
                throw error;
            })
        };
        window.currentFontModel = font;
        window.fontManager = {
            currentFont: { fontModel: font },
            isLocalSparseFont: () => false
        };

        openConvertToCounterpunchDialog();
        await flushMicrotasks();

        const convertButton = document.querySelector('[data-action="convert"]');
        expect(convertButton).not.toBeNull();
        expect(convertButton.disabled).toBe(false);

        convertButton.click();
        await flushMicrotasks();

        expect(unhandledRejections).toHaveLength(0);
        expect(restoreSpy).toHaveBeenCalledWith(1, 2);
        expect(reportSpy).toHaveBeenCalledWith(error);
    });
});

describe('Cycle 83 AP-3: plugin-settings-controls radioControl isolated radio group names', () => {
    afterEach(() => {
        document.body.innerHTML = '';
    });

    test('two simultaneous radio controls with the same setting.id do not uncheck each other', () => {
        const setting = {
            id: 'mode',
            type: 'radio',
            options: [
                { value: 'a', label: 'A' },
                { value: 'b', label: 'B' }
            ]
        };
        let value1 = 'a';
        let value2 = 'a';

        const control1 = createPluginSettingControl(setting, {
            get: () => value1,
            set: (_id, next) => {
                value1 = String(next);
            }
        });
        const control2 = createPluginSettingControl(setting, {
            get: () => value2,
            set: (_id, next) => {
                value2 = String(next);
            }
        });

        document.body.append(control1, control2);

        const c1a = control1.querySelector('input[value="a"]');
        const c2a = control2.querySelector('input[value="a"]');
        const c2b = control2.querySelector('input[value="b"]');

        expect(c1a.checked).toBe(true);
        expect(c2a.checked).toBe(true);
        expect(c1a.name).not.toBe(c2a.name);

        c2b.click();
        expect(c2b.checked).toBe(true);
        expect(c1a.checked).toBe(true);
        expect(value1).toBe('a');
        expect(value2).toBe('b');
    });
});
