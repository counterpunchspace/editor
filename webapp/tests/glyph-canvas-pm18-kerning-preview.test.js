const { GlyphCanvas } = require('../js/glyph-canvas.ts');
const fontManagerModule = require('../js/font-manager.ts');

describe('PM-18: commitLiveKerningPreview re-checks font/bridge/station after sparse hydration and reverts overlay if stale', () => {
    test('reverts overlay and skips write if font changed during async sparse hydration', async () => {
        const gc = Object.create(GlyphCanvas.prototype);
        const station = { id: 'M1', kerning: { 'a:o': 0 } };
        const fontModel1 = {
            stations: [station],
            findStation: (id) => (id === 'M1' ? station : null)
        };
        const font1 = {
            fontModel: fontModel1,
            requestRecompileWithoutDataChange: jest.fn()
        };
        const font2 = {
            fontModel: { stations: [], findStation: () => null },
            requestRecompileWithoutDataChange: jest.fn()
        };
        const bridge1 = {
            listSparseKerningWriteBlockers: () => ['a']
        };

        let resolveHydrate;
        const hydratePromise = new Promise((resolve) => {
            resolveHydrate = resolve;
        });

        const fm = fontManagerModule.default || window.fontManager;
        const clearOverlaySpy = jest
            .spyOn(fm, 'clearLiveDragPreview')
            .mockImplementation(() => {});
        let activeFont = font1;
        const currentFontSpy = jest
            .spyOn(fm, 'currentFont', 'get')
            .mockImplementation(() => activeFont);

        const prevWindowFm = window.fontManager;
        const prevBridge = window.patchSyncEngine;
        window.fontManager = {
            get currentFont() {
                return activeFont;
            },
            isLocalSparseFont: () => true,
            ensureLocalGlyphsHydrated: jest.fn(() => hydratePromise)
        };
        window.patchSyncEngine = bridge1;

        gc.writeTextModeKerningPairValue = jest.fn();
        gc.refreshPropertyPanelForTextModeKerning = jest.fn();
        gc._liveKerningPreview = {
            kind: 'scheduled',
            commitTimer: null,
            session: {
                station,
                firstKey: 'a',
                secondKey: 'o',
                targetValue: -20,
                isRTL: false,
                focusCanvas: false
            }
        };

        try {
            const p = gc.flushLiveKerningPreview();
            expect(p).toBeInstanceOf(Promise);
            // Switch active font while hydration is in flight.
            activeFont = font2;
            resolveHydrate();
            await p;

            expect(gc.writeTextModeKerningPairValue).not.toHaveBeenCalled();
            expect(clearOverlaySpy).toHaveBeenCalled();
            expect(font2.requestRecompileWithoutDataChange).toHaveBeenCalled();
        } finally {
            clearOverlaySpy.mockRestore();
            currentFontSpy.mockRestore();
            if (prevWindowFm === undefined) delete window.fontManager;
            else window.fontManager = prevWindowFm;
            if (prevBridge === undefined) delete window.patchSyncEngine;
            else window.patchSyncEngine = prevBridge;
        }
    });

    test('reverts overlay and skips write if station was deleted during async sparse hydration', async () => {
        const gc = Object.create(GlyphCanvas.prototype);
        const station = { id: 'M1', kerning: { 'a:o': 0 } };
        let stationAlive = true;
        const fontModel = {
            stations: [station],
            findStation: (id) => (stationAlive && id === 'M1' ? station : null)
        };
        const font = {
            fontModel,
            requestRecompileWithoutDataChange: jest.fn()
        };
        const bridge = {
            listSparseKerningWriteBlockers: () => ['a']
        };

        let resolveHydrate;
        const hydratePromise = new Promise((resolve) => {
            resolveHydrate = resolve;
        });

        const fm = fontManagerModule.default || window.fontManager;
        const clearOverlaySpy = jest
            .spyOn(fm, 'clearLiveDragPreview')
            .mockImplementation(() => {});
        const currentFontSpy = jest
            .spyOn(fm, 'currentFont', 'get')
            .mockReturnValue(font);

        const prevWindowFm = window.fontManager;
        const prevBridge = window.patchSyncEngine;
        window.fontManager = {
            currentFont: font,
            isLocalSparseFont: () => true,
            ensureLocalGlyphsHydrated: jest.fn(() => hydratePromise)
        };
        window.patchSyncEngine = bridge;

        gc.writeTextModeKerningPairValue = jest.fn();
        gc.refreshPropertyPanelForTextModeKerning = jest.fn();
        gc._liveKerningPreview = {
            kind: 'scheduled',
            commitTimer: null,
            session: {
                station,
                firstKey: 'a',
                secondKey: 'o',
                targetValue: -35,
                isRTL: false,
                focusCanvas: false
            }
        };

        try {
            const p = gc.flushLiveKerningPreview();
            stationAlive = false;
            resolveHydrate();
            await p;

            expect(gc.writeTextModeKerningPairValue).not.toHaveBeenCalled();
            expect(clearOverlaySpy).toHaveBeenCalled();
            expect(font.requestRecompileWithoutDataChange).toHaveBeenCalled();
        } finally {
            clearOverlaySpy.mockRestore();
            currentFontSpy.mockRestore();
            if (prevWindowFm === undefined) delete window.fontManager;
            else window.fontManager = prevWindowFm;
            if (prevBridge === undefined) delete window.patchSyncEngine;
            else window.patchSyncEngine = prevBridge;
        }
    });
});
