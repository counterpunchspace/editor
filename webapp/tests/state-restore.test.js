describe('ensureStartupStateReady', () => {
    beforeEach(() => {
        jest.resetModules();
        document.body.innerHTML = '';
        window.history.replaceState({}, '', '/');
        delete window.stateManager;
    });

    test('initializes state sync once and applies startup location before resolving', async () => {
        global.requestAnimationFrame = (callback) => setTimeout(callback, 0);
        global.cancelAnimationFrame = (id) => clearTimeout(id);

        const initStateSync = jest.fn();
        const enableSync = jest.fn();
        const disableSync = jest.fn();

        jest.doMock('../js/state-sync', () => ({
            initStateSync,
            enableSync,
            disableSync
        }));

        const { ensureStartupStateReady } = require('../js/state-restore');

        window.history.replaceState({}, '', '/?location=wght:540');

        const setAxisValue = jest.fn();
        const updateAxisSliders = jest.fn();
        const autoSelectMatchingStation = jest.fn().mockResolvedValue();
        const alignTextModeEscapeStateWithCurrentStation = jest.fn();
        const applyInitialViewportFit = jest.fn().mockResolvedValue();
        const render = jest.fn();
        const glyphCanvas = {
            axesManager: {
                reconcileLocation: (location) => ({ ...location }),
                setAxisValue,
                updateAxisSliders
            },
            featuresManager: null,
            textRunEditor: null,
            outlineEditor: { active: false },
            renderer: { render },
            autoSelectMatchingStation: autoSelectMatchingStation,
            alignTextModeEscapeStateWithCurrentStation:
                alignTextModeEscapeStateWithCurrentStation,
            applyInitialViewportFit
        };

        window.stateManager = {
            editor_file: '',
            editor_text_buffer: '',
            editor_cursor_position: 0,
            editor_mode: 'text',
            editor_variation_location: {},
            editor_opentype_features_in_subset: {},
            editor_opentype_features_not_in_subset: {}
        };

        const variationListener = jest.fn();
        window.addEventListener('variationLocationChanged', variationListener);

        await ensureStartupStateReady(glyphCanvas);
        await ensureStartupStateReady(glyphCanvas);

        expect(initStateSync).toHaveBeenCalledTimes(1);
        expect(disableSync).toHaveBeenCalled();
        expect(enableSync).toHaveBeenCalledTimes(1);
        expect(glyphCanvas.hasInitializedStateSync).toBe(true);
        expect(setAxisValue).toHaveBeenCalledWith('wght', 540);
        expect(updateAxisSliders).toHaveBeenCalledTimes(1);
        expect(autoSelectMatchingStation).toHaveBeenCalledTimes(1);
        expect(
            alignTextModeEscapeStateWithCurrentStation
        ).toHaveBeenCalledTimes(1);
        expect(render).toHaveBeenCalledTimes(1);
        expect(applyInitialViewportFit).toHaveBeenCalledTimes(1);
        expect(variationListener).toHaveBeenCalledTimes(1);

        window.removeEventListener(
            'variationLocationChanged',
            variationListener
        );
        delete global.requestAnimationFrame;
        delete global.cancelAnimationFrame;
    });

    test('drops unknown axes and clamps out-of-range values from a URL location', async () => {
        jest.doMock('../js/state-sync', () => ({
            initStateSync: jest.fn(),
            enableSync: jest.fn(),
            disableSync: jest.fn()
        }));

        const { restoreStateFromUrl } = require('../js/state-restore');
        const { reconcileUserspaceLocation } = require('../js/locations');

        window.history.replaceState({}, '', '/?location=wght:5000,wdth:0');

        const setAxisValue = jest.fn();
        const glyphCanvas = {
            axesManager: {
                reconcileLocation: (location) =>
                    reconcileUserspaceLocation(location, [
                        { tag: 'wght', min: 200, max: 800, default: 400 }
                    ]),
                setAxisValue,
                updateAxisSliders: jest.fn()
            },
            featuresManager: null,
            textRunEditor: null,
            outlineEditor: null
        };
        window.stateManager = {
            editor_file: '',
            editor_mode: 'text',
            editor_variation_location: {},
            editor_opentype_features_in_subset: {},
            editor_opentype_features_not_in_subset: {}
        };

        await restoreStateFromUrl(glyphCanvas);

        expect(window.stateManager.editor_variation_location).toEqual({
            wght: 800
        });
        expect(setAxisValue.mock.calls).toEqual([['wght', 800]]);
    });

    test('restores edit mode from URL without premature overview highlight sync', async () => {
        global.requestAnimationFrame = (callback) => setTimeout(callback, 0);
        global.cancelAnimationFrame = (id) => clearTimeout(id);

        const initStateSync = jest.fn();
        const enableSync = jest.fn();
        const disableSync = jest.fn();

        jest.doMock('../js/state-sync', () => ({
            initStateSync,
            enableSync,
            disableSync
        }));

        const { restoreStateFromUrl } = require('../js/state-restore');

        window.history.replaceState({}, '', '/?text=ab&cursor=1&mode=edit');

        const selectGlyphByIndex = jest
            .fn()
            .mockImplementation(async (index) => {
                glyphCanvas.textRunEditor.selectedGlyphIndex = index;
                glyphCanvas.textRunEditor.cursorPosition = 15;
            });
        const setTextBuffer = jest.fn();
        const updateCursorVisualPosition = jest.fn();
        const fetchDrawingData = jest.fn().mockResolvedValue(undefined);
        const syncActiveGlyphFocus = jest.fn();
        const render = jest.fn();

        const glyphCanvas = {
            featuresManager: null,
            axesManager: null,
            textRunEditor: {
                textBuffer: 'ab',
                shapedGlyphs: [{}, {}],
                selectedGlyphIndex: -1,
                setTextBuffer,
                updateCursorVisualPosition,
                selectGlyphByIndex,
                applyLayoutSettingsFromState: jest.fn()
            },
            outlineEditor: {
                active: false,
                selectedDrawingId: 'layer-1',
                fetchDrawingData: fetchDrawingData,
                interpolateCurrentGlyph: jest.fn(),
                parseGlyphStack: jest.fn(() => [{ glyphName: 'b' }])
            },
            renderer: { render },
            autoSelectMatchingStation: jest.fn().mockResolvedValue(undefined),
            alignTextModeEscapeStateWithCurrentStation: jest.fn()
        };

        window.stateManager = {
            editor_file: '',
            editor_text_buffer: '',
            editor_cursor_position: 0,
            editor_mode: 'text',
            editor_variation_location: {},
            editor_opentype_features_in_subset: {},
            editor_opentype_features_not_in_subset: {}
        };
        window.glyphOverviewInstance = {
            syncActiveGlyphFocus
        };

        await restoreStateFromUrl(glyphCanvas);

        expect(selectGlyphByIndex).toHaveBeenCalledWith(1);
        expect(fetchDrawingData).toHaveBeenCalledWith(true);
        expect(glyphCanvas.outlineEditor.active).toBe(true);
        expect(window.stateManager.editor_cursor_position).toBe(1);
        // Overview highlight/scroll waits for the single fontReady overview paint.
        expect(syncActiveGlyphFocus).not.toHaveBeenCalled();

        delete global.requestAnimationFrame;
        delete global.cancelAnimationFrame;
        delete window.glyphOverviewInstance;
    });

    test('re-enables URL sync even when URL state parsing throws', async () => {
        global.requestAnimationFrame = (callback) => setTimeout(callback, 0);
        global.cancelAnimationFrame = (id) => clearTimeout(id);

        const initStateSync = jest.fn();
        const enableSync = jest.fn();
        const disableSync = jest.fn();

        jest.doMock('../js/state-sync', () => ({
            initStateSync,
            enableSync,
            disableSync
        }));
        jest.doMock('../js/url-state', () => ({
            readUrlState: jest.fn(() => {
                throw new Error('bad url state');
            }),
            decodeLocation: jest.fn(),
            decodeFeatureOverrides: jest.fn()
        }));

        const { ensureStartupStateReady } = require('../js/state-restore');

        window.stateManager = {
            editor_file: '',
            editor_text_buffer: '',
            editor_cursor_position: 0,
            editor_mode: 'text',
            editor_variation_location: {},
            editor_opentype_features_in_subset: {},
            editor_opentype_features_not_in_subset: {}
        };

        await expect(
            ensureStartupStateReady({
                axesManager: null,
                featuresManager: null,
                textRunEditor: null,
                outlineEditor: { active: false },
                renderer: null,
                autoSelectMatchingStation: jest.fn(),
                alignTextModeEscapeStateWithCurrentStation: jest.fn()
            })
        ).rejects.toThrow('bad url state');

        expect(initStateSync).toHaveBeenCalledTimes(1);
        expect(enableSync).toHaveBeenCalledTimes(1);

        delete global.requestAnimationFrame;
        delete global.cancelAnimationFrame;
    });

    test('applies restored OpenType features through the shared feature helper', async () => {
        jest.resetModules();

        const initStateSync = jest.fn();
        const enableSync = jest.fn();
        const disableSync = jest.fn();

        jest.doMock('../js/state-sync', () => ({
            initStateSync,
            enableSync,
            disableSync
        }));
        jest.unmock('../js/url-state');

        const { restoreStateFromUrl } = require('../js/state-restore');

        window.history.replaceState(
            {},
            '',
            '/?features=-liga,dlig&lang=latn:ROM'
        );

        const setFeatureOverrides = jest.fn().mockResolvedValue(undefined);
        const setLanguageFromUrlParam = jest.fn().mockReturnValue(true);
        const glyphCanvas = {
            featuresManager: {
                setFeatureOverrides,
                setLanguageFromUrlParam
            },
            axesManager: null,
            textRunEditor: null,
            outlineEditor: { active: false },
            renderer: null,
            autoSelectMatchingStation: jest.fn().mockResolvedValue(undefined),
            alignTextModeEscapeStateWithCurrentStation: jest.fn()
        };

        window.stateManager = {
            editor_file: '',
            editor_text_buffer: '',
            editor_cursor_position: 0,
            editor_mode: 'text',
            editor_variation_location: {},
            editor_opentype_features_in_subset: {},
            editor_opentype_features_not_in_subset: {},
            editor_opentype_feature_overrides: {},
            editor_opentype_language: null
        };

        await restoreStateFromUrl(glyphCanvas);

        expect(setLanguageFromUrlParam).toHaveBeenCalledWith('latn:ROM');
        expect(setFeatureOverrides).toHaveBeenCalledWith({
            liga: false,
            dlig: true
        });
    });

    test('leaves default-on features untouched when URL has no features param', async () => {
        jest.resetModules();

        jest.doMock('../js/state-sync', () => ({
            initStateSync: jest.fn(),
            enableSync: jest.fn(),
            disableSync: jest.fn()
        }));
        jest.unmock('../js/url-state');

        const { restoreStateFromUrl } = require('../js/state-restore');
        window.history.replaceState({}, '', '/?text=ş');

        const setFeatureOverrides = jest.fn().mockResolvedValue(undefined);
        const setLanguageFromUrlParam = jest.fn();
        const glyphCanvas = {
            featuresManager: {
                setFeatureOverrides,
                setLanguageFromUrlParam
            },
            axesManager: null,
            textRunEditor: null,
            outlineEditor: { active: false },
            renderer: null,
            autoSelectMatchingStation: jest.fn().mockResolvedValue(undefined),
            alignTextModeEscapeStateWithCurrentStation: jest.fn()
        };

        window.stateManager = {
            editor_file: '',
            editor_text_buffer: '',
            editor_cursor_position: 0,
            editor_mode: 'text',
            editor_variation_location: {},
            editor_opentype_features_in_subset: {},
            editor_opentype_features_not_in_subset: {},
            editor_opentype_feature_overrides: {},
            editor_opentype_language: null
        };

        await restoreStateFromUrl(glyphCanvas);

        expect(setFeatureOverrides).not.toHaveBeenCalled();
        expect(setLanguageFromUrlParam).not.toHaveBeenCalled();
    });

    test('retries URL cursor after shaping if edit restore had no glyphs', async () => {
        const initStateSync = jest.fn();
        const enableSync = jest.fn();
        const disableSync = jest.fn();

        jest.doMock('../js/state-sync', () => ({
            initStateSync,
            enableSync,
            disableSync
        }));

        const {
            restoreStateFromUrl,
            reapplyStartupCursorIfNeeded
        } = require('../js/state-restore');

        window.history.replaceState({}, '', '/?text=ab&cursor=1&mode=edit');

        const selectGlyphByIndex = jest
            .fn()
            .mockImplementation(async (index) => {
                glyphCanvas.textRunEditor.selectedGlyphIndex = index;
                glyphCanvas.textRunEditor.cursorPosition = 15;
            });

        const glyphCanvas = {
            featuresManager: null,
            axesManager: null,
            textRunEditor: {
                textBuffer: 'ab',
                shapedGlyphs: [],
                selectedGlyphIndex: -1,
                cursorPosition: 0,
                setTextBuffer: jest.fn(),
                updateCursorVisualPosition: jest.fn(),
                selectGlyphByIndex,
                applyLayoutSettingsFromState: jest.fn()
            },
            outlineEditor: {
                active: false,
                selectedDrawingId: 'layer-1',
                fetchDrawingData: jest.fn().mockResolvedValue(undefined),
                interpolateCurrentGlyph: jest.fn()
            },
            renderer: { render: jest.fn() },
            autoSelectMatchingStation: jest.fn().mockResolvedValue(undefined),
            alignTextModeEscapeStateWithCurrentStation: jest.fn()
        };

        window.stateManager = {
            editor_file: '',
            editor_text_buffer: '',
            editor_cursor_position: 0,
            editor_mode: 'text',
            editor_variation_location: {},
            editor_opentype_features_in_subset: {},
            editor_opentype_features_not_in_subset: {}
        };

        await restoreStateFromUrl(glyphCanvas);
        expect(selectGlyphByIndex).not.toHaveBeenCalled();
        expect(window.stateManager.editor_cursor_position).toBe(1);

        glyphCanvas.textRunEditor.shapedGlyphs = [{ cl: 0 }, { cl: 15 }];
        await reapplyStartupCursorIfNeeded(glyphCanvas);

        expect(selectGlyphByIndex).toHaveBeenCalledWith(1);
        expect(window.stateManager.editor_cursor_position).toBe(1);
        expect(glyphCanvas.outlineEditor.active).toBe(true);
    });

    test('drops pending URL cursor restore after live text and edit mode diverge', async () => {
        const initStateSync = jest.fn();
        const enableSync = jest.fn();
        const disableSync = jest.fn();

        jest.doMock('../js/state-sync', () => ({
            initStateSync,
            enableSync,
            disableSync
        }));

        const {
            restoreStateFromUrl,
            reapplyStartupCursorIfNeeded
        } = require('../js/state-restore');

        window.history.replaceState(
            {},
            '',
            '/?text=Hamburgevons&cursor=0&mode=text'
        );

        const selectGlyphByIndex = jest.fn();
        const updateCursorVisualPosition = jest.fn();
        const glyphCanvas = {
            featuresManager: null,
            axesManager: null,
            textRunEditor: null,
            outlineEditor: { active: false },
            renderer: { render: jest.fn() },
            autoSelectMatchingStation: jest.fn().mockResolvedValue(undefined),
            alignTextModeEscapeStateWithCurrentStation: jest.fn()
        };

        window.stateManager = {
            editor_file: '',
            editor_text_buffer: '',
            editor_cursor_position: 0,
            editor_mode: 'text',
            editor_variation_location: {},
            editor_opentype_features_in_subset: {},
            editor_opentype_features_not_in_subset: {}
        };

        await restoreStateFromUrl(glyphCanvas);

        glyphCanvas.textRunEditor = {
            textBuffer: 'oö',
            shapedGlyphs: [{ cl: 0 }, { cl: 1 }],
            selectedGlyphIndex: 0,
            cursorPosition: 0,
            setTextBuffer: jest.fn(),
            updateCursorVisualPosition,
            selectGlyphByIndex,
            applyLayoutSettingsFromState: jest.fn()
        };
        glyphCanvas.outlineEditor.active = true;
        window.stateManager.editor_mode = 'edit';
        window.stateManager.editor_text_buffer = 'oö';

        await reapplyStartupCursorIfNeeded(glyphCanvas);

        expect(selectGlyphByIndex).not.toHaveBeenCalled();
        expect(updateCursorVisualPosition).not.toHaveBeenCalled();
        expect(glyphCanvas.outlineEditor.active).toBe(true);
    });

    test('superseded ensureStartupStateReady does not mark ready or re-enable sync after resetStartupStateReady', async () => {
        const rafQueue = [];
        global.requestAnimationFrame = (callback) => {
            rafQueue.push(callback);
            return rafQueue.length;
        };
        global.cancelAnimationFrame = () => {};

        const initStateSync = jest.fn();
        const enableSync = jest.fn();
        const disableSync = jest.fn();

        jest.doMock('../js/state-sync', () => ({
            initStateSync,
            enableSync,
            disableSync
        }));

        const {
            ensureStartupStateReady,
            isStartupStateReady,
            resetStartupStateReady
        } = require('../js/state-restore');

        const applyInitialViewportFit = jest.fn().mockResolvedValue(undefined);
        const glyphCanvas = {
            axesManager: null,
            featuresManager: null,
            textRunEditor: null,
            outlineEditor: { active: false },
            renderer: { render: jest.fn() },
            autoSelectMatchingStation: jest.fn().mockResolvedValue(undefined),
            alignTextModeEscapeStateWithCurrentStation: jest.fn(),
            applyInitialViewportFit
        };
        window.stateManager = {
            editor_file: '',
            editor_text_buffer: '',
            editor_cursor_position: 0,
            editor_mode: 'text',
            editor_variation_location: {},
            editor_opentype_features_in_subset: {},
            editor_opentype_features_not_in_subset: {}
        };

        // Start Font A restore; it suspends on the first animation frame.
        const firstRestore = ensureStartupStateReady(glyphCanvas);
        await Promise.resolve();
        await Promise.resolve();
        expect(rafQueue.length).toBe(1);

        // Font B opens and resets startup state while Font A is still waiting.
        resetStartupStateReady();

        // Flush Font A's queued animation frames and settle its promise.
        while (rafQueue.length > 0) {
            const cb = rafQueue.shift();
            cb(0);
            await Promise.resolve();
            await Promise.resolve();
        }
        await firstRestore;

        expect(isStartupStateReady()).toBe(false);
        expect(enableSync).not.toHaveBeenCalled();
        expect(applyInitialViewportFit).not.toHaveBeenCalled();

        // Now Font B runs ensureStartupStateReady and completes normally.
        const secondRestore = ensureStartupStateReady(glyphCanvas);
        await Promise.resolve();
        await Promise.resolve();
        while (rafQueue.length > 0) {
            const cb = rafQueue.shift();
            cb(0);
            await Promise.resolve();
            await Promise.resolve();
        }
        await secondRestore;

        expect(isStartupStateReady()).toBe(true);
        expect(enableSync).toHaveBeenCalledTimes(1);
        expect(applyInitialViewportFit).toHaveBeenCalledTimes(1);

        delete global.requestAnimationFrame;
        delete global.cancelAnimationFrame;
    });

    test('superseded ensureStartupStateReady bails out mid-restoreStateFromUrl after resetStartupStateReady', async () => {
        global.requestAnimationFrame = (callback) => setTimeout(callback, 0);
        global.cancelAnimationFrame = (id) => clearTimeout(id);

        const initStateSync = jest.fn();
        const enableSync = jest.fn();
        const disableSync = jest.fn();

        jest.doMock('../js/state-sync', () => ({
            initStateSync,
            enableSync,
            disableSync
        }));

        const {
            ensureStartupStateReady,
            isStartupStateReady,
            resetStartupStateReady
        } = require('../js/state-restore');

        window.history.replaceState(
            {},
            '',
            '/?features=liga&location=wght:600'
        );

        let resolveFeatures;
        const setEnabledFeatures = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveFeatures = resolve;
                })
        );
        const setAxisValue = jest.fn();
        const applyInitialViewportFit = jest.fn().mockResolvedValue(undefined);
        const glyphCanvas = {
            featuresManager: {
                setFeatureOverrides: setEnabledFeatures,
                setLanguageFromUrlParam: jest.fn()
            },
            axesManager: {
                reconcileLocation: (loc) => ({ ...loc }),
                setAxisValue,
                updateAxisSliders: jest.fn()
            },
            textRunEditor: null,
            outlineEditor: { active: false },
            renderer: { render: jest.fn() },
            autoSelectMatchingStation: jest.fn().mockResolvedValue(undefined),
            alignTextModeEscapeStateWithCurrentStation: jest.fn(),
            applyInitialViewportFit
        };
        window.stateManager = {
            editor_file: '',
            editor_text_buffer: '',
            editor_cursor_position: 0,
            editor_mode: 'text',
            editor_variation_location: {},
            editor_opentype_features_in_subset: {},
            editor_opentype_features_not_in_subset: {},
            editor_opentype_feature_overrides: {},
            editor_opentype_language: null
        };

        const firstRestore = ensureStartupStateReady(glyphCanvas);
        expect(setEnabledFeatures).toHaveBeenCalledWith({ liga: true });

        resetStartupStateReady();
        resolveFeatures();
        await firstRestore;

        expect(setAxisValue).not.toHaveBeenCalled();
        expect(applyInitialViewportFit).not.toHaveBeenCalled();
        expect(enableSync).not.toHaveBeenCalled();
        expect(isStartupStateReady()).toBe(false);

        delete global.requestAnimationFrame;
        delete global.cancelAnimationFrame;
    });
});
