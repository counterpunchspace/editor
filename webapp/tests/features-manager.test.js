jest.mock('../js/opentype-table-reader', () => ({
    ...jest.requireActual('../js/opentype-table-reader'),
    get_stylistic_set_names: jest.fn(() => JSON.stringify({})),
    get_font_features_with_tables: jest.fn(() => JSON.stringify({})),
    get_font_language_systems: jest.fn(() => JSON.stringify({}))
}));

describe('FeaturesManager setEnabledFeatures', () => {
    let FeaturesManager;
    let originalRequestAnimationFrame;

    const flushUi = async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
    };

    beforeEach(() => {
        jest.resetModules();
        document.body.innerHTML = '';
        originalRequestAnimationFrame = window.requestAnimationFrame;
        window.requestAnimationFrame = (callback) => {
            callback(0);
            return 1;
        };
        window.currentFontModel = {
            features: {
                features: [
                    ['dlig', 'feature dlig { sub a by a.alt; } dlig;'],
                    ['liga', 'feature liga { sub f i by fi; } liga;']
                ]
            },
            analyzeFeatureTables: jest.fn((tag) => ({
                hasGSUB: tag === 'dlig' || tag === 'liga',
                hasGPOS: false
            }))
        };

        ({ FeaturesManager } = require('../js/glyph-canvas/features'));
    });

    afterEach(() => {
        window.requestAnimationFrame = originalRequestAnimationFrame;
        delete window.currentFontModel;
    });

    test('reuses feature button clicks for assistant-style bulk updates', async () => {
        const manager = new FeaturesManager();
        const changeSpy = jest.fn();
        manager.on('change', changeSpy);

        document.body.appendChild(manager.createFeaturesSection());

        await manager.updateFeaturesUI();
        await flushUi();

        const ligaButton = manager.featuresSection.querySelector(
            'button[data-feature-tag="liga"]'
        );
        const dligButton = manager.featuresSection.querySelector(
            'button[data-feature-tag="dlig"]'
        );

        expect(ligaButton.classList.contains('enabled')).toBe(true);
        expect(dligButton.classList.contains('enabled')).toBe(false);

        await manager.setEnabledFeatures(['dlig']);

        expect(manager.featureSettings.liga).toBe(false);
        expect(manager.featureSettings.dlig).toBe(true);
        expect(ligaButton.classList.contains('enabled')).toBe(false);
        expect(dligButton.classList.contains('enabled')).toBe(true);
        expect(changeSpy).toHaveBeenCalledTimes(1);
    });

    test('shows compiled stylistic set names instead of the generic label', async () => {
        window.currentFontModel.features.features.push([
            'ss03',
            'feature ss03 { sub a by a.ss03; } ss03;'
        ]);
        window.currentFontModel.analyzeFeatureTables.mockImplementation(
            (tag) => ({
                hasGSUB: tag === 'dlig' || tag === 'liga' || tag === 'ss03',
                hasGPOS: false
            })
        );

        const {
            get_stylistic_set_names,
            get_font_features_with_tables
        } = require('../js/opentype-table-reader');
        get_stylistic_set_names.mockReturnValue(
            JSON.stringify({ ss03: 'Geometric a g' })
        );
        get_font_features_with_tables.mockReturnValue(
            JSON.stringify({
                liga: ['GSUB'],
                dlig: ['GSUB'],
                ss03: ['GSUB']
            })
        );

        const manager = new FeaturesManager();
        manager.editingFontBytes = new Uint8Array([1, 2, 3]);
        document.body.appendChild(manager.createFeaturesSection());

        await manager.updateFeaturesUI();
        await flushUi();

        const ss03Row = manager.featuresSection.querySelector(
            'button[data-feature-tag="ss03"]'
        )?.parentElement;
        const ss03Name = ss03Row?.querySelector('.tag-description');

        expect(ss03Name?.textContent).toBe('Geometric a g');
        expect(ss03Name?.classList.contains('custom-name')).toBe(true);
    });

    test('uses source featureNames when the set is missing from the subset', async () => {
        window.currentFontModel.features.features.push([
            'ss03',
            {
                code: 'featureNames {\n  name 1 "Geometric a g";\n  name 3 "Geometric a g";\n};\nsub a by a.ss03;'
            }
        ]);
        window.currentFontModel.analyzeFeatureTables.mockImplementation(
            (tag) => ({
                hasGSUB: tag === 'dlig' || tag === 'liga' || tag === 'ss03',
                hasGPOS: false
            })
        );

        const {
            get_stylistic_set_names,
            get_font_features_with_tables
        } = require('../js/opentype-table-reader');
        get_stylistic_set_names.mockReturnValue(JSON.stringify({}));
        get_font_features_with_tables.mockReturnValue(
            JSON.stringify({
                liga: ['GSUB'],
                dlig: ['GSUB']
            })
        );

        const manager = new FeaturesManager();
        manager.editingFontBytes = new Uint8Array([1, 2, 3]);
        document.body.appendChild(manager.createFeaturesSection());

        await manager.updateFeaturesUI();
        await flushUi();

        const ss03Row = manager.featuresSection.querySelector(
            'button[data-feature-tag="ss03"]'
        )?.parentElement;
        const ss03Name = ss03Row?.querySelector('.tag-description');
        const ss03Button = ss03Row?.querySelector(
            'button[data-feature-tag="ss03"]'
        );

        expect(ss03Name?.textContent).toBe('Geometric a g');
        expect(ss03Name?.classList.contains('custom-name')).toBe(true);
        expect(ss03Button?.disabled).toBe(true);
        expect(ss03Row?.classList.contains('unavailable')).toBe(true);
    });

    test('uses Glyphs labels when featureNames are absent and the set is missing from the subset', async () => {
        window.currentFontModel.features.features.push([
            'ss01',
            {
                code: 'sub meem-ar by meem-ar.ss01;',
                format_specific: {
                    'com.schriftgestalt.Glyphs.labels': [
                        { language: 'ENG', value: 'Alternate meem' }
                    ]
                }
            }
        ]);
        window.currentFontModel.analyzeFeatureTables.mockImplementation(
            (tag) => ({
                hasGSUB: true,
                hasGPOS: false
            })
        );

        const {
            get_stylistic_set_names,
            get_font_features_with_tables
        } = require('../js/opentype-table-reader');
        get_stylistic_set_names.mockReturnValue(JSON.stringify({}));
        get_font_features_with_tables.mockReturnValue(
            JSON.stringify({
                liga: ['GSUB'],
                dlig: ['GSUB']
            })
        );

        const manager = new FeaturesManager();
        manager.editingFontBytes = new Uint8Array([1, 2, 3]);
        document.body.appendChild(manager.createFeaturesSection());

        await manager.updateFeaturesUI();
        await flushUi();

        const ss01Row = manager.featuresSection.querySelector(
            'button[data-feature-tag="ss01"]'
        )?.parentElement;
        const ss01Name = ss01Row?.querySelector('.tag-description');

        expect(ss01Name?.textContent).toBe('Alternate meem');
        expect(ss01Name?.classList.contains('custom-name')).toBe(true);
        expect(ss01Row?.classList.contains('unavailable')).toBe(true);
    });

    test('prefers compiled names for sets that are in the subset over source names', async () => {
        window.currentFontModel.features.features.push([
            'ss03',
            {
                code: 'featureNames {\n  name 3 "From source";\n};\nsub a by a.ss03;'
            }
        ]);
        window.currentFontModel.analyzeFeatureTables.mockImplementation(
            (tag) => ({
                hasGSUB: true,
                hasGPOS: false
            })
        );

        const {
            get_stylistic_set_names,
            get_font_features_with_tables
        } = require('../js/opentype-table-reader');
        get_stylistic_set_names.mockReturnValue(
            JSON.stringify({ ss03: 'From binary' })
        );
        get_font_features_with_tables.mockReturnValue(
            JSON.stringify({
                liga: ['GSUB'],
                dlig: ['GSUB'],
                ss03: ['GSUB']
            })
        );

        const manager = new FeaturesManager();
        manager.editingFontBytes = new Uint8Array([1, 2, 3]);
        document.body.appendChild(manager.createFeaturesSection());

        await manager.updateFeaturesUI();
        await flushUi();

        const ss03Name = manager.featuresSection
            .querySelector('button[data-feature-tag="ss03"]')
            ?.parentElement?.querySelector('.tag-description');

        expect(ss03Name?.textContent).toBe('From binary');
    });

    test('enables URL-restored features even when the subset button is disabled', async () => {
        const {
            get_font_features_with_tables
        } = require('../js/opentype-table-reader');
        get_font_features_with_tables.mockReturnValue(
            JSON.stringify({
                liga: ['GSUB']
            })
        );

        const manager = new FeaturesManager();
        manager.editingFontBytes = new Uint8Array([1, 2, 3]);
        const changeSpy = jest.fn();
        manager.on('change', changeSpy);
        document.body.appendChild(manager.createFeaturesSection());

        await manager.updateFeaturesUI();
        await flushUi();

        const dligButton = manager.featuresSection.querySelector(
            'button[data-feature-tag="dlig"]'
        );
        expect(dligButton.disabled).toBe(true);

        await manager.setEnabledFeatures(['dlig']);

        expect(manager.featureSettings.dlig).toBe(true);
        expect(dligButton.classList.contains('enabled')).toBe(true);
        expect(changeSpy).toHaveBeenCalledTimes(1);
    });

    test('reset() clears previous font feature toggles and default states on font switch', async () => {
        const manager = new FeaturesManager();
        document.body.appendChild(manager.createFeaturesSection());

        await manager.updateFeaturesUI();
        await flushUi();

        // Toggle Font A's features away from defaults: liga off, dlig on.
        await manager.setEnabledFeatures(['dlig']);
        expect(manager.featureSettings).toEqual({ dlig: true, liga: false });
        expect(manager.featureResetButton.disabled).toBe(false);

        // Simulate replacing the open font with Font B (only liga).
        manager.reset();
        expect(manager.featureSettings).toEqual({});
        expect(manager.defaultFeatureSettings).toEqual({});
        expect(manager.featureAvailabilityInEditingSubset).toEqual({});
        expect(manager.editingFontBytes).toBeNull();
        expect(manager.featureResetButton).toBeNull();
        expect(manager.featuresSection.children.length).toBe(0);

        window.currentFontModel = {
            features: {
                features: [['liga', 'feature liga { sub f i by fi; } liga;']]
            },
            analyzeFeatureTables: jest.fn(() => ({
                hasGSUB: true,
                hasGPOS: false
            }))
        };

        await manager.updateFeaturesUI();
        await flushUi();

        expect(manager.featureSettings).toEqual({ liga: true });
        expect(manager.getHarfBuzzFeatures()).toBe('liga=1');
        expect(manager.featureResetButton.disabled).toBe(true);
    });

    test('reset() invalidates in-flight updateFeaturesUI requestAnimationFrame callbacks', async () => {
        const queuedFrames = [];
        window.requestAnimationFrame = (callback) => {
            queuedFrames.push(callback);
            return queuedFrames.length;
        };

        const manager = new FeaturesManager();
        document.body.appendChild(manager.createFeaturesSection());

        await manager.updateFeaturesUI();
        expect(queuedFrames.length).toBe(1);

        // Font switch occurs before the queued animation frame paints Font A's buttons.
        manager.reset();

        while (queuedFrames.length) {
            queuedFrames.shift()(0);
        }

        expect(manager.featuresSection.children.length).toBe(0);
        expect(manager.featureResetButton).toBeNull();
    });

    test('aborted updateFeaturesUI rAF does not detach live featureResetButton (PM-44)', async () => {
        const queuedFrames = [];
        window.requestAnimationFrame = (callback) => {
            queuedFrames.push(callback);
            return queuedFrames.length;
        };

        const manager = new FeaturesManager();
        document.body.appendChild(manager.createFeaturesSection());

        // 1. Initial render mounts the live reset button.
        await manager.updateFeaturesUI();
        queuedFrames.shift()(0);
        const liveResetButton = manager.featureResetButton;
        expect(liveResetButton).not.toBeNull();
        expect(manager.featuresSection.contains(liveResetButton)).toBe(true);

        // 2. Trigger a full rebuild with a new feature, queueing an rAF,
        //    then supersede it with a fast-path update for the original set.
        window.currentFontModel.features.features.push([
            'smcp',
            'feature smcp { sub a by a.sc; } smcp;'
        ]);
        await manager.updateFeaturesUI();
        expect(queuedFrames.length).toBe(1);
        // Before rAF commits, featureResetButton must still point to the live DOM button.
        expect(manager.featureResetButton).toBe(liveResetButton);

        window.currentFontModel.features.features.pop();
        await manager.updateFeaturesUI();
        queuedFrames.shift()(0);

        expect(manager.featureResetButton).toBe(liveResetButton);
        expect(
            manager.featuresSection.contains(manager.featureResetButton)
        ).toBe(true);
    });

    test('resetForOpenedFontReplacement delegates to featuresManager.reset() even without featuresSection', () => {
        const { GlyphCanvas } = require('../js/glyph-canvas');
        const resetSpy = jest.fn();
        const fakeCanvas = {
            isUpdatingPropertiesUI: false,
            outlineEditor: {
                active: false,
                selectedDrawingId: null,
                glyphStack: '',
                clearState: jest.fn(),
                clearDrawingSelectionStateCache: jest.fn()
            },
            endParagraphWidthHandleDrag: jest.fn(),
            textRunEditor: null,
            propertiesSection: null,
            axesSection: null,
            axesManager: { variationSettings: { wght: 700 } },
            featuresManager: {
                featuresSection: null,
                reset: resetSpy
            },
            dispatchModeActivationEvent: jest.fn(),
            render: jest.fn()
        };

        GlyphCanvas.prototype.resetForOpenedFontReplacement.call(fakeCanvas);

        expect(resetSpy).toHaveBeenCalledTimes(1);
    });

    test('hides language picker when font only has trivial default language systems', async () => {
        const {
            get_font_features_with_tables,
            get_font_language_systems
        } = require('../js/opentype-table-reader');
        get_font_features_with_tables.mockReturnValue(
            JSON.stringify({ liga: ['GSUB'], dlig: ['GSUB'] })
        );
        get_font_language_systems.mockReturnValue(
            JSON.stringify({ DFLT: { dflt: ['liga', 'dlig'] } })
        );

        const manager = new FeaturesManager();
        manager.editingFontBytes = new Uint8Array([1, 2, 3]);
        document.body.appendChild(manager.createFeaturesSection());

        await manager.updateFeaturesUI();
        await flushUi();

        expect(
            manager.featuresSection.querySelector('.editor-language-picker')
        ).toBeNull();
        expect(manager.getHarfBuzzShapingOptions()).toEqual({});
    });

    test('renders grouped language picker, dims unavailable features, and keeps Reset independent', async () => {
        window.currentFontModel.features.prefixes = {
            Languagesystems: {
                code: 'languagesystem DFLT dflt;\nlanguagesystem latn dflt;\nlanguagesystem latn TRK;\nlanguagesystem cyrl dflt;\nlanguagesystem cyrl BGR;'
            }
        };
        const {
            get_font_features_with_tables,
            get_font_language_systems
        } = require('../js/opentype-table-reader');
        get_font_features_with_tables.mockReturnValue(
            JSON.stringify({ liga: ['GSUB'], dlig: ['GSUB'] })
        );
        get_font_language_systems.mockReturnValue(
            JSON.stringify({
                DFLT: { dflt: ['liga', 'dlig'] },
                latn: { dflt: ['liga', 'dlig'], TRK: ['liga'] },
                cyrl: { dflt: ['liga'], BGR: ['liga'] }
            })
        );

        const manager = new FeaturesManager();
        manager.editingFontBytes = new Uint8Array([1, 2, 3]);
        const changeSpy = jest.fn();
        manager.on('change', changeSpy);
        document.body.appendChild(manager.createFeaturesSection());

        await manager.updateFeaturesUI();
        await flushUi();

        const select = manager.featuresSection.querySelector(
            '.editor-language-picker'
        );
        expect(select).not.toBeNull();
        expect(select.value).toBe('auto');

        // Selecting Latin -> Turkish sets hybrid shaping options and dims dlig.
        select.value = 'lang:latn:TRK';
        select.dispatchEvent(new Event('change'));
        await flushUi();

        expect(manager.getHarfBuzzShapingOptions()).toEqual({
            script: 'ot-hybrid:latn',
            language: 'ot:TRK'
        });
        expect(changeSpy).toHaveBeenCalledTimes(1);

        const dligButton = manager.featuresSection.querySelector(
            'button[data-feature-tag="dlig"]'
        );
        const ligaButton = manager.featuresSection.querySelector(
            'button[data-feature-tag="liga"]'
        );
        expect(dligButton.disabled).toBe(true);
        expect(dligButton.parentElement.classList.contains('unavailable')).toBe(
            true
        );
        expect(dligButton.title).toContain('Turkish');
        expect(ligaButton.disabled).toBe(false);

        // Reset button stays disabled when only language changed, and resetting
        // OpenType features preserves the chosen language.
        expect(manager.featureResetButton.disabled).toBe(true);
        ligaButton.click();
        expect(manager.featureSettings.liga).toBe(false);
        expect(manager.featureResetButton.disabled).toBe(false);

        manager.featureResetButton.click();
        expect(manager.featureSettings.liga).toBe(true);
        expect(manager.languageSelection).toEqual({
            kind: 'language',
            script: 'latn',
            language: 'TRK'
        });

        // Selecting a writing-script default uses strict script override.
        select.value = 'script:DFLT';
        select.dispatchEvent(new Event('change'));
        await flushUi();
        expect(manager.getHarfBuzzShapingOptions()).toEqual({
            script: 'ot:DFLT'
        });
    });

    test('keeps language picker visible even when font has no discretionary features', async () => {
        window.currentFontModel.features = {
            prefixes: {
                Languagesystems: {
                    code: 'languagesystem DFLT dflt;\nlanguagesystem latn dflt;\nlanguagesystem latn TRK;'
                }
            },
            features: [
                [
                    'ccmp',
                    'feature ccmp { script latn; language TRK; sub i by i.trk; } ccmp;'
                ]
            ]
        };
        const {
            get_font_features_with_tables,
            get_font_language_systems
        } = require('../js/opentype-table-reader');
        get_font_features_with_tables.mockReturnValue(
            JSON.stringify({ ccmp: ['GSUB'] })
        );
        get_font_language_systems.mockReturnValue(
            JSON.stringify({
                DFLT: { dflt: [] },
                latn: { dflt: ['ccmp'], TRK: ['ccmp'] }
            })
        );

        const manager = new FeaturesManager();
        manager.editingFontBytes = new Uint8Array([1, 2, 3]);
        document.body.appendChild(manager.createFeaturesSection());

        await manager.updateFeaturesUI();
        await flushUi();

        const select = manager.featuresSection.querySelector(
            '.editor-language-picker'
        );
        expect(select).not.toBeNull();
        expect(
            manager.featuresSection.querySelector('.feature-reset-button')
        ).toBeNull();
    });

    test('treats locl as non-discretionary and computes delta feature overrides', async () => {
        window.currentFontModel.features.features.push([
            'locl',
            'feature locl { script latn; language ROM; sub scedilla by scommaaccent; } locl;'
        ]);

        const manager = new FeaturesManager();
        document.body.appendChild(manager.createFeaturesSection());

        await manager.updateFeaturesUI();
        await flushUi();

        // locl is not exposed as a discretionary sidebar button.
        expect(
            manager.featuresSection.querySelector(
                'button[data-feature-tag="locl"]'
            )
        ).toBeNull();
        expect(manager.getFeatureOverrides()).toEqual({});

        // Applying delta overrides preserves unspecified defaults (liga stays on).
        await manager.setFeatureOverrides({ dlig: true });
        expect(manager.featureSettings.liga).toBe(true);
        expect(manager.featureSettings.dlig).toBe(true);
        expect(manager.getFeatureOverrides()).toEqual({ dlig: true });

        // Explicitly turning off a default-on feature records a false override.
        await manager.setFeatureOverrides({ liga: false });
        expect(manager.getFeatureOverrides()).toEqual({
            liga: false,
            dlig: true
        });
    });
});
