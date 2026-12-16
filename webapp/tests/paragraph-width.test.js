const {
    DEFAULT_PASTE_COLUMN_EM_WIDTH,
    defaultPasteParagraphWidthForUpm,
    layoutParagraphsToVisualLines,
    visualLineRangeAt
} = require('../js/glyph-canvas/text-run-layout');
const { TextRunEditor } = require('../js/glyph-canvas/textrun');
const { GlyphCanvas } = require('../js/glyph-canvas');
const { ViewportManager } = require('../js/glyph-canvas/viewport');
const {
    PARAGRAPH_HANDLE_TOP_OFFSET_PX,
    PARAGRAPH_HANDLE_VIEWPORT_INSET,
    computeDraggedParagraphColumn,
    computeVisibleParagraphWidthHandles,
    hitTestParagraphWidthHandles
} = require('../js/glyph-canvas/paragraph-width-handles');

function makeLtrGlyphs(text, advance = 500) {
    const glyphs = [];
    let paragraphIndex = 0;
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '\n') {
            paragraphIndex++;
            continue;
        }
        glyphs.push({
            cl: i,
            ax: text[i] === ' ' ? 250 : advance,
            dx: 0,
            dy: 0,
            paragraphIndex,
            lineIndex: paragraphIndex
        });
    }
    return glyphs;
}

describe('paragraph wrapping and reflow', () => {
    test('wraps LTR words into visual lines within column width', () => {
        const text = 'ab cd ef';
        // Each letter = 500, space = 250 → 'ab' = 1000, 'ab cd' = 2250, 'ef' = 1000
        const glyphs = makeLtrGlyphs(text, 500);
        const result = layoutParagraphsToVisualLines(text, glyphs, {
            paragraphWidth: 2300,
            paragraphOriginX: 100,
            usedLineHeight: 1000,
            align: 'left'
        });

        expect(result.visualLines).toHaveLength(2);
        expect(result.visualLines[0]).toMatchObject({
            lineIndex: 0,
            paragraphIndex: 0,
            start: 0,
            end: 6,
            isWrappedEnd: true,
            originX: 100,
            baselineY: 0
        });
        expect(result.visualLines[1]).toMatchObject({
            lineIndex: 1,
            paragraphIndex: 0,
            start: 6,
            end: 8,
            isWrappedEnd: false,
            originX: 100,
            baselineY: -1000
        });
        expect(result.columnLeft).toBe(100);
        expect(result.columnRight).toBe(2400);
        expect(glyphs[0].xPosition).toBe(100);
        expect(glyphs[6].lineIndex).toBe(1);
        expect(glyphs[6].xPosition).toBe(100);
        expect(glyphs[6].baselineY).toBe(-1000);
    });

    test('right and center alignment use column width and ignore trailing space', () => {
        const text = 'ab cd';
        // 'ab ' = 1000 ink + 250 space, 'cd' = 1000 ink
        const glyphs = makeLtrGlyphs(text, 500);
        const rightResult = layoutParagraphsToVisualLines(text, glyphs, {
            paragraphWidth: 1500,
            paragraphOriginX: 200,
            usedLineHeight: 1000,
            align: 'right'
        });
        // Line 0 inkWidth = 1000 inside [200, 1700] → ink originX = 700
        expect(rightResult.visualLines[0].originX).toBe(700);
        expect(rightResult.visualLines[1].originX).toBe(700);

        const centerResult = layoutParagraphsToVisualLines(text, glyphs, {
            paragraphWidth: 1500,
            paragraphOriginX: 200,
            usedLineHeight: 1000,
            align: 'center'
        });
        // Line 0 inkWidth = 1000 inside [200, 1700] → ink originX = 450
        expect(centerResult.visualLines[0].originX).toBe(450);
        expect(centerResult.visualLines[1].originX).toBe(450);
    });

    test('breaks an unbreakable word wider than paragraphWidth at cluster boundaries', () => {
        const text = 'abcdef';
        const glyphs = makeLtrGlyphs(text, 500);
        const result = layoutParagraphsToVisualLines(text, glyphs, {
            paragraphWidth: 1100,
            paragraphOriginX: 0,
            usedLineHeight: 1000,
            align: 'left'
        });

        expect(result.visualLines).toHaveLength(3);
        expect(result.visualLines.map((l) => [l.start, l.end])).toEqual([
            [0, 2],
            [2, 4],
            [4, 6]
        ]);
    });

    test('wraps RTL paragraphs in logical order while preserving visual glyph order per line', () => {
        // Logical text: word1 "اب" (0..2), space (2..3), word2 "جد" (3..5)
        // HarfBuzz + BiDi visual array order is reversed: [د(4), ج(3), ' '(2), ب(1), ا(0)]
        const text = 'اب جد';
        const glyphs = [
            { cl: 4, ax: 500, dx: 0, dy: 0, paragraphIndex: 0, lineIndex: 0 },
            { cl: 3, ax: 500, dx: 0, dy: 0, paragraphIndex: 0, lineIndex: 0 },
            { cl: 2, ax: 250, dx: 0, dy: 0, paragraphIndex: 0, lineIndex: 0 },
            { cl: 1, ax: 500, dx: 0, dy: 0, paragraphIndex: 0, lineIndex: 0 },
            { cl: 0, ax: 500, dx: 0, dy: 0, paragraphIndex: 0, lineIndex: 0 }
        ];
        const result = layoutParagraphsToVisualLines(text, glyphs, {
            paragraphWidth: 1500,
            paragraphOriginX: 0,
            usedLineHeight: 1000,
            align: 'right',
            isPositionRTL: () => true
        });

        expect(result.visualLines).toHaveLength(2);
        // Logical word1 ("اب" + trailing space) sits on visual line 0; word2 ("جد") on visual line 1
        expect(glyphs[3].lineIndex).toBe(0);
        expect(glyphs[4].lineIndex).toBe(0);
        expect(glyphs[0].lineIndex).toBe(1);
        expect(glyphs[1].lineIndex).toBe(1);
        // Right-aligned ink on visual line 0 ends flush at columnRight = 1500
        // Visual order on line 0: space(250) at [250..500], ب(500) at [500..1000], ا(500) at [1000..1500]
        expect(glyphs[4].xPosition + glyphs[4].ax).toBe(1500);
        expect(glyphs[1].xPosition + glyphs[1].ax).toBe(1500);
    });

    test('visualLineRangeAt maps soft-wrap boundary position to the following visual line', () => {
        const text = 'ab cd';
        const glyphs = makeLtrGlyphs(text, 500);
        const result = layoutParagraphsToVisualLines(text, glyphs, {
            paragraphWidth: 1500,
            paragraphOriginX: 0,
            usedLineHeight: 1000,
            align: 'left'
        });

        expect(
            visualLineRangeAt(result.visualLines, 2, text.length).lineIndex
        ).toBe(0);
        expect(
            visualLineRangeAt(result.visualLines, 3, text.length).lineIndex
        ).toBe(1);
        expect(
            visualLineRangeAt(result.visualLines, 5, text.length).lineIndex
        ).toBe(1);
    });
});

describe('paragraph width handles', () => {
    test('originless resize: right drag pins left, left drag pins right', () => {
        const rightDrag = computeDraggedParagraphColumn({
            side: 'right',
            startLeft: 200,
            startWidth: 3000,
            deltaFontX: -400,
            upm: 1000
        });
        expect(rightDrag).toEqual({ left: 200, width: 2600, right: 2800 });

        const leftDrag = computeDraggedParagraphColumn({
            side: 'left',
            startLeft: 200,
            startWidth: 3000,
            deltaFontX: 500,
            upm: 1000
        });
        expect(leftDrag).toEqual({ left: 700, width: 2500, right: 3200 });

        // Left drag clamps to minimum width without crossing right edge
        const clampedLeft = computeDraggedParagraphColumn({
            side: 'left',
            startLeft: 200,
            startWidth: 3000,
            deltaFontX: 4000,
            upm: 1000
        });
        expect(clampedLeft.right).toBe(3200);
        expect(clampedLeft.width).toBe(500);
        expect(clampedLeft.left).toBe(2700);
    });

    test('places two handles slightly above each non-empty paragraph and slides down inside viewport margin frame', () => {
        const paragraphs = [
            {
                paragraphIndex: 0,
                start: 0,
                end: 10,
                newlineIndex: 10,
                firstVisualLineIndex: 0,
                lastVisualLineIndex: 2,
                naturalWidth: 4000,
                maxVisualLineWidth: 2000,
                isEmpty: false
            },
            {
                paragraphIndex: 1,
                start: 11,
                end: 11,
                newlineIndex: 11,
                firstVisualLineIndex: 3,
                lastVisualLineIndex: 3,
                naturalWidth: 0,
                maxVisualLineWidth: 0,
                isEmpty: true
            },
            {
                paragraphIndex: 2,
                start: 12,
                end: 20,
                newlineIndex: null,
                firstVisualLineIndex: 4,
                lastVisualLineIndex: 4,
                naturalWidth: 2000,
                maxVisualLineWidth: 2000,
                isEmpty: false
            }
        ];

        // Case 1: paragraph 0 top is visible inside viewport → sits slightly above ascender (800)
        const visibleHandles = computeVisibleParagraphWidthHandles({
            paragraphs,
            columnLeft: 100,
            columnRight: 2100,
            usedLineHeight: 1000,
            highestMetricY: 800,
            lowestMetricY: -200,
            viewport: { scale: 0.1, panX: 50, panY: 200 },
            contentFrame: {
                left: 0,
                top: 20,
                right: 800,
                bottom: 700,
                width: 800,
                height: 680
            },
            isExplicitWidth: true
        });
        // 2 non-empty paragraphs → 4 handles (skips empty paragraph 1)
        expect(visibleHandles).toHaveLength(4);
        const p0Left = visibleHandles.find(
            (h) => h.paragraphIndex === 0 && h.side === 'left'
        );
        const p0Right = visibleHandles.find(
            (h) => h.paragraphIndex === 0 && h.side === 'right'
        );
        expect(p0Left.x).toBe(100);
        expect(p0Right.x).toBe(2100);
        // topMetricScreenY = -800 * 0.1 + 200 = 120; desired = 120 - TOP_OFFSET
        expect(p0Left.screenY).toBeCloseTo(
            120 - PARAGRAPH_HANDLE_TOP_OFFSET_PX,
            4
        );
        expect(p0Left.isPinnedToViewport).toBe(false);

        // Case 2: panned down so paragraph 0 top scrolls above viewport top (20)
        const slidingHandles = computeVisibleParagraphWidthHandles({
            paragraphs,
            columnLeft: 100,
            columnRight: 2100,
            usedLineHeight: 1000,
            highestMetricY: 800,
            lowestMetricY: -200,
            viewport: { scale: 0.1, panX: 50, panY: 10 },
            contentFrame: {
                left: 0,
                top: 20,
                right: 800,
                bottom: 700,
                width: 800,
                height: 680
            },
            isExplicitWidth: true
        });
        const slidLeft = slidingHandles.find(
            (h) => h.paragraphIndex === 0 && h.side === 'left'
        );
        // Clamped to contentFrame.top + PARAGRAPH_HANDLE_VIEWPORT_INSET = 30
        expect(slidLeft.screenY).toBe(20 + PARAGRAPH_HANDLE_VIEWPORT_INSET);
        expect(slidLeft.isPinnedToViewport).toBe(true);

        // Hit test matches nearest handle within radius
        const hit = hitTestParagraphWidthHandles(
            slidingHandles,
            slidLeft.screenX + 3,
            slidLeft.screenY - 2
        );
        expect(hit).toEqual(slidLeft);
    });
});

describe('paste default column width and cursor centering', () => {
    function createStubbedTextRunEditor(upm = 1000) {
        const editor = Object.create(TextRunEditor.prototype);
        editor.textBuffer = '';
        editor.shapedGlyphs = [];
        editor.visualLines = [];
        editor.paragraphLayouts = [];
        editor.paragraphWidth = null;
        editor.paragraphOriginX = 0;
        editor.columnWidth = 0;
        editor.textAlign = 'left';
        editor.lineHeightPercent = 100;
        editor.cursorPosition = 0;
        editor.cursorX = 0;
        editor.cursorY = 0;
        editor.clusterMap = [];
        editor.layoutVersion = 0;
        editor.selectionStart = null;
        editor.selectionEnd = null;
        editor.typedCodepointsAwaitingCompile = new Set();
        editor.editingFontNameToGid = new Map();
        editor.pendingPanToCursorAfterCompile = false;
        editor.pendingCenterCursorAfterCompile = false;
        editor.pendingApplyDefaultPasteWidth = false;
        editor._shapingDeferredSince = null;
        editor._shapingDeferralTimer = null;
        editor.events = [];
        editor.call = jest.fn((event, ...args) => {
            editor.events.push([event, ...args]);
        });
        editor.getUsedLineHeight = () => upm;
        editor.isPositionRTL = () => false;
        editor.saveTextBuffer = jest.fn();
        editor.shapeText = jest.fn(() => {
            editor.shapedGlyphs = makeLtrGlyphs(editor.textBuffer, 500);
            editor.applyMultilineLayout();
            editor.buildClusterMap();
            editor.updateCursorVisualPosition();
        });
        return editor;
    }

    const prevFontModel = global.window?.currentFontModel;
    const prevFontManager = global.window?.fontManager;

    afterEach(() => {
        if (global.window) {
            global.window.currentFontModel = prevFontModel;
            global.window.fontManager = prevFontManager;
        }
    });

    test('defaultPasteParagraphWidthForUpm uses 15 em (~36 pt on A4)', () => {
        expect(DEFAULT_PASTE_COLUMN_EM_WIDTH).toBe(15);
        expect(defaultPasteParagraphWidthForUpm(1000)).toBe(15000);
        expect(defaultPasteParagraphWidthForUpm(2048)).toBe(30720);
        expect(defaultPasteParagraphWidthForUpm(undefined)).toBe(15000);
    });

    test('pasting long text into an unconstrained paragraph sets the default column width and emits paste cursor event', () => {
        global.window.currentFontModel = { upm: 1000 };
        global.window.fontManager = {
            needsEditingCompileForText: () => false
        };
        const editor = createStubbedTextRunEditor(1000);
        const longText = 'word '.repeat(25).trim(); // ~62,000 units > 15,000

        editor.insertText(longText, { isPaste: true });

        expect(editor.paragraphWidth).toBe(15000);
        expect(editor.visualLines.length).toBeGreaterThan(2);
        expect(editor.pendingApplyDefaultPasteWidth).toBe(false);
        expect(editor.pendingCenterCursorAfterCompile).toBe(false);
        expect(editor.events.some(([ev]) => ev === 'layoutchanged')).toBe(true);
        expect(
            editor.events.some(
                ([ev, reason]) => ev === 'cursormoved' && reason === 'paste'
            )
        ).toBe(true);
    });

    test('pasting short text leaves unconstrained paragraph width unset', () => {
        global.window.currentFontModel = { upm: 1000 };
        global.window.fontManager = {
            needsEditingCompileForText: () => false
        };
        const editor = createStubbedTextRunEditor(1000);

        editor.insertText('Hello world', { isPaste: true });

        expect(editor.paragraphWidth).toBeNull();
        expect(editor.visualLines).toHaveLength(1);
    });

    test('pasting long text preserves an existing custom paragraph width', () => {
        global.window.currentFontModel = { upm: 1000 };
        global.window.fontManager = {
            needsEditingCompileForText: () => false
        };
        const editor = createStubbedTextRunEditor(1000);
        editor.paragraphWidth = 9000;

        editor.insertText('word '.repeat(20).trim(), { isPaste: true });

        expect(editor.paragraphWidth).toBe(9000);
    });

    test('pasting while a compile is required waits for compiled glyphs before locking default width and keeps post-compile center pending', () => {
        let needsCompile = true;
        global.window.currentFontModel = { upm: 1000 };
        global.window.fontManager = {
            needsEditingCompileForText: () => needsCompile
        };
        const editor = createStubbedTextRunEditor(1000);
        const longText = 'word '.repeat(25).trim();

        editor.insertText(longText, { isPaste: true });

        // Still awaiting compile: width not locked yet, post-compile center armed
        expect(editor.paragraphWidth).toBeNull();
        expect(editor.pendingApplyDefaultPasteWidth).toBe(true);
        expect(editor.pendingCenterCursorAfterCompile).toBe(true);

        // Compile finishes and triggers post-compile reshape
        needsCompile = false;
        editor.shapeText(true);

        expect(editor.paragraphWidth).toBe(15000);
        expect(editor.pendingApplyDefaultPasteWidth).toBe(false);
        expect(editor.visualLines.length).toBeGreaterThan(2);
    });

    test('applies default paste width when editingFontNameToGid contains all text codepoints even if needsEditingCompileForText stays true', () => {
        global.window.currentFontModel = {
            upm: 1000,
            findGlyphByCodepoint: (cp) => ({
                name: `g${cp}`,
                exported: true
            })
        };
        global.window.fontManager = {
            // Simulates an unhydrated stylistic-set glyph (e.g. one.ss05)
            // keeping needsEditingCompileForText true after text compile.
            needsEditingCompileForText: () => true
        };
        const editor = createStubbedTextRunEditor(1000);
        const longText = 'word '.repeat(25).trim();
        for (const ch of longText) {
            const cp = ch.codePointAt(0);
            if (cp > 0x20) {
                editor.editingFontNameToGid.set(`g${cp}`, 1);
            }
        }

        editor.insertText(longText, { isPaste: true });

        expect(editor.paragraphWidth).toBe(15000);
        expect(editor.pendingApplyDefaultPasteWidth).toBe(false);
        expect(editor.pendingCenterCursorAfterCompile).toBe(false);
        expect(editor.visualLines.length).toBeGreaterThan(2);
    });

    test('centerCursorInViewport places cursor dead-center at any zoom level', () => {
        const scales = [0.01, 0.06, 0.5];
        const rect = {
            left: 40,
            top: 30,
            right: 940,
            bottom: 530,
            width: 900,
            height: 500
        };
        const band = { lowest: -250, highest: 750 }; // midpoint = +250

        for (const scale of scales) {
            const vm = new ViewportManager(980, 560, {
                emitGlobalEvent: false
            });
            vm.scale = scale;
            vm.panX = -12345;
            vm.panY = 54321;
            const cancelSpy = jest.spyOn(vm, 'cancelAnimation');

            const canvas = Object.create(GlyphCanvas.prototype);
            canvas.outlineEditor = { active: false };
            canvas.viewportManager = vm;
            canvas.textRunEditor = { cursorX: 8400, cursorY: -18000 };
            canvas.getCanvasContentFrame = () => rect;
            canvas.getTextModeVerticalMetricsBand = () => band;
            canvas.editorTabs = null;
            canvas.render = jest.fn();

            const centered = canvas.centerCursorInViewport();

            expect(centered).toBe(true);
            expect(cancelSpy).toHaveBeenCalled();
            expect(canvas.render).toHaveBeenCalledTimes(1);

            const screenCenter = vm.fontToScreenCoordinates(
                8400,
                -18000 + (band.highest + band.lowest) / 2
            );
            expect(screenCenter.x).toBeCloseTo(rect.left + rect.width / 2, 6);
            expect(screenCenter.y).toBeCloseTo(rect.top + rect.height / 2, 6);
        }
    });
});
