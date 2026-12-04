/**
 * Explicit live kerning preview lifecycle (`SY-1`):
 * - `flushLiveKerningPreview()` commits pending keyboard kerning nudges and
 *   cancels armed timers so no late write fires after undo/redo or cloud save.
 * - `cancelLiveKerningPreview()` clears armed timers without committing to a
 *   detached station (e.g. on font switch or destroy).
 * - `stageLiveKerningPreview() === false` transitions cleanly back to
 *   `awaiting-commit` without leaking a fallback timer.
 * - `flushPendingCloudSaveMutations()` flushes live kerning previews alongside
 *   keyboard outline preview commits.
 */

const { GlyphCanvas } = require('../js/glyph-canvas');
const fontManagerModule = require('../js/font-manager');
const fontManager = fontManagerModule.default ?? fontManagerModule.fontManager;
const {
    flushPendingCloudSaveMutations
} = require('../js/filesystem-plugins/plugins/cloud-plugin-support');

function createLiveKerningHarness({ stageResult = true } = {}) {
    const writes = [];
    const canvas = Object.create(GlyphCanvas.prototype);
    canvas._liveKerningPreview = { kind: 'idle' };
    canvas.textModeKerningHandleDrag = null;
    canvas.propertyPanel = null;
    canvas.getTextModeKerningDraftScopeKey = () => 'm1:ltr';
    canvas.writeTextModeKerningPairValue = jest.fn(
        (station, firstKey, secondKey, value, isRTL, options) => {
            writes.push({
                stationId: station.id,
                firstKey,
                secondKey,
                value,
                isRTL,
                options
            });
        }
    );
    canvas.updatePropertyPanel = jest.fn();
    canvas.focusCanvasForTextModeKerning = jest.fn();
    canvas.render = jest.fn();

    const currentFontSpy = jest
        .spyOn(fontManager, 'currentFont', 'get')
        .mockReturnValue({
            requestRecompileWithoutDataChange: jest.fn()
        });
    const stageSpy = jest
        .spyOn(fontManager, 'stageLiveKerningPreview')
        .mockImplementation(() => stageResult);
    const setContextSpy = jest
        .spyOn(fontManager, 'setEditingCompileContext')
        .mockImplementation(() => {});

    const context = {
        status: 'ready',
        station: { id: 'm1' },
        selectedFirstKey: 'A',
        selectedSecondKey: 'V',
        selectedValue: -20,
        isRTL: false
    };

    const cleanup = () => {
        canvas.cancelLiveKerningPreview();
        currentFontSpy.mockRestore();
        stageSpy.mockRestore();
        setContextSpy.mockRestore();
    };

    return { canvas, context, writes, cleanup };
}

describe('GlyphCanvas live kerning preview explicit state machine', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    test('flushLiveKerningPreview commits immediately and clears armed timers', () => {
        const { canvas, context, writes, cleanup } = createLiveKerningHarness();
        try {
            canvas.pushLiveKerningPreview('m1:ltr:A|V', -30, context, {
                isDrag: false,
                focusCanvas: false
            });
            expect(canvas._liveKerningPreview.kind).toBe('compiling');
            expect(canvas.hasActiveLiveKerningPreview()).toBe(true);

            canvas.flushLiveKerningPreview();

            expect(canvas._liveKerningPreview.kind).toBe('idle');
            expect(canvas.hasActiveLiveKerningPreview()).toBe(false);
            expect(writes).toHaveLength(1);
            expect(writes[0].value).toBe(-30);
            expect(writes[0].options).toEqual({ fullCatchUpCompile: true });

            // Advancing past both fallback and commit debounce timers must not re-commit.
            jest.advanceTimersByTime(5000);
            expect(writes).toHaveLength(1);
        } finally {
            cleanup();
        }
    });

    test('cancelLiveKerningPreview clears timers without writing to detached station', () => {
        const { canvas, context, writes, cleanup } = createLiveKerningHarness();
        try {
            canvas.pushLiveKerningPreview('m1:ltr:A|V', -45, context, {
                isDrag: false,
                focusCanvas: false
            });
            expect(canvas._liveKerningPreview.kind).toBe('compiling');

            canvas.cancelLiveKerningPreview();

            expect(canvas._liveKerningPreview.kind).toBe('idle');
            jest.advanceTimersByTime(5000);
            expect(writes).toHaveLength(0);
        } finally {
            cleanup();
        }
    });

    test('stageLiveKerningPreview returning false stays in awaiting-commit with no fallback timer leak', () => {
        const { canvas, context, writes, cleanup } = createLiveKerningHarness({
            stageResult: false
        });
        try {
            canvas.pushLiveKerningPreview('m1:ltr:A|V', -10, context, {
                isDrag: false,
                focusCanvas: false
            });
            expect(canvas._liveKerningPreview.kind).toBe('awaiting-commit');
            expect('fallbackTimer' in canvas._liveKerningPreview).toBe(false);

            // Commit debounce still commits the pending kerning value cleanly.
            jest.advanceTimersByTime(1000);
            expect(canvas._liveKerningPreview.kind).toBe('idle');
            expect(writes).toHaveLength(1);
            expect(writes[0].value).toBe(-10);
        } finally {
            cleanup();
        }
    });

    test('flushPendingCloudSaveMutations flushes live kerning preview before keyboard outline preview', async () => {
        const order = [];
        const prevGlyphCanvas = window.glyphCanvas;
        window.glyphCanvas = {
            flushLiveKerningPreview: jest.fn(() => {
                order.push('kerning');
            }),
            outlineEditor: {
                flushPendingKeyboardPreviewCommit: jest.fn(async () => {
                    order.push('outline');
                })
            }
        };
        try {
            await flushPendingCloudSaveMutations();
            expect(order).toEqual(['kerning', 'outline']);
        } finally {
            window.glyphCanvas = prevGlyphCanvas;
        }
    });
});
