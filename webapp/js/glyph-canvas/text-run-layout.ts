/** Line layout helpers for multiline text runs. */

export const DEFAULT_LINE_HEIGHT_PERCENT = 100;
export const DEFAULT_TEXT_ALIGN = 'left' as const;

export type TextAlign = 'left' | 'center' | 'right';

export type TextLineRange = {
    lineIndex: number;
    start: number;
    end: number;
    newlineIndex: number | null;
};

export type ShapedGlyphLayoutFields = {
    ax?: number;
    dx?: number;
    dy?: number;
    cl?: number;
    paragraphIndex?: number;
    lineIndex?: number;
    lineOriginX?: number;
    baselineY?: number;
    xPosition?: number;
    explicitGlyphName?: string;
    explicitTokenEnd?: number;
};

export type VisualLineInfo = {
    lineIndex: number;
    paragraphIndex: number;
    start: number;
    end: number;
    newlineIndex: number | null;
    isWrappedEnd: boolean;
    width: number;
    inkWidth: number;
    originX: number;
    baselineY: number;
};

export type ParagraphLayoutInfo = {
    paragraphIndex: number;
    start: number;
    end: number;
    newlineIndex: number | null;
    firstVisualLineIndex: number;
    lastVisualLineIndex: number;
    naturalWidth: number;
    maxVisualLineWidth: number;
    isEmpty: boolean;
};

export type ParagraphLayoutResult = {
    visualLines: VisualLineInfo[];
    paragraphs: ParagraphLayoutInfo[];
    columnLeft: number;
    columnWidth: number;
    columnRight: number;
    naturalMaxWidth: number;
};

export type GlyphWorldPosition = {
    xPosition: number;
    xOffset: number;
    yOffset: number;
    baselineY: number;
    lineIndex: number;
};

export const MIN_PARAGRAPH_WIDTH_EM_RATIO = 0.5;
export const MIN_PARAGRAPH_WIDTH_UNITS = 200;
/**
 * Default column width applied when pasting long text into an unconstrained
 * paragraph: roughly 36 pt text on an A4 page width (~540 pt / 36 pt = 15 em).
 */
export const DEFAULT_PASTE_COLUMN_EM_WIDTH = 15;

export function minParagraphWidthForUpm(upm: unknown): number {
    return Math.max(
        MIN_PARAGRAPH_WIDTH_UNITS,
        Math.round(computeEmLineHeightUnit(upm) * MIN_PARAGRAPH_WIDTH_EM_RATIO)
    );
}

export function defaultPasteParagraphWidthForUpm(upm: unknown): number {
    return Math.round(
        computeEmLineHeightUnit(upm) * DEFAULT_PASTE_COLUMN_EM_WIDTH
    );
}

export function parseParagraphWidth(value: unknown): number | null {
    if (value === null || value === undefined || value === '') {
        return null;
    }
    const numeric =
        typeof value === 'number' ? value : Number.parseFloat(String(value));
    if (!Number.isFinite(numeric) || numeric <= 0) {
        return null;
    }
    return numeric;
}

export function isTextAlign(value: unknown): value is TextAlign {
    return value === 'left' || value === 'center' || value === 'right';
}

export function parseLineHeightPercent(value: unknown): number | null {
    const numeric =
        typeof value === 'number' ? value : Number.parseFloat(String(value));
    if (!Number.isFinite(numeric)) {
        return null;
    }
    return numeric;
}

export function normalizeTextNewlines(text: string): string {
    return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function splitTextLines(text: string): TextLineRange[] {
    const lines: TextLineRange[] = [];
    let start = 0;
    let lineIndex = 0;

    for (let i = 0; i <= text.length; i++) {
        if (i === text.length || text[i] === '\n') {
            lines.push({
                lineIndex,
                start,
                end: i,
                newlineIndex: i < text.length ? i : null
            });
            lineIndex += 1;
            start = i + 1;
        }
    }

    if (lines.length === 0) {
        lines.push({
            lineIndex: 0,
            start: 0,
            end: 0,
            newlineIndex: null
        });
    }

    return lines;
}

export function lineRangeAt(text: string, position: number): TextLineRange {
    const lines = splitTextLines(text);
    const clamped = Math.max(0, Math.min(position, text.length));
    for (const line of lines) {
        const lineEnd =
            line.newlineIndex !== null ? line.newlineIndex : line.end;
        if (clamped <= lineEnd) {
            return line;
        }
    }
    return lines[lines.length - 1];
}

export function computeEmLineHeightUnit(upm: unknown): number {
    const numeric =
        typeof upm === 'number' ? upm : Number.parseFloat(String(upm));
    if (Number.isFinite(numeric) && numeric > 0) {
        return numeric;
    }
    return 1000;
}

export function computeUsedLineHeight(unit: number, percent: number): number {
    if (!Number.isFinite(unit) || !Number.isFinite(percent)) {
        return 0;
    }
    return unit * (percent / 100);
}

export function lineOriginX(
    align: TextAlign,
    lineWidth: number,
    maxWidth: number
): number {
    if (align === 'center') {
        return (maxWidth - lineWidth) / 2;
    }
    if (align === 'right') {
        return maxWidth - lineWidth;
    }
    return 0;
}

export function lineBaselineY(
    lineIndex: number,
    usedLineHeight: number
): number {
    if (lineIndex === 0 || usedLineHeight === 0) {
        return 0;
    }
    return -lineIndex * usedLineHeight;
}

export function applyLineLayoutToGlyphs<T extends ShapedGlyphLayoutFields>(
    glyphs: T[],
    lineCount: number,
    usedLineHeight: number,
    align: TextAlign
): void {
    const widths = new Array(lineCount).fill(0);
    for (const glyph of glyphs) {
        const lineIndex = glyph.lineIndex ?? 0;
        if (lineIndex < 0 || lineIndex >= lineCount) {
            continue;
        }
        widths[lineIndex] += glyph.ax || 0;
    }

    const maxWidth = widths.reduce((max, width) => Math.max(max, width), 0);
    const origins = widths.map((width) => lineOriginX(align, width, maxWidth));
    const penX = origins.slice();

    for (const glyph of glyphs) {
        const lineIndex = glyph.lineIndex ?? 0;
        const origin = origins[lineIndex] ?? 0;
        glyph.baselineY = lineBaselineY(lineIndex, usedLineHeight);
        glyph.lineOriginX = origin;
        const currentX = penX[lineIndex] ?? origin;
        glyph.xPosition = currentX;
        penX[lineIndex] = currentX + (glyph.ax || 0);
    }
}

export function getShapedGlyphPosition(
    shapedGlyphs: ShapedGlyphLayoutFields[] | null | undefined,
    glyphIndex: number
): GlyphWorldPosition {
    if (!Array.isArray(shapedGlyphs) || shapedGlyphs.length === 0) {
        return {
            xPosition: 0,
            xOffset: 0,
            yOffset: 0,
            baselineY: 0,
            lineIndex: 0
        };
    }

    const safeGlyphIndex = Math.max(0, glyphIndex);
    const inRange = safeGlyphIndex < shapedGlyphs.length;
    const glyph =
        shapedGlyphs[Math.min(safeGlyphIndex, shapedGlyphs.length - 1)];
    const lineIndex = glyph?.lineIndex ?? 0;
    const lineOriginXValue = glyph?.lineOriginX ?? 0;
    const baselineY = glyph?.baselineY ?? 0;
    let xPosition: number;

    if (
        inRange &&
        typeof glyph?.xPosition === 'number' &&
        Number.isFinite(glyph.xPosition)
    ) {
        xPosition = glyph.xPosition;
    } else if (
        !inRange &&
        typeof glyph?.xPosition === 'number' &&
        Number.isFinite(glyph.xPosition)
    ) {
        xPosition = glyph.xPosition + (glyph.ax || 0);
    } else {
        const maxAdvanceIndex = Math.min(safeGlyphIndex, shapedGlyphs.length);
        xPosition = lineOriginXValue;
        for (let i = 0; i < maxAdvanceIndex; i++) {
            const previousGlyph = shapedGlyphs[i];
            if ((previousGlyph?.lineIndex ?? 0) !== lineIndex) {
                continue;
            }
            xPosition += previousGlyph?.ax || 0;
        }
    }

    return {
        xPosition,
        xOffset: glyph?.dx || 0,
        yOffset: (glyph?.dy || 0) + baselineY,
        baselineY,
        lineIndex
    };
}

export function findLineIndexForFontY(
    glyphY: number,
    lineCount: number,
    usedLineHeight: number
): number {
    if (lineCount <= 1) {
        return 0;
    }
    if (!(usedLineHeight > 0)) {
        return 0;
    }

    let bestIndex = 0;
    let bestDistance = Infinity;
    for (let i = 0; i < lineCount; i++) {
        const distance = Math.abs(glyphY - lineBaselineY(i, usedLineHeight));
        if (distance < bestDistance) {
            bestDistance = distance;
            bestIndex = i;
        }
    }
    return bestIndex;
}

export function visualLineRangeAt(
    visualLines: VisualLineInfo[],
    position: number,
    textLength: number
): VisualLineInfo {
    if (visualLines.length === 0) {
        return {
            lineIndex: 0,
            paragraphIndex: 0,
            start: 0,
            end: 0,
            newlineIndex: null,
            isWrappedEnd: false,
            width: 0,
            inkWidth: 0,
            originX: 0,
            baselineY: 0
        };
    }
    const clamped = Math.max(0, Math.min(position, textLength));
    for (let i = 0; i < visualLines.length; i++) {
        const line = visualLines[i];
        if (line.isWrappedEnd) {
            if (clamped < line.end) {
                return line;
            }
        } else {
            const lineEnd =
                line.newlineIndex !== null ? line.newlineIndex : line.end;
            if (clamped <= lineEnd) {
                return line;
            }
        }
    }
    return visualLines[visualLines.length - 1];
}

function isBreakableSpaceRange(
    text: string,
    start: number,
    end: number
): boolean {
    if (start < 0 || end <= start || start >= text.length) {
        return false;
    }
    const clampedEnd = Math.min(end, text.length);
    for (let i = start; i < clampedEnd; i++) {
        const ch = text.charCodeAt(i);
        // Space, tab, zero-width space, or common Unicode breakable spaces (U+2000..U+200B, U+3000)
        const isSpace =
            ch === 0x20 ||
            ch === 0x09 ||
            (ch >= 0x2000 && ch <= 0x200b) ||
            ch === 0x3000;
        if (!isSpace) {
            return false;
        }
    }
    return true;
}

function isHyphenBreakAfterRange(
    text: string,
    start: number,
    end: number
): boolean {
    if (start < 0 || end <= start || end - 1 >= text.length) {
        return false;
    }
    const ch = text.charCodeAt(end - 1);
    return ch === 0x2d || ch === 0x2010 || ch === 0x00ad;
}

interface LogicalCluster<T extends ShapedGlyphLayoutFields> {
    start: number;
    end: number;
    glyphs: T[];
    width: number;
    isSpace: boolean;
    isBreakAfter: boolean;
    isRTL: boolean;
}

/**
 * Lay out shaped glyphs into wrapped visual lines and paragraphs inside an
 * originless column `[paragraphOriginX, paragraphOriginX + columnWidth]`.
 *
 * Preserves the caller's `glyphs` array order (no reordering of `shapedGlyphs`
 * indices) while setting `paragraphIndex`, `lineIndex`, `lineOriginX`,
 * `baselineY`, and `xPosition` on every glyph.
 */
export function layoutParagraphsToVisualLines<
    T extends ShapedGlyphLayoutFields
>(
    text: string,
    glyphs: T[],
    options: {
        paragraphWidth: number | null;
        paragraphOriginX?: number;
        usedLineHeight: number;
        align: TextAlign;
        isPositionRTL?: (rawPos: number) => boolean;
    }
): ParagraphLayoutResult {
    const paragraphs = splitTextLines(text || '');
    const wrapWidth =
        options.paragraphWidth !== null &&
        Number.isFinite(options.paragraphWidth) &&
        options.paragraphWidth > 0
            ? options.paragraphWidth
            : null;
    const originXBase =
        typeof options.paragraphOriginX === 'number' &&
        Number.isFinite(options.paragraphOriginX)
            ? options.paragraphOriginX
            : 0;
    const usedLineHeight = options.usedLineHeight;
    const align = options.align;
    const isPositionRTL = options.isPositionRTL;

    const glyphsByParagraph: T[][] = paragraphs.map(() => []);
    for (let i = 0; i < glyphs.length; i++) {
        const glyph = glyphs[i];
        let pIdx = glyph.paragraphIndex;
        if (pIdx === undefined || pIdx < 0 || pIdx >= paragraphs.length) {
            const cl = glyph.cl ?? 0;
            // Fallback: locate paragraph by raw cluster index
            pIdx = 0;
            for (let k = 0; k < paragraphs.length; k++) {
                const p = paragraphs[k];
                const pEnd = p.newlineIndex !== null ? p.newlineIndex : p.end;
                if (cl <= pEnd) {
                    pIdx = k;
                    break;
                }
                pIdx = k;
            }
            glyph.paragraphIndex = pIdx;
        }
        glyphsByParagraph[pIdx].push(glyph);
    }

    type DraftVisualLine = {
        lineIndex: number;
        paragraphIndex: number;
        start: number;
        end: number;
        newlineIndex: number | null;
        isWrappedEnd: boolean;
        totalWidth: number;
        inkWidth: number;
        leftTrim: number;
    };

    const draftLines: DraftVisualLine[] = [];
    const paragraphLayouts: ParagraphLayoutInfo[] = [];
    let naturalMaxWidth = 0;

    for (let pIdx = 0; pIdx < paragraphs.length; pIdx++) {
        const para = paragraphs[pIdx];
        const paraGlyphs = glyphsByParagraph[pIdx];
        const firstVisualLineIndex = draftLines.length;

        if (paraGlyphs.length === 0) {
            const lineIndex = draftLines.length;
            draftLines.push({
                lineIndex,
                paragraphIndex: pIdx,
                start: para.start,
                end: para.end,
                newlineIndex: para.newlineIndex,
                isWrappedEnd: false,
                totalWidth: 0,
                inkWidth: 0,
                leftTrim: 0
            });
            paragraphLayouts.push({
                paragraphIndex: pIdx,
                start: para.start,
                end: para.end,
                newlineIndex: para.newlineIndex,
                firstVisualLineIndex,
                lastVisualLineIndex: lineIndex,
                naturalWidth: 0,
                maxVisualLineWidth: 0,
                isEmpty: para.end <= para.start
            });
            continue;
        }

        // Fast path when unconstrained: 1 visual line per paragraph, no sorting needed.
        if (wrapWidth === null) {
            const lineIndex = draftLines.length;
            let totalWidth = 0;
            for (let i = 0; i < paraGlyphs.length; i++) {
                const g = paraGlyphs[i];
                g.lineIndex = lineIndex;
                totalWidth += g.ax || 0;
            }
            naturalMaxWidth = Math.max(naturalMaxWidth, totalWidth);
            draftLines.push({
                lineIndex,
                paragraphIndex: pIdx,
                start: para.start,
                end: para.end,
                newlineIndex: para.newlineIndex,
                isWrappedEnd: false,
                totalWidth,
                inkWidth: totalWidth,
                leftTrim: 0
            });
            paragraphLayouts.push({
                paragraphIndex: pIdx,
                start: para.start,
                end: para.end,
                newlineIndex: para.newlineIndex,
                firstVisualLineIndex,
                lastVisualLineIndex: lineIndex,
                naturalWidth: totalWidth,
                maxVisualLineWidth: totalWidth,
                isEmpty: false
            });
            continue;
        }

        // Build logical clusters sorted by ascending `cl`.
        // Fast check: if glyphs are already monotonic non-decreasing in `cl`
        // (pure LTR), group in a single linear pass without a Map or sort.
        let monotonic = true;
        let prevCl = -1;
        for (let i = 0; i < paraGlyphs.length; i++) {
            const cl = paraGlyphs[i].cl ?? 0;
            if (cl < prevCl) {
                monotonic = false;
                break;
            }
            prevCl = cl;
        }

        const clusters: LogicalCluster<T>[] = [];
        if (monotonic) {
            let i = 0;
            while (i < paraGlyphs.length) {
                const start = paraGlyphs[i].cl ?? 0;
                const bucket: T[] = [];
                let width = 0;
                let explicitEnd: number | undefined;
                let isExplicit = false;
                while (
                    i < paraGlyphs.length &&
                    (paraGlyphs[i].cl ?? 0) === start
                ) {
                    const g = paraGlyphs[i];
                    bucket.push(g);
                    width += g.ax || 0;
                    if (g.explicitGlyphName) {
                        isExplicit = true;
                        if (typeof g.explicitTokenEnd === 'number') {
                            explicitEnd = g.explicitTokenEnd;
                        }
                    }
                    i++;
                }
                const nextStart =
                    i < paraGlyphs.length
                        ? (paraGlyphs[i].cl ?? para.end)
                        : para.end;
                const end =
                    isExplicit &&
                    explicitEnd !== undefined &&
                    explicitEnd > start
                        ? Math.min(explicitEnd, para.end)
                        : Math.min(Math.max(nextStart, start + 1), para.end);
                const isSpace =
                    !isExplicit && isBreakableSpaceRange(text, start, end);
                const isBreakAfter =
                    isSpace ||
                    (!isExplicit && isHyphenBreakAfterRange(text, start, end));
                clusters.push({
                    start,
                    end,
                    glyphs: bucket,
                    width,
                    isSpace,
                    isBreakAfter,
                    isRTL: isPositionRTL ? isPositionRTL(start) : false
                });
            }
        } else {
            const byCl = new Map<number, T[]>();
            for (let i = 0; i < paraGlyphs.length; i++) {
                const g = paraGlyphs[i];
                const cl = g.cl ?? 0;
                let bucket = byCl.get(cl);
                if (!bucket) {
                    bucket = [];
                    byCl.set(cl, bucket);
                }
                bucket.push(g);
            }
            const sortedStarts = Array.from(byCl.keys()).sort((a, b) => a - b);
            for (let c = 0; c < sortedStarts.length; c++) {
                const start = sortedStarts[c];
                const bucket = byCl.get(start)!;
                let width = 0;
                let explicitEnd: number | undefined;
                let isExplicit = false;
                for (let j = 0; j < bucket.length; j++) {
                    const g = bucket[j];
                    width += g.ax || 0;
                    if (g.explicitGlyphName) {
                        isExplicit = true;
                        if (typeof g.explicitTokenEnd === 'number') {
                            explicitEnd = g.explicitTokenEnd;
                        }
                    }
                }
                const nextStart =
                    c + 1 < sortedStarts.length
                        ? sortedStarts[c + 1]
                        : para.end;
                const end =
                    isExplicit &&
                    explicitEnd !== undefined &&
                    explicitEnd > start
                        ? Math.min(explicitEnd, para.end)
                        : Math.min(Math.max(nextStart, start + 1), para.end);
                const isSpace =
                    !isExplicit && isBreakableSpaceRange(text, start, end);
                const isBreakAfter =
                    isSpace ||
                    (!isExplicit && isHyphenBreakAfterRange(text, start, end));
                clusters.push({
                    start,
                    end,
                    glyphs: bucket,
                    width,
                    isSpace,
                    isBreakAfter,
                    isRTL: isPositionRTL ? isPositionRTL(start) : false
                });
            }
        }

        let naturalWidth = 0;
        for (let c = 0; c < clusters.length; c++) {
            naturalWidth += clusters[c].width;
        }
        naturalMaxWidth = Math.max(naturalMaxWidth, naturalWidth);

        // Greedy word-level wrapping into visual lines.
        let lineClusters: LogicalCluster<T>[] = [];
        let lineTotalWidth = 0;
        let maxVisualLineWidth = 0;

        const commitVisualLine = (isLastOfParagraph: boolean): void => {
            const lineIndex = draftLines.length;
            const lineStart =
                lineIndex === firstVisualLineIndex
                    ? para.start
                    : lineClusters[0].start;
            const lineEnd = isLastOfParagraph
                ? para.end
                : lineClusters[lineClusters.length - 1].end;

            let trailingSpaceWidth = 0;
            let trailingSpaceIsRTL = false;
            for (let k = lineClusters.length - 1; k >= 0; k--) {
                if (!lineClusters[k].isSpace) break;
                trailingSpaceWidth += lineClusters[k].width;
                trailingSpaceIsRTL = lineClusters[k].isRTL;
            }
            const inkWidth = Math.max(0, lineTotalWidth - trailingSpaceWidth);
            // In RTL lines, trailing logical space appears at the visual left edge.
            const leftTrim =
                !isLastOfParagraph && trailingSpaceIsRTL
                    ? trailingSpaceWidth
                    : 0;

            for (let k = 0; k < lineClusters.length; k++) {
                const cg = lineClusters[k].glyphs;
                for (let m = 0; m < cg.length; m++) {
                    cg[m].lineIndex = lineIndex;
                }
            }

            maxVisualLineWidth = Math.max(maxVisualLineWidth, inkWidth);
            draftLines.push({
                lineIndex,
                paragraphIndex: pIdx,
                start: lineStart,
                end: lineEnd,
                newlineIndex: isLastOfParagraph ? para.newlineIndex : null,
                isWrappedEnd: !isLastOfParagraph,
                totalWidth: lineTotalWidth,
                inkWidth,
                leftTrim
            });
            lineClusters = [];
            lineTotalWidth = 0;
        };

        let idx = 0;
        while (idx < clusters.length) {
            const cluster = clusters[idx];

            // Breakable whitespace stays attached to the current visual line.
            if (cluster.isSpace) {
                lineClusters.push(cluster);
                lineTotalWidth += cluster.width;
                idx++;
                continue;
            }

            // Collect one non-space word segment (up to next space or after a hyphen).
            const wordStart = idx;
            let wordWidth = 0;
            while (idx < clusters.length && !clusters[idx].isSpace) {
                wordWidth += clusters[idx].width;
                const breakAfterThis = clusters[idx].isBreakAfter;
                idx++;
                if (breakAfterThis) {
                    break;
                }
            }
            const wordEnd = idx;

            // If this word won't fit on the current non-empty line, wrap first.
            if (
                lineClusters.length > 0 &&
                lineTotalWidth + wordWidth > wrapWidth + 1e-6
            ) {
                commitVisualLine(false);
            }

            // If the word fits on the (possibly fresh) line, append whole word.
            if (
                lineClusters.length === 0 &&
                wordWidth > wrapWidth + 1e-6 &&
                wordEnd - wordStart > 1
            ) {
                // Single word wider than the column: break at cluster boundaries.
                for (let w = wordStart; w < wordEnd; w++) {
                    const wc = clusters[w];
                    if (
                        lineClusters.length > 0 &&
                        lineTotalWidth + wc.width > wrapWidth + 1e-6
                    ) {
                        commitVisualLine(false);
                    }
                    lineClusters.push(wc);
                    lineTotalWidth += wc.width;
                }
            } else {
                for (let w = wordStart; w < wordEnd; w++) {
                    lineClusters.push(clusters[w]);
                }
                lineTotalWidth += wordWidth;
            }
        }

        if (lineClusters.length > 0) {
            commitVisualLine(true);
        }

        paragraphLayouts.push({
            paragraphIndex: pIdx,
            start: para.start,
            end: para.end,
            newlineIndex: para.newlineIndex,
            firstVisualLineIndex,
            lastVisualLineIndex: draftLines.length - 1,
            naturalWidth,
            maxVisualLineWidth,
            isEmpty: false
        });
    }

    const columnWidth = wrapWidth !== null ? wrapWidth : naturalMaxWidth;
    const columnLeft = originXBase;
    const columnRight = originXBase + columnWidth;

    const visualLines: VisualLineInfo[] = draftLines.map((line) => {
        const inkOriginX =
            columnLeft + lineOriginX(align, line.inkWidth, columnWidth);
        const originX = inkOriginX - line.leftTrim;
        const baselineY = lineBaselineY(line.lineIndex, usedLineHeight);
        return {
            lineIndex: line.lineIndex,
            paragraphIndex: line.paragraphIndex,
            start: line.start,
            end: line.end,
            newlineIndex: line.newlineIndex,
            isWrappedEnd: line.isWrappedEnd,
            width: line.totalWidth,
            inkWidth: line.inkWidth,
            originX,
            baselineY
        };
    });

    // Assign final xPosition, lineOriginX, baselineY in visual array order per visual line.
    const penX = visualLines.map((line) => line.originX);
    for (let i = 0; i < glyphs.length; i++) {
        const glyph = glyphs[i];
        const lineIndex = glyph.lineIndex ?? 0;
        const line = visualLines[lineIndex];
        const origin = line ? line.originX : columnLeft;
        const baselineY = line
            ? line.baselineY
            : lineBaselineY(lineIndex, usedLineHeight);
        glyph.baselineY = baselineY;
        glyph.lineOriginX = origin;
        const currentX = penX[lineIndex] ?? origin;
        glyph.xPosition = currentX;
        penX[lineIndex] = currentX + (glyph.ax || 0);
    }

    return {
        visualLines,
        paragraphs: paragraphLayouts,
        columnLeft,
        columnWidth,
        columnRight,
        naturalMaxWidth
    };
}
