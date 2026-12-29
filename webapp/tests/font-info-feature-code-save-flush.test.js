/**
 * Focused regression tests for PM-13:
 * Pressing Cmd+S (or calling Save) within the 5s OpenType feature-code
 * debounce window must synchronously flush pending feature-code edits to the
 * font model before dirty-checking and JSON serialization, instead of silently
 * dropping the edit.
 */

jest.mock('../js/loading-cursor', () => {
    const actual = jest.requireActual('../js/loading-cursor');
    return {
        ...actual,
        beginLoadingCursor: jest.fn(),
        endLoadingCursor: jest.fn(),
        withLoadingCursor: jest.fn((fn) => fn())
    };
});

/** A minimal jQuery stand-in so save-button.ts initializes cleanly. */
function jqueryStub() {
    const chain = new Proxy(function () {}, {
        get: (_target, key) =>
            key === 'ready' ? (callback) => callback() : () => chain,
        apply: () => chain
    });
    return chain;
}

describe('PM-13: flushPendingFeatureCodeCommit on save', () => {
    let fontInfoManager;

    beforeAll(() => {
        global.$ = jqueryStub();
        ({ fontInfoManager } = require('../js/font-info'));
        require('../js/save-button');
    });

    beforeEach(() => {
        jest.useFakeTimers();
        jest.clearAllMocks();
        window.windowRole = {
            isLinkedWindow: () => false,
            isMainWindow: () => true
        };
    });

    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
        delete window.currentFontModel;
        delete window.fontManager;
        delete window.patchSyncEngine;
        delete window.windowRole;
        delete window.autoCompileManager;
    });

    function createFontInfoWithPendingEdit(initialCode, editedCode) {
        const featureEntry = { code: initialCode, automatic: false };
        const font = {
            features: {
                prefixes: {},
                classes: {},
                features: [['liga', featureEntry]]
            }
        };
        window.currentFontModel = font;

        let editorValue = initialCode;
        const fontInfo = Object.create(Object.getPrototypeOf(fontInfoManager));
        fontInfo.suppressFeatureEditorChange = false;
        fontInfo._featureCodeEdit = {
            kind: 'clean',
            item: { type: 'feature', key: 0 },
            featureTag: 'liga'
        };
        fontInfo.featuresEditor = {
            getValue: () => editorValue
        };
        fontInfo.clearFeatureErrorMarker = jest.fn();
        fontInfo.refreshFeatureErrorIconInSidebar = jest.fn();
        fontInfo.notifyHistoryScopeChange = jest.fn();
        fontInfo.schedulePendingTabRefresh = jest.fn();
        fontInfo.syncAutomaticFeatureControls = jest.fn();
        fontInfo.getSelectedCodePath = () => null;
        fontInfo.getSelectedAutomaticFlagPath = () => null;
        fontInfo.getSelectedCodeHistoryTarget = () => null;

        // Simulate user typing into the Ace feature code editor.
        editorValue = editedCode;
        fontInfo.onFeatureCodeChanged();

        return { fontInfo, featureEntry, font };
    }

    test('flushPendingFeatureCodeCommit() commits dirty-debouncing feature code synchronously before the 5s debounce expires', () => {
        const markDirty = jest.fn();
        const setEditingCompileContext = jest.fn();
        window.fontManager = {
            currentFont: { markDirty },
            setEditingCompileContext,
            isReady: () => false
        };

        const { fontInfo, featureEntry } = createFontInfoWithPendingEdit(
            'sub f i by f_i;',
            'sub f i by f_i;\nsub f l by f_l;'
        );

        // Before flushing, the edit is still debouncing and the model still has old code.
        expect(fontInfo._featureCodeEdit.kind).toBe('dirty-debouncing');
        expect(fontInfo._featureCodeEdit.timer).not.toBeNull();
        expect(featureEntry.code).toBe('sub f i by f_i;');
        expect(markDirty).not.toHaveBeenCalled();

        // Flush synchronously (without advancing the 5s timer).
        fontInfo.flushPendingFeatureCodeCommit();

        expect(fontInfo._featureCodeEdit.kind).toBe('clean');
        expect(featureEntry.code).toBe('sub f i by f_i;\nsub f l by f_l;');
        expect(markDirty).toHaveBeenCalledWith('feature-code');

        // Advancing timers past the original 5s debounce must not re-commit.
        markDirty.mockClear();
        jest.advanceTimersByTime(10000);
        expect(markDirty).not.toHaveBeenCalled();
    });

    describe('refreshFeatureCode()', () => {
        function shownFeatures(code) {
            const { fontInfo, featureEntry, font } =
                createFontInfoWithPendingEdit(code, code);
            fontInfo._featureCodeEdit = {
                kind: 'clean',
                item: { type: 'feature', key: 0 },
                featureTag: 'liga'
            };
            Object.assign(fontInfo, {
                currentTab: 'features',
                tabSyncState: new Map([['features', 'fresh']]),
                prefixCodeData: new Map(),
                classCodeData: new Map(),
                featureCodeData: new Map([[0, { tag: 'liga', code }]]),
                isFontInfoHidden: () => false,
                scheduleVisibleTabRefresh: jest.fn()
            });
            return { fontInfo, featureEntry, font };
        }

        test('reloads code that something else changed', () => {
            const { fontInfo, featureEntry } = shownFeatures('a');
            featureEntry.code = 'a\nb';
            fontInfo.refreshFeatureCode();
            expect(fontInfo.scheduleVisibleTabRefresh).toHaveBeenCalledWith(
                'features'
            );
        });

        test('reloads the list when a class was added', () => {
            const { fontInfo, font } = shownFeatures('a');
            font.features.classes.kern_first_A = { code: 'A' };
            fontInfo.refreshFeatureCode();
            expect(fontInfo.scheduleVisibleTabRefresh).toHaveBeenCalled();
        });

        test('leaves the editor alone after its own edit and while typing', () => {
            const { fontInfo, featureEntry } = shownFeatures('a');
            fontInfo.refreshFeatureCode();
            expect(fontInfo.tabSyncState.get('features')).toBe('fresh');
            fontInfo._featureCodeEdit.kind = 'dirty-debouncing';
            featureEntry.code = 'b';
            fontInfo.refreshFeatureCode();
            expect(fontInfo.scheduleVisibleTabRefresh).not.toHaveBeenCalled();
        });

        test('reloads when Font Info is shown again', () => {
            const { fontInfo } = shownFeatures('a');
            fontInfo.isFontInfoHidden = () => true;
            fontInfo.refreshFeatureCode();
            expect(fontInfo.pendingHiddenFontModelSync).toBe(true);
            expect(fontInfo.tabSyncState.get('features')).toBe('pending-sync');
        });

        test('the second of two features with one tag stays selected', () => {
            const { fontInfo } = shownFeatures('a');
            fontInfo._featureCodeEdit = {
                kind: 'clean',
                item: { type: 'feature', key: 1 },
                featureTag: 'ccmp'
            };
            fontInfo.selectItem = jest.fn();
            fontInfo.settleFeatureEditorSelection([
                ['ccmp', { code: 'a' }],
                ['ccmp', { code: 'b' }]
            ]);
            expect(fontInfo.selectItem).toHaveBeenCalledWith('feature', 1);
        });
    });

    test('flushPendingFeatureCodeCommit() is a no-op when clean or unselected', () => {
        const fontInfo = Object.create(Object.getPrototypeOf(fontInfoManager));
        const commitSpy = jest.spyOn(fontInfo, 'commitFeatureCodeChanges');

        fontInfo._featureCodeEdit = { kind: 'unselected' };
        fontInfo.flushPendingFeatureCodeCommit();

        fontInfo._featureCodeEdit = {
            kind: 'clean',
            item: { type: 'feature', key: 0 },
            featureTag: 'liga'
        };
        fontInfo.flushPendingFeatureCodeCommit();

        expect(commitSpy).not.toHaveBeenCalled();
    });

    test('Cmd+S (saveButton.handleSave) flushes pending feature code before dirty check and syncJsonFromModel()', async () => {
        const { fontInfo, featureEntry } = createFontInfoWithPendingEdit(
            'sub a by b;',
            'sub a by c;'
        );
        const originalFontInfoManager = window.fontInfoManager;
        window.fontInfoManager = fontInfo;

        let isDirty = false;
        let syncedCodeAtSave = null;
        let savedCodeAtSave = null;

        const currentFont = {
            path: '/demo/Test.glyphs',
            documentState: { isUnsaved: false },
            sourcePlugin: {
                getId: () => 'memory',
                getIcon: () => ''
            },
            markDirty: jest.fn(() => {
                isDirty = true;
                currentFont.documentState.isUnsaved = true;
            }),
            syncJsonFromModel: jest.fn(() => {
                syncedCodeAtSave = featureEntry.code;
            }),
            save: jest.fn(async () => {
                savedCodeAtSave = featureEntry.code;
            })
        };

        window.fontManager = {
            currentFont,
            currentFontId: 'font-1',
            setEditingCompileContext: jest.fn(),
            isReady: () => false,
            hasUnsyncedChanges: () => isDirty,
            updateDirtyIndicator: jest.fn(async () => {})
        };

        try {
            // Font starts clean while feature code edit is still in 5s debounce.
            expect(isDirty).toBe(false);
            expect(featureEntry.code).toBe('sub a by b;');

            await window.saveButton.handleSave();

            expect(fontInfo._featureCodeEdit.kind).toBe('clean');
            expect(featureEntry.code).toBe('sub a by c;');
            expect(currentFont.syncJsonFromModel).toHaveBeenCalledTimes(1);
            expect(currentFont.save).toHaveBeenCalledTimes(1);
            expect(syncedCodeAtSave).toBe('sub a by c;');
            expect(savedCodeAtSave).toBe('sub a by c;');
        } finally {
            window.fontInfoManager = originalFontInfoManager;
        }
    });
});
