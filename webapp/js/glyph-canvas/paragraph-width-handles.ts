/**
 * Paragraph column width handles drawn slightly above each paragraph in text
 * mode. Like glyph sidebearing handles at the bottom of a glyph, these slide
 * down inside the viewport margin frame when the paragraph top scrolls above
 * the visible canvas, and stop at the paragraph bottom.
 */

import {
    lineBaselineY,
    minParagraphWidthForUpm,
    type ParagraphLayoutInfo
} from './text-run-layout';
import type { ViewportFrame } from './viewport';

export type ParagraphWidthHandleSide = 'left' | 'right';

export interface VisibleParagraphWidthHandle {
    paragraphIndex: number;
    side: ParagraphWidthHandleSide;
    /** Font-space X coordinate of the handle (`columnLeft` or `columnRight`). */
    x: number;
    /** Font-space Y coordinate of the handle (clamped to viewport margin frame). */
    y: number;
    /** Font-space Y of the top of the paragraph (above highest metric). */
    topFontY: number;
    /** Font-space Y of the bottom of the paragraph (below lowest metric). */
    bottomFontY: number;
    /** Screen-space (CSS px) X coordinate of the handle. */
    screenX: number;
    /** Screen-space (CSS px) Y coordinate of the handle. */
    screenY: number;
    /** True when the handle is sliding down inside the viewport margin frame. */
    isPinnedToViewport: boolean;
}

export const PARAGRAPH_HANDLE_VIEWPORT_INSET = 10;
export const PARAGRAPH_HANDLE_TOP_OFFSET_PX = 12;
export const PARAGRAPH_HANDLE_MIN_GAP_PX = 16;
export const PARAGRAPH_HANDLE_HIT_RADIUS_PX = 11;

export function computeVisibleParagraphWidthHandles(params: {
    paragraphs: ParagraphLayoutInfo[];
    columnLeft: number;
    columnRight: number;
    usedLineHeight: number;
    highestMetricY: number;
    lowestMetricY: number;
    viewport: { scale: number; panX: number; panY: number };
    contentFrame: ViewportFrame;
    isExplicitWidth: boolean;
}): VisibleParagraphWidthHandle[] {
    const {
        paragraphs,
        columnLeft,
        columnRight,
        usedLineHeight,
        highestMetricY,
        lowestMetricY,
        viewport,
        contentFrame,
        isExplicitWidth
    } = params;

    const scale = viewport.scale;
    if (!(scale > 0) || !Number.isFinite(scale)) {
        return [];
    }
    const columnWidth = columnRight - columnLeft;
    if (!(columnWidth > 0) || !Number.isFinite(columnWidth)) {
        return [];
    }

    const activeParagraphs = paragraphs.filter((p) => !p.isEmpty);
    const targetParagraphs =
        activeParagraphs.length > 0
            ? activeParagraphs
            : isExplicitWidth && paragraphs.length > 0
              ? [paragraphs[0]]
              : [];
    if (targetParagraphs.length === 0) {
        return [];
    }

    const { panX, panY } = viewport;
    const fontYToScreenY = (fontY: number): number => -fontY * scale + panY;
    const screenYToFontY = (screenY: number): number =>
        -(screenY - panY) / scale;

    const hasFrame = contentFrame.height > 0 && contentFrame.width > 0;
    const visibleTop = hasFrame
        ? contentFrame.top + PARAGRAPH_HANDLE_VIEWPORT_INSET
        : PARAGRAPH_HANDLE_VIEWPORT_INSET;
    const visibleBottom = hasFrame
        ? contentFrame.top + contentFrame.height
        : Infinity;
    const cullTop = (hasFrame ? contentFrame.top : 0) - 48;
    const cullBottom = visibleBottom + 48;

    const leftScreenX = columnLeft * scale + panX;
    const rightScreenX = columnRight * scale + panX;

    const handles: VisibleParagraphWidthHandle[] = [];

    for (let i = 0; i < targetParagraphs.length; i++) {
        const para = targetParagraphs[i];
        const firstBaselineY = lineBaselineY(
            para.firstVisualLineIndex,
            usedLineHeight
        );
        const lastBaselineY = lineBaselineY(
            para.lastVisualLineIndex,
            usedLineHeight
        );
        const topMetricFontY = firstBaselineY + highestMetricY;
        const bottomMetricFontY = lastBaselineY + lowestMetricY;

        const desiredScreenY =
            fontYToScreenY(topMetricFontY) - PARAGRAPH_HANDLE_TOP_OFFSET_PX;
        const bottomScreenY = fontYToScreenY(bottomMetricFontY);

        let maxSlideDownScreenY = Math.max(desiredScreenY, bottomScreenY);
        if (i + 1 < targetParagraphs.length) {
            const nextPara = targetParagraphs[i + 1];
            const nextDesiredScreenY =
                fontYToScreenY(
                    lineBaselineY(
                        nextPara.firstVisualLineIndex,
                        usedLineHeight
                    ) + highestMetricY
                ) - PARAGRAPH_HANDLE_TOP_OFFSET_PX;
            maxSlideDownScreenY = Math.max(
                desiredScreenY,
                Math.min(
                    maxSlideDownScreenY,
                    nextDesiredScreenY - PARAGRAPH_HANDLE_MIN_GAP_PX
                )
            );
        }

        // Mirror glyph sidebearing handles: clamp against the top viewport margin
        // frame so handles slide down with the viewport, stopping at the bottom
        // of their paragraph.
        const topClampedScreenY = hasFrame
            ? Math.max(desiredScreenY, visibleTop)
            : desiredScreenY;
        const clampedScreenY = Math.min(maxSlideDownScreenY, topClampedScreenY);

        if (clampedScreenY < cullTop || clampedScreenY > cullBottom) {
            continue;
        }

        const handleY = screenYToFontY(clampedScreenY);
        const topFontY = screenYToFontY(desiredScreenY);
        const isPinnedToViewport = clampedScreenY > desiredScreenY + 0.5;

        handles.push(
            {
                paragraphIndex: para.paragraphIndex,
                side: 'left',
                x: columnLeft,
                y: handleY,
                topFontY,
                bottomFontY: bottomMetricFontY,
                screenX: leftScreenX,
                screenY: clampedScreenY,
                isPinnedToViewport
            },
            {
                paragraphIndex: para.paragraphIndex,
                side: 'right',
                x: columnRight,
                y: handleY,
                topFontY,
                bottomFontY: bottomMetricFontY,
                screenX: rightScreenX,
                screenY: clampedScreenY,
                isPinnedToViewport
            }
        );
    }

    return handles;
}

export function hitTestParagraphWidthHandles(
    handles: VisibleParagraphWidthHandle[],
    mouseX: number,
    mouseY: number,
    hitRadiusPx: number = PARAGRAPH_HANDLE_HIT_RADIUS_PX
): VisibleParagraphWidthHandle | null {
    let best: VisibleParagraphWidthHandle | null = null;
    let bestDist = hitRadiusPx;
    for (let i = 0; i < handles.length; i++) {
        const handle = handles[i];
        const dist = Math.hypot(
            mouseX - handle.screenX,
            mouseY - handle.screenY
        );
        if (dist <= bestDist) {
            bestDist = dist;
            best = handle;
        }
    }
    return best;
}

/**
 * True when `(mouseX, mouseY)` sits over any non-empty paragraph column area
 * (including a small margin above the top line so moving from text up to the
 * paragraph width handles never hides them) or directly over a visible handle.
 */
export function isPointerOverParagraphText(params: {
    paragraphs: ParagraphLayoutInfo[];
    columnLeft: number;
    columnRight: number;
    usedLineHeight: number;
    highestMetricY: number;
    lowestMetricY: number;
    viewport: { scale: number; panX: number; panY: number };
    mouseX: number;
    mouseY: number;
    handles?: VisibleParagraphWidthHandle[];
}): boolean {
    const {
        paragraphs,
        columnLeft,
        columnRight,
        usedLineHeight,
        highestMetricY,
        lowestMetricY,
        viewport,
        mouseX,
        mouseY,
        handles
    } = params;

    if (handles && handles.length > 0) {
        if (hitTestParagraphWidthHandles(handles, mouseX, mouseY) !== null) {
            return true;
        }
    }

    const scale = viewport.scale;
    if (!(scale > 0) || !Number.isFinite(scale)) {
        return false;
    }
    if (!(columnRight - columnLeft > 0)) {
        return false;
    }

    const { panX, panY } = viewport;
    const leftScreenX = columnLeft * scale + panX;
    const rightScreenX = columnRight * scale + panX;
    const horizontalMarginPx = 16;
    if (
        mouseX < leftScreenX - horizontalMarginPx ||
        mouseX > rightScreenX + horizontalMarginPx
    ) {
        return false;
    }

    const topPaddingPx =
        PARAGRAPH_HANDLE_TOP_OFFSET_PX + PARAGRAPH_HANDLE_HIT_RADIUS_PX + 4;
    const bottomPaddingPx = 8;

    for (let i = 0; i < paragraphs.length; i++) {
        const para = paragraphs[i];
        if (para.isEmpty) continue;
        const firstBaselineY = lineBaselineY(
            para.firstVisualLineIndex,
            usedLineHeight
        );
        const lastBaselineY = lineBaselineY(
            para.lastVisualLineIndex,
            usedLineHeight
        );
        const topScreenY = -(firstBaselineY + highestMetricY) * scale + panY;
        const bottomScreenY = -(lastBaselineY + lowestMetricY) * scale + panY;
        if (
            mouseY >= topScreenY - topPaddingPx &&
            mouseY <= bottomScreenY + bottomPaddingPx
        ) {
            return true;
        }
    }

    return false;
}

/**
 * Resize the originless paragraph column from either side:
 * - Dragging the right handle keeps `startLeft` fixed and adjusts `width`.
 * - Dragging the left handle keeps `startLeft + startWidth` fixed and adjusts
 *   both `originX` and `width`.
 */
export function computeDraggedParagraphColumn(params: {
    side: ParagraphWidthHandleSide;
    startLeft: number;
    startWidth: number;
    deltaFontX: number;
    upm?: unknown;
}): { left: number; width: number; right: number } {
    const minWidth = minParagraphWidthForUpm(params.upm);
    const startRight = params.startLeft + params.startWidth;

    if (params.side === 'right') {
        const width = Math.round(
            Math.max(minWidth, params.startWidth + params.deltaFontX)
        );
        return {
            left: params.startLeft,
            width,
            right: params.startLeft + width
        };
    }

    const left = Math.round(
        Math.min(startRight - minWidth, params.startLeft + params.deltaFontX)
    );
    const width = Math.round(startRight - left);
    return {
        left,
        width,
        right: startRight
    };
}
