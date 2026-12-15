const { OutlineEditor } = require('../js/glyph-canvas/outline-editor.ts');
const babelfontModel = require('../js/babelfont-model.ts');
const fontManagerModule = require('../js/font-manager.ts');

describe('PM-14: rebuildAutomaticCompositesForCurrentEditedGlyph reconciles remote fields, suppresses recording, and guards optional anchors/guides', () => {
    test('reconciles pending remote fields, wraps syncFromEditorDrawingData in withSuppressedModelRecording, and omits unguarded guides/empty anchors', () => {
        const editor = Object.create(OutlineEditor.prototype);
        const workingDrawing = {
            id: 'M1',
            width: 500,
            height: 0,
            vertWidth: undefined,
            shapes: [{ Path: { nodes: [], closed: true } }],
            anchors: [],
            guides: [{ pos: { x: 0, y: 100, angle: 0 } }],
            format_specific: {}
        };
        editor._dragType = 'point';
        editor.selectedDrawingId = 'M1';
        editor.glyphStack = '';
        editor.glyphCanvas = { getCurrentGlyphName: () => 'a' };
        editor.getCurrentDrawingDataFromStack = () => workingDrawing;

        let suppressedDepth = 0;
        let suppressedDuringSync = false;
        let syncedPayload = null;
        const origWithSuppressed = babelfontModel.withSuppressedModelRecording;
        const suppressSpy = jest
            .spyOn(babelfontModel, 'withSuppressedModelRecording')
            .mockImplementation((fn) => {
                suppressedDepth += 1;
                try {
                    return origWithSuppressed(fn);
                } finally {
                    suppressedDepth -= 1;
                }
            });
        const drawingModel = {
            id: 'M1',
            toJSON: () => ({ id: 'M1', width: 500, shapes: [] }), // no anchors/guides arrays
            syncFromEditorDrawingData: jest.fn((payload) => {
                suppressedDuringSync = suppressedDepth > 0;
                syncedPayload = payload;
            })
        };
        const glyphModel = {
            name: 'a',
            findDrawingById: (id) => (id === 'M1' ? drawingModel : null)
        };
        const fontModel = {
            findGlyph: (name) => (name === 'a' ? glyphModel : null),
            rebuildAutomaticCompositesForGlyphs: jest.fn(() => ['adieresis'])
        };
        const fm = fontManagerModule.default || window.fontManager;
        const currentFontSpy = jest
            .spyOn(fm, 'currentFont', 'get')
            .mockReturnValue({ fontModel });

        const reconcileSpy = jest.fn();
        editor._reconcilePendingRemoteDrawingFieldsBeforeDragSave =
            reconcileSpy;

        try {
            const affected =
                editor.rebuildAutomaticCompositesForCurrentEditedGlyph();

            expect(reconcileSpy).toHaveBeenCalledTimes(1);
            expect(reconcileSpy).toHaveBeenCalledWith(
                workingDrawing,
                drawingModel
            );
            expect(
                drawingModel.syncFromEditorDrawingData
            ).toHaveBeenCalledTimes(1);
            expect(suppressedDuringSync).toBe(true);
            // Neither empty anchors (when model has no anchors) nor guides
            // (when _dragType !== 'guide') should be pushed into sync payload.
            expect('anchors' in syncedPayload).toBe(false);
            expect('guides' in syncedPayload).toBe(false);
            expect(Array.from(affected)).toEqual(
                expect.arrayContaining(['a', 'adieresis'])
            );
        } finally {
            suppressSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });
});
