const {
    layoutParagraphsToVisualLines,
    visualLineRangeAt
} = require('../js/glyph-canvas/text-run-layout');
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
