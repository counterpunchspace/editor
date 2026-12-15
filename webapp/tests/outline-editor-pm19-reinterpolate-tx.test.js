const { OutlineEditor } = require('../js/glyph-canvas/outline-editor.ts');
const fontManagerModule = require('../js/font-manager.ts');

describe('PM-19: reinterpolateDrawing does not call endTransaction after abortTransaction', () => {
    test('calls abortTransaction once and never endTransaction when font becomes stale mid-reinterpolate', async () => {
        const editor = Object.create(OutlineEditor.prototype);
        const drawing = {
            id: 'M1',
            station: { type: 'DefaultForMaster', master: 'M1' },
            location: null,
            toJSON: () => ({ id: 'M1', width: 500, shapes: [] })
        };
        const glyph = {
            name: 'a',
            findDrawingById: (id) => (id === 'M1' ? drawing : null),
            removeDrawingById: jest.fn()
        };
        const fontModel = {
            findGlyph: (name) => (name === 'a' ? glyph : null),
            resolveGlyphView: (name) => (name === 'a' ? glyph : null),
            findStation: () => ({ id: 'M1', location: {} })
        };
        const fontAtStart = { fontModel };
        const fontAfterSwitch = { fontModel: { findGlyph: () => null } };
        let activeFont = fontAtStart;

        const fm = fontManagerModule.default || window.fontManager;
        const currentFontSpy = jest
            .spyOn(fm, 'currentFont', 'get')
            .mockImplementation(() => activeFont);

        const bridge = {
            beginTransaction: jest.fn(),
            abortTransaction: jest.fn(),
            endTransaction: jest.fn()
        };
        const prevBridge = window.patchSyncEngine;
        window.patchSyncEngine = bridge;

        editor.selectedDrawingId = 'M1';
        editor.glyphStack = '';
        editor.glyphCanvas = { getCurrentGlyphName: () => 'a' };
        editor.getUserspaceLocationForDrawing = () => ({ wght: 400 });
        editor.checkOutlineWriteAllowed = () => true;
        editor.copyDrawingDataForStoredDrawing = (d) => d;
        editor.materializeStoredInterpolatedDrawing = jest.fn(() => drawing);
        editor.refreshAfterStructuralDrawingEdit = jest.fn(async () => {
            // Switch active font while refreshAfterStructuralDrawingEdit awaits.
            activeFont = fontAfterSwitch;
        });

        try {
            const result = await editor.reinterpolateDrawingById('M1', {
                glyphName: 'a'
            });
            expect(result).toBeNull();
            expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.endTransaction).not.toHaveBeenCalled();
        } finally {
            currentFontSpy.mockRestore();
            if (prevBridge === undefined) delete window.patchSyncEngine;
            else window.patchSyncEngine = prevBridge;
        }
    });
});
