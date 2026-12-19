/**
 * @jest-environment jsdom
 *
 * Cycle 70 General App Sync/UI Audit Fixes:
 *  - SY-1 (P1): font-info.ts cross-font mutation on font switch during
 *               confirmRemoveSelectedRecords, removeSelectedStationRecord,
 *               removeSelectedInstanceRecord, removeSelectedAxisRecord,
 *               reorderAxesList, commitAxisTagFieldValue, and addFeature.
 *  - SY-2 (P1): axis-map-editor.ts Option/Cmd/Ctrl+Backspace and arrow
 *               shortcuts bubbling out of Userspace/Designspace <input>
 *               fields into handleKeyDown and deleting/nudging map points.
 *  - SY-3 (P1): add-glyphs-dialog.ts & rename-glyphs-dialog.ts cancel-ignored
 *               and double-submit async races across modal close / await.
 *  - SY-4 (P1): kerning-editor-dialog.ts, font-info.ts
 *               (commitFeatureStructureChange), and glyph-overview.ts
 *               (commitOverviewSidebearing, updateOverviewKerningGroupMembership)
 *               calling endTransaction() instead of abortTransaction() on throw.
 */

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 10) {
    for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
    }
}

describe('Cycle 70 SY-1: FontInfoManager guards against font switch across async boundaries', () => {
    let originalFontModel;
    let originalFontManager;
    let originalPatchSyncEngine;

    beforeEach(() => {
        originalFontModel = window.currentFontModel;
        originalFontManager = window.fontManager;
        originalPatchSyncEngine = window.patchSyncEngine;
        document.body.innerHTML = '';
    });

    afterEach(() => {
        window.currentFontModel = originalFontModel;
        window.fontManager = originalFontManager;
        window.patchSyncEngine = originalPatchSyncEngine;
        document.body.innerHTML = '';
        jest.restoreAllMocks();
    });

    function createFontInfoStub() {
        require('../js/font-info');
        const manager = Object.create(
            Object.getPrototypeOf(window.fontInfoManager)
        );
        manager.selectedStationIndex = 0;
        manager.selectedStationIndices = new Set([0]);
        manager.selectedInstanceIndex = 0;
        manager.selectedInstanceIndices = new Set([0]);
        manager.selectedAxisIndex = 0;
        manager.selectedAxisIndices = new Set([0]);
        manager._featureCodeEdit = { kind: 'unselected' };
        manager.forceRefreshVisibleStationsContent = jest.fn();
        manager.forceRefreshVisibleAxesContent = jest.fn();
        manager.commitInstancesListChange = jest.fn();
        manager.commitMultipleFontPathChanges = jest.fn();
        manager.commitAxesListChange = jest.fn();
        manager.commitFeatureStructureChange = jest.fn();
        manager.assertAxisTopologyAllowed = jest.fn(() => true);
        manager.collectAxisLocationRewrites = jest.fn();
        manager.featuresEditor = { focus: jest.fn() };
        return manager;
    }

    test('confirmRemoveSelectedRecords / removeSelectedInstanceRecord ignores Confirm after font switch', () => {
        const manager = createFontInfoStub();
        let triggerConfirm = null;
        manager.showDeleteConfirmDialog = jest.fn((_msg, cb) => {
            triggerConfirm = cb;
        });

        const fontA = {
            instances: [{ id: 'I1', name: { dflt: 'Regular' } }]
        };
        const fontB = {
            instances: [{ id: 'B1', name: { dflt: 'Bold' } }]
        };
        window.currentFontModel = fontA;

        manager.removeSelectedInstanceRecord();
        expect(typeof triggerConfirm).toBe('function');

        // User switches to fontB while confirmation modal is open.
        window.currentFontModel = fontB;
        triggerConfirm(true);

        expect(manager.commitInstancesListChange).not.toHaveBeenCalled();
    });

    test('removeSelectedAxisRecord ignores Confirm after font switch and aborts if font switches during hydrateAllLocalGlyphs', async () => {
        const manager = createFontInfoStub();
        let triggerConfirm = null;
        manager.showDeleteConfirmDialog = jest.fn((_msg, cb) => {
            triggerConfirm = cb;
        });

        // Case 1: font switches during hydrateAllLocalGlyphs().
        const hydrateDeferred = deferred();
        const fontA = {
            axes: [
                {
                    tag: 'wght',
                    name: { dflt: 'Weight' },
                    min: 100,
                    max: 900,
                    default: 400
                }
            ],
            stations: [],
            instances: [],
            glyphs: []
        };
        const fontB = {
            axes: [
                {
                    tag: 'wdth',
                    name: { dflt: 'Width' },
                    min: 75,
                    max: 125,
                    default: 100
                }
            ],
            stations: [],
            instances: [],
            glyphs: []
        };
        window.currentFontModel = fontA;
        window.fontManager = {
            isLocalSparseFont: () => true,
            hydrateAllLocalGlyphs: () => hydrateDeferred.promise
        };

        const pending = manager.removeSelectedAxisRecord();
        window.currentFontModel = fontB;
        hydrateDeferred.resolve();
        await pending;

        expect(manager.showDeleteConfirmDialog).not.toHaveBeenCalled();

        // Case 2: font switches while delete confirm dialog is open.
        window.fontManager = { isLocalSparseFont: () => false };
        window.currentFontModel = fontA;
        await manager.removeSelectedAxisRecord();
        expect(typeof triggerConfirm).toBe('function');

        window.currentFontModel = fontB;
        triggerConfirm(true);
        expect(manager.commitMultipleFontPathChanges).not.toHaveBeenCalled();
    });

    test('removeSelectedStationRecord does not mutate old font on Confirm after switch or clobber selection after async removeStationsByIds', async () => {
        const manager = createFontInfoStub();
        let triggerConfirm = null;
        manager.showDeleteConfirmDialog = jest.fn((_msg, cb) => {
            triggerConfirm = cb;
        });

        const removeDeferred = deferred();
        const fontA = {
            stations: [
                { id: 'M1', name: { dflt: 'Regular' } },
                { id: 'M2', name: { dflt: 'Bold' } }
            ],
            removeStationsByIds: jest.fn(() => removeDeferred.promise)
        };
        const fontB = {
            stations: [{ id: 'B1', name: { dflt: 'Other' } }],
            removeStationsByIds: jest.fn()
        };

        // Case 1: switch before Confirm.
        window.currentFontModel = fontA;
        manager.removeSelectedStationRecord();
        window.currentFontModel = fontB;
        triggerConfirm(true);
        await flushMicrotasks();
        expect(fontA.removeStationsByIds).not.toHaveBeenCalled();

        // Case 2: switch while removeStationsByIds is awaiting.
        window.currentFontModel = fontA;
        manager.selectedStationIndex = 0;
        manager.selectedStationIndices = new Set([0]);
        manager.removeSelectedStationRecord();
        triggerConfirm(true);
        expect(fontA.removeStationsByIds).toHaveBeenCalledWith(['M1']);

        window.currentFontModel = fontB;
        manager.selectedStationIndex = 0;
        manager.selectedStationIndices = new Set([0]);
        removeDeferred.resolve();
        await flushMicrotasks();

        // Selection and UI on fontB must not be overwritten by fontA's nextSelection (primary=1).
        expect(manager.selectedStationIndex).toBe(0);
        expect(
            manager.forceRefreshVisibleStationsContent
        ).not.toHaveBeenCalled();
    });

    test('reorderAxesList and commitAxisTagFieldValue abort when font switches during hydrateAllLocalGlyphs', async () => {
        const manager = createFontInfoStub();
        const hydrate1 = deferred();
        const hydrate2 = deferred();

        const fontA = {
            axes: [
                { tag: 'wght', name: { dflt: 'Weight' } },
                { tag: 'wdth', name: { dflt: 'Width' } }
            ]
        };
        const fontB = {
            axes: [
                { tag: 'opsz', name: { dflt: 'Optical Size' } },
                { tag: 'slnt', name: { dflt: 'Slant' } }
            ]
        };

        window.currentFontModel = fontA;
        window.fontManager = {
            isLocalSparseFont: () => true,
            hydrateAllLocalGlyphs: () => hydrate1.promise
        };
        const p1 = manager.reorderAxesList(0, 2);
        window.currentFontModel = fontB;
        hydrate1.resolve();
        await p1;
        expect(manager.commitAxesListChange).not.toHaveBeenCalled();

        window.currentFontModel = fontA;
        window.fontManager = {
            isLocalSparseFont: () => true,
            hydrateAllLocalGlyphs: () => hydrate2.promise
        };
        const p2 = manager.commitAxisTagFieldValue(0, 'TEST');
        window.currentFontModel = fontB;
        hydrate2.resolve();
        await p2;
        expect(manager.commitMultipleFontPathChanges).not.toHaveBeenCalled();
    });

    test('addFeature aborts when font switches while showFeatureTagDialog is open', async () => {
        const tagDialog = require('../js/feature-tag-dialog');
        const dialogDeferred = deferred();
        jest.spyOn(tagDialog, 'showFeatureTagDialog').mockReturnValue(
            dialogDeferred.promise
        );

        const manager = createFontInfoStub();
        const fontA = { features: { features: [] } };
        const fontB = { features: { features: [] } };
        window.currentFontModel = fontA;

        const pending = manager.addFeature();
        window.currentFontModel = fontB;
        dialogDeferred.resolve('liga');
        await pending;

        expect(manager.commitFeatureStructureChange).not.toHaveBeenCalled();
    });
});

describe('Cycle 70 SY-2: AxisMapEditor ignores modifier and input-targeted keydowns in handleKeyDown', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
    });

    afterEach(() => {
        document.body.innerHTML = '';
    });

    test('Option+Backspace, Cmd+Backspace, and Option+ArrowLeft inside an input do not delete or nudge map points', () => {
        const { AxisMapEditor } = require('../js/axis-map-editor');
        const onCommit = jest.fn();
        const editor = new AxisMapEditor({
            axis: {
                tag: 'wght',
                min: 100,
                max: 900,
                default: 400,
                map: [
                    [100, 0],
                    [400, 400],
                    [900, 1000]
                ]
            },
            onCommit
        });
        document.body.appendChild(editor.element);

        const userspaceInput = editor.element.querySelector(
            '.fontinfo-axis-map-row-userspace'
        );
        expect(userspaceInput).toBeTruthy();

        for (const eventInit of [
            { key: 'Backspace', altKey: true, bubbles: true, cancelable: true },
            {
                key: 'Backspace',
                metaKey: true,
                bubbles: true,
                cancelable: true
            },
            {
                key: 'Backspace',
                ctrlKey: true,
                bubbles: true,
                cancelable: true
            },
            { key: 'Delete', altKey: true, bubbles: true, cancelable: true },
            { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true },
            {
                key: 'ArrowRight',
                metaKey: true,
                bubbles: true,
                cancelable: true
            }
        ]) {
            const event = new KeyboardEvent('keydown', eventInit);
            userspaceInput.dispatchEvent(event);
            expect(event.defaultPrevented).toBe(false);
        }

        expect(onCommit).not.toHaveBeenCalled();
        expect(
            editor.element.querySelectorAll('.fontinfo-axis-map-row').length
        ).toBe(3);

        // Plain Backspace on the editor container itself (not an input) still removes the point.
        const editorRoot = editor.element.querySelector(
            '.fontinfo-axis-map-editor'
        );
        const plainBackspace = new KeyboardEvent('keydown', {
            key: 'Backspace',
            bubbles: true,
            cancelable: true
        });
        editorRoot.dispatchEvent(plainBackspace);
        expect(plainBackspace.defaultPrevented).toBe(true);
        expect(onCommit).toHaveBeenCalledTimes(1);
        expect(
            editor.element.querySelectorAll('.fontinfo-axis-map-row').length
        ).toBe(2);
    });
});

describe('Cycle 70 SY-3: AddGlyphsDialog and RenameGlyphsDialog guard cancel-during-await and double-submit', () => {
    let originalFontModel;
    let originalFontManager;
    let originalGlyphOverview;
    let originalRaf;

    beforeEach(() => {
        originalFontModel = window.currentFontModel;
        originalFontManager = window.fontManager;
        originalGlyphOverview = window.glyphOverviewInstance;
        originalRaf = window.requestAnimationFrame;
        window.requestAnimationFrame = (cb) => {
            cb(0);
            return 1;
        };
        document.body.innerHTML = '';
    });

    afterEach(() => {
        window.currentFontModel = originalFontModel;
        window.fontManager = originalFontManager;
        window.glyphOverviewInstance = originalGlyphOverview;
        window.requestAnimationFrame = originalRaf;
        document.body.innerHTML = '';
        jest.restoreAllMocks();
    });

    test('RenameGlyphsDialog.rename() aborts when cancelled during sparse hydration and ignores double-submit', async () => {
        document.body.innerHTML = `
            <div id="rename-glyphs-modal" style="display: none;">
                <button id="rename-glyphs-modal-close-btn"></button>
                <div id="rename-glyphs-modal-content"></div>
            </div>
        `;
        const sparseRename = require('../js/sparse-rename');
        const hydrate1 = deferred();
        const loadSpy = jest
            .spyOn(sparseRename, 'loadSparseGlyphsAndDependents')
            .mockReturnValueOnce(hydrate1.promise);

        const { RenameGlyphsDialog } = require('../js/rename-glyphs-dialog');
        const dialog = new RenameGlyphsDialog();

        const font = {
            glyphs: [{ name: 'a.sc' }],
            _allKnownGlyphNames: () => new Set(['a.sc']),
            findGlyph: () => null,
            renameGlyphs: jest.fn()
        };
        window.currentFontModel = font;
        window.glyphOverviewInstance = {
            getSelectedGlyphNames: () => ['a.sc']
        };

        // Case 1: Cancel while awaiting loadSparseGlyphsAndDependents.
        dialog.open();
        const confirmBtn = document.querySelector(
            '#rename-glyphs-modal-content .dialog-button-primary'
        );
        expect(confirmBtn.disabled).toBe(false);

        const renamePromise = dialog.rename();
        expect(confirmBtn.disabled).toBe(true);
        // Second click while in flight must be ignored.
        await dialog.rename();
        expect(loadSpy).toHaveBeenCalledTimes(1);

        // User cancels before hydration resolves.
        dialog.close();
        hydrate1.resolve({ missingTargets: [], blockers: [] });
        await renamePromise;

        expect(font.renameGlyphs).not.toHaveBeenCalled();

        // Case 2: Re-open and submit normally — button is enabled again and renames once.
        const hydrate2 = deferred();
        loadSpy.mockReturnValueOnce(hydrate2.promise);
        dialog.open();
        expect(confirmBtn.disabled).toBe(false);
        const renamePromise2 = dialog.rename();
        hydrate2.resolve({ missingTargets: [], blockers: [] });
        await renamePromise2;
        expect(font.renameGlyphs).toHaveBeenCalledTimes(1);
    });

    test('AddGlyphsDialog.addSelected() aborts when cancelled during canAddGlyphs and ignores double-submit', async () => {
        document.body.innerHTML = `
            <div id="add-glyphs-modal" style="display: none;">
                <button id="add-glyphs-modal-close-btn"></button>
                <div id="add-glyphs-modal-content"></div>
            </div>
        `;
        const compApplicator = require('../js/skills/composition-applicator');
        const applySpy = jest
            .spyOn(compApplicator, 'applyCompositionPlan')
            .mockImplementation(() => {});

        const { AddGlyphsDialog } = require('../js/add-glyphs-dialog');
        const dialog = new AddGlyphsDialog();

        const gateDeferred = deferred();
        const canAddGlyphs = jest.fn(() => gateDeferred.promise);
        const font = {
            glyphs: [],
            stations: [],
            features: { prefixes: {}, classes: {}, features: [] },
            upm: 1000,
            _allKnownGlyphNames: () => new Set(),
            _hasKnownGlyphName: () => false,
            findGlyph: () => null,
            findGlyphByCodepoint: () => null,
            getPluginSetting: () => undefined
        };
        window.currentFontModel = font;
        window.fontManager = {
            currentFont: {
                sourcePlugin: { canAddGlyphs }
            }
        };

        // Simulate an open dialog with 1 selected glyph.
        document.getElementById('add-glyphs-modal').style.display = 'flex';
        dialog.results = [
            {
                codepoint: 0x0041,
                glyph_name: 'A',
                name: 'LATIN CAPITAL LETTER A',
                general_category: 'Lu',
                script: 'Latin',
                character: 'A'
            }
        ];
        dialog.selectedKeys = new Set(['u:65']);
        dialog.syncConfirmButton();

        const confirmBtn = document.querySelector(
            '#add-glyphs-modal-content .dialog-button-primary'
        );
        expect(confirmBtn.disabled).toBe(false);

        const addPromise = dialog.addSelected();
        expect(confirmBtn.disabled).toBe(true);
        // Double-submit while awaiting must be ignored.
        await dialog.addSelected();
        expect(canAddGlyphs).toHaveBeenCalledTimes(1);

        // Cancel before gate resolves.
        dialog.close();
        gateDeferred.resolve({ allowed: true });
        await addPromise;

        expect(applySpy).not.toHaveBeenCalled();
    });
});

describe('Cycle 70 SY-4: Multi-operation transactions call abortTransaction() on throw', () => {
    let originalFontModel;
    let originalPatchSyncEngine;

    beforeEach(() => {
        originalFontModel = window.currentFontModel;
        originalPatchSyncEngine = window.patchSyncEngine;
        document.body.innerHTML = '';
    });

    afterEach(() => {
        window.currentFontModel = originalFontModel;
        window.patchSyncEngine = originalPatchSyncEngine;
        document.body.innerHTML = '';
        jest.restoreAllMocks();
    });

    function makeMockBridge() {
        return {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn()
        };
    }

    test('KerningEditorDialog.deleteSelectedRow() calls abortTransaction() when a later station throws', async () => {
        document.body.innerHTML = `
            <div id="kerning-editor-modal" style="display: flex;">
                <button id="kerning-editor-modal-close-btn"></button>
                <div id="kerning-editor-modal-content"></div>
            </div>
        `;
        const { KerningEditorDialog } = require('../js/kerning-editor-dialog');
        const { getFlatKerningPairKey } = require('../js/kerning-utils');
        const dialog = new KerningEditorDialog();

        const bridge = makeMockBridge();
        window.patchSyncEngine = bridge;

        const flatKey = getFlatKerningPairKey('A', 'V');
        const station1 = {
            id: 'M1',
            name: 'Regular',
            kerning: { [flatKey]: -50 }
        };
        const throwingKerning = new Proxy(
            { [flatKey]: -60 },
            {
                deleteProperty() {
                    throw new Error('Refused on station 2');
                }
            }
        );
        const station2Proxy = {
            id: 'M2',
            name: 'Bold',
            kerning: throwingKerning
        };

        window.currentFontModel = { stations: [station1, station2Proxy] };
        dialog.selectedFirst = 'A';
        dialog.selectedSecond = 'V';
        dialog.renderTable();

        await dialog.deleteSelectedRow();

        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.endTransaction).not.toHaveBeenCalled();
    });

    test('FontInfoManager.commitFeatureStructureChange() calls abortTransaction() when mutate throws', () => {
        require('../js/font-info');
        const manager = Object.create(
            Object.getPrototypeOf(window.fontInfoManager)
        );
        manager._featureCodeEdit = { kind: 'unselected' };
        manager.loadAllLists = jest.fn();

        const bridge = makeMockBridge();
        window.patchSyncEngine = bridge;
        window.currentFontModel = {
            features: { prefixes: {}, classes: {}, features: [] }
        };

        manager.commitFeatureStructureChange({
            label: 'Rename class',
            historyTarget: null,
            mutate: () => {
                throw new Error('Mid-mutation refusal');
            }
        });

        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.endTransaction).not.toHaveBeenCalled();
    });

    test('GlyphOverview.commitOverviewSidebearing() and updateOverviewKerningGroupMembership() call abortTransaction() on throw', async () => {
        require('../js/glyph-overview');
        const overview = Object.create(window.GlyphOverview.prototype);
        overview.getSelectedGlyphNames = () => ['A', 'B'];
        overview.canEditSparseGlyphs = () => true;
        overview.updatePropertyPanel = jest.fn();

        const bridge1 = makeMockBridge();
        window.patchSyncEngine = bridge1;
        window.currentFontModel = { glyphs: [] };

        const drawing1 = {
            applySidebearingInput: jest.fn(() => ({ rejected: false }))
        };
        const drawing2 = {
            applySidebearingInput: jest.fn(() => {
                throw new Error('Refused on drawing 2');
            })
        };
        overview.getSelectedOverviewDrawings = () => [drawing1, drawing2];

        await overview.commitOverviewSidebearing('left', '50');
        expect(bridge1.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge1.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge1.endTransaction).not.toHaveBeenCalled();

        // Now test updateOverviewKerningGroupMembership.
        const bridge2 = makeMockBridge();
        window.patchSyncEngine = bridge2;
        window.currentFontModel = {
            get first_kern_groups() {
                return undefined;
            },
            set first_kern_groups(_v) {
                throw new Error('Read-only kern groups');
            }
        };

        overview.updateOverviewKerningGroupMembership(
            'first',
            ['A'],
            'A_grp',
            true
        );
        expect(bridge2.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge2.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge2.endTransaction).not.toHaveBeenCalled();
    });
});
