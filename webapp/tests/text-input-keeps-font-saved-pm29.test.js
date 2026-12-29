/** PM-29: text typed on the canvas is not an edit to the font. */
const { freshState } = require('./helpers/document-state');
const { GlyphCanvas } = require('../js/glyph-canvas.ts');
const { default: fontManager, OpenedFont } = require('../js/font-manager');

test('the full compile after typing leaves the font saved', () => {
    jest.useFakeTimers();
    const font = Object.assign(Object.create(OpenedFont.prototype), {
        sourcePlugin: { getId: () => 'disk' },
        documentState: freshState(),
        compileRequestVersion: 7,
        needsRecompile: false,
        fontModel: {
            glyphs: [
                { drawings: [{ components: [{ location: { wght: 500 } }] }] }
            ]
        }
    });
    jest.spyOn(fontManager, 'currentFont', 'get').mockReturnValue(font);
    jest.spyOn(fontManager, 'isReady').mockReturnValue(true);
    fontManager.lastCompilationMode = 'text-input';
    const checkAndSchedule = jest.fn();
    window.autoCompileManager = { checkAndSchedule };
    const canvas = Object.assign(Object.create(GlyphCanvas.prototype), {
        _liveKerningPreview: { kind: 'idle' },
        textModeKerningHandleDrag: null,
        textInputFullCompileTimer: null
    });

    canvas.scheduleTextInputFullCompile();
    jest.runAllTimers();

    expect(checkAndSchedule).toHaveBeenCalledTimes(1);
    expect(font.needsRecompile).toBe(true);
    expect(font.compileRequestVersion).toBe(8);
    expect(font.documentState.isUnsaved).toBe(false);
    expect(font.documentState.changeVersion).toBe(0);
    jest.useRealTimers();
    jest.restoreAllMocks();
});
