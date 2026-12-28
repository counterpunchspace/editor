import { desaturateColor, mixColors, toRgba } from '../design';
import APP_SETTINGS, {
    advertisingCanvasBackground,
    canvasChromeScale,
    interpolateOutlineChromeScreenSize,
    outlineChromeStateScale
} from '../settings';
import { Drawing, DecomposedAffineTransform } from '../babelfont-model';
import { pathHasSubtractionFlag } from '../punch-fill-contours';
import {
    collectPunchFillContours,
    fillPunchFillContoursOnContext,
    type PunchFillContour
} from '../punch-fill-contours';
import {
    evaluatePathPenPointHandles,
    expandStrokedPathContours
} from '../path-stroke';
import {
    type PenEvaluatedHandle,
    MAX_PEN_ANGLE_DEG,
    evaluatePenPath,
    expandPenPathContours,
    extractSkeletonSegments,
    getPenTensionRailGeometry,
    readPathPenData,
    resolveEffectivePenPoints
} from '../pen-engine';
import { applyInktrapsToContours, getInktrapConfig } from '../inktrap-engine';
import { Logger } from '../logger';
import { isViewFocused } from '../undo-redo-context';
import { getPathFillOpacity } from '../path-fill-opacity-pref';
import { get_glyph_name } from '../opentype-table-reader';
import { isCcmpShellGlyph } from '../skills/ccmp-shells';
import {
    buildPlaceholderPath,
    glyphMayNeedPlaceholder,
    paintPlaceholderGlyph,
    placeholderCcmpParts,
    placeholderContoursForReference,
    placeholderOutlineDash,
    placeholderHasVectorOutline,
    type PlaceholderContour,
    type PlaceholderEmphasis
} from '../skills/placeholder-outlines';
import {
    normalizeAffineTransform,
    transformPointWithAffine as applyAffineToPoint,
    multiplyAffineTransforms,
    createIdentityAffine,
    flattenShapesToPaths,
    invertAffine,
    invertLinearAffine
} from '../glyph-path-geometry';
import {
    computeViewportFrameStyle,
    projectFontBoundsToScreen
} from './preview-split';
import type { Rect, ViewportFrame } from './viewport';
import type {
    ParagraphWidthHandleSide,
    VisibleParagraphWidthHandle
} from './paragraph-width-handles';

export interface PassivePreviewRenderOptions {
    clipRect?: ViewportFrame;
    cssWidth?: number;
    cssHeight?: number;
    showViewportFrame?: boolean;
    drawTopDividerLine?: boolean;
    paragraphHandles?: VisibleParagraphWidthHandle[];
    hoveredParagraphHandle?: {
        paragraphIndex: number;
        side: ParagraphWidthHandleSide;
    } | null;
    draggedParagraphHandle?: {
        paragraphIndex: number;
        side: ParagraphWidthHandleSide;
    } | null;
}

const console = new Logger('Renderer');

type Bounds2D = {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
};

type ComponentBounds2D = Bounds2D & { hasPoints: boolean };

type ContentFrameRect = {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
};

import type { ViewportManager } from './viewport';
import type { TextRunEditor } from './textrun';
import { sameGuideHandle } from './outline-editor';
import { GlyphCanvas } from '../glyph-canvas';
import {
    buildAnimatedGlyphDrawOps,
    isActiveEditGlyphDrawOp,
    lerp,
    shapedRunHorizontalExtents,
    type FeatureChangeDrawState
} from './feature-change-animator';
import {
    formatAdditionalMetricFamiliesLabel,
    getAdditionalDrawableMetricLineEntries,
    getCoreDrawableMetricLineEntries,
    getCoreVerticalMetricValues,
    getLowestVisibleVerticalMetricValue,
    getMetricOvershootBands,
    getVisibleVerticalMetricValues,
    type MetricLineEntry,
    type MetricLineFamily
} from './vertical-metrics';
import {
    getPreviewArea,
    isInterpolationDeltasVisible,
    isShowAllMetricsEnabled
} from '../window-ui-state';
import { userspaceToDesignspace, type DesignspaceLocation } from '../locations';
import {
    computeGlyphInterpolationDeltas,
    normalizeDesignspaceLocation,
    type DeltaTrail
} from './interpolation-deltas';
import type { Babelfont } from '../babelfont';

const DUPLICATE_NODE_WARNING_COLOR = '#ff3b30';

function getNodesFromShape(
    shape: Babelfont.Shape
): Babelfont.Node[] | undefined {
    // Handle unwrapped Path type
    if (
        'nodes' in shape &&
        Array.isArray(shape.nodes) &&
        shape.nodes.length > 0
    )
        return shape.nodes;
    return undefined;
}

function getNodesFromOutlineShape(shape: any): Babelfont.Node[] | undefined {
    if (!shape) return undefined;
    if (Array.isArray(shape.nodes) && shape.nodes.length > 0)
        return shape.nodes;
    if (shape.Path?.nodes && Array.isArray(shape.Path.nodes))
        return shape.Path.nodes;
    if (shape.Contour?.nodes && Array.isArray(shape.Contour.nodes))
        return shape.Contour.nodes;
    return undefined;
}

function getNodePositionKey(x: number, y: number): string {
    return `${x},${y}`;
}

function collectDuplicateNodePositionKeys(
    shapes: Babelfont.Shape[] | undefined
): Set<string> {
    const counts = new Map<string, number>();
    if (!Array.isArray(shapes)) return new Set();
    for (const shape of shapes) {
        if ('reference' in shape) continue;
        let nodes = getNodesFromShape(shape);
        if (!nodes?.length) continue;
        for (const node of nodes) {
            const key = getNodePositionKey(node.x, node.y);
            counts.set(key, (counts.get(key) || 0) + 1);
        }
    }
    return new Set(
        [...counts.entries()]
            .filter(([, count]) => count > 1)
            .map(([key]) => key)
    );
}

type ComponentAlignmentDrawingSnapshot = {
    shapes?: Array<{
        reference?: string;
        format_specific?: Record<string, number | undefined>;
    }>;
};

function isAutomaticallyAlignedComponentDrawing(
    drawingData: ComponentAlignmentDrawingSnapshot | null | undefined
): boolean {
    const shapes = drawingData?.shapes;
    if (!Array.isArray(shapes) || shapes.length === 0) return false;
    return shapes.every(
        (shape) =>
            typeof shape.reference === 'string' &&
            shape.format_specific?.['com.schriftgestalt.Glyphs.alignment'] === 1
    );
}

function getClosedFromOutlineShape(shape: any): boolean {
    if (!shape || typeof shape !== 'object') return false;
    if ('closed' in shape) return Boolean(shape.closed);
    if (shape.Path && typeof shape.Path === 'object' && 'closed' in shape.Path)
        return Boolean(shape.Path.closed);
    if (
        shape.Contour &&
        typeof shape.Contour === 'object' &&
        'closed' in shape.Contour
    )
        return Boolean(shape.Contour.closed);
    return false;
}

function getOutlineShapeFormatSpecific(
    shape: any
): Record<string, unknown> | undefined {
    if (!shape || typeof shape !== 'object') return undefined;
    if (shape.format_specific && typeof shape.format_specific === 'object')
        return shape.format_specific;
    if (
        shape.Path?.format_specific &&
        typeof shape.Path.format_specific === 'object'
    )
        return shape.Path.format_specific;
    return undefined;
}

function outlineShapeIsSubtraction(shape: any): boolean {
    return pathHasSubtractionFlag(
        getOutlineShapeFormatSpecific(shape) as
            Record<string, ReturnType<typeof JSON.parse>> | undefined
    );
}

function parseRgbaColor(color: string): {
    r: number;
    g: number;
    b: number;
    a: number;
} | null {
    const rgba = toRgba(color);
    const match = rgba.match(/rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/);
    if (!match) return null;
    return {
        r: Number.parseInt(match[1], 10),
        g: Number.parseInt(match[2], 10),
        b: Number.parseInt(match[3], 10),
        a: Number.parseFloat(match[4])
    };
}

function withColorAlpha(color: string, alpha: number): string {
    const parsed = parseRgbaColor(color);
    if (!parsed) return color;
    return `rgba(${parsed.r}, ${parsed.g}, ${parsed.b}, ${alpha})`;
}

function adjustGlyphRestingColor(color: string, deltaPercent: number): string {
    const rgba = parseRgbaColor(color);
    if (!rgba) return color;
    const ratio = Math.min(1, Math.max(0, Math.abs(deltaPercent) / 100));
    const isLighten = deltaPercent > 0;
    const adjustChannel = (value: number): number => {
        if (isLighten) return Math.round(value + (255 - value) * ratio);
        return Math.round(value * (1 - ratio));
    };
    let r = adjustChannel(rgba.r);
    let g = adjustChannel(rgba.g);
    let b = adjustChannel(rgba.b);
    let a = rgba.a;
    const isSaturatedWhite = rgba.r === 255 && rgba.g === 255 && rgba.b === 255;
    const isSaturatedBlack = rgba.r === 0 && rgba.g === 0 && rgba.b === 0;
    // If channels are saturated and cannot move further, adjust alpha to keep change visible.
    if ((isLighten && isSaturatedWhite) || (!isLighten && isSaturatedBlack)) {
        a = Math.min(1, rgba.a + (1 - rgba.a) * ratio);
        r = rgba.r;
        g = rgba.g;
        b = rgba.b;
    }
    return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export interface RendererThemePalette {
    isDark: boolean;
    backgroundPrimary: string;
    backgroundEditorSidebar: string;
    textPrimary: string;
    textSecondary: string;
    textMuted: string;
    accentYellow: string;
    accentGreen: string;
    accentRed: string;
    accentMagenta: string;
    accentMagentaDark: string;
    accentCyan: string;
    kerningAccentFirst: string;
    kerningAccentSecond: string;
}

export class GlyphCanvasRenderer {
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D;
    glyphCanvas: GlyphCanvas;
    viewportManager: ViewportManager;
    textRunEditor: TextRunEditor;
    private punchOutScratch: HTMLCanvasElement | null = null;
    private decomposedPlaceholderBlob: Uint8Array | null = null;
    private decomposedPlaceholderCache = new Map<
        string,
        Array<{ name: string; x: number; y: number }>
    >();
    private _themeCacheKey: string | null = null;
    private _themePalette: RendererThemePalette | null = null;
    private _frameThemePalette: RendererThemePalette | null = null;
    private _inRenderFrame = false;
    private _frameCanvasRect: DOMRect | null | undefined = undefined;
    private _frameContentFrame: ContentFrameRect | null | undefined = undefined;
    clearDecomposedPlaceholderCache(): void {
        this.decomposedPlaceholderBlob = null;
        this.decomposedPlaceholderCache.clear();
    }
    destroy(): void {
        this.clearDecomposedPlaceholderCache();
        if (this.punchOutScratch) {
            this.punchOutScratch.width = 0;
            this.punchOutScratch.height = 0;
            this.punchOutScratch = null;
        }
    }
    private getFrameCanvasRect(): DOMRect {
        if (!this._inRenderFrame) return this.canvas.getBoundingClientRect();
        if (this._frameCanvasRect === undefined)
            this._frameCanvasRect = this.canvas.getBoundingClientRect();
        return this._frameCanvasRect!;
    }
    private getFrameContentFrame(): ContentFrameRect | null {
        if (!this._inRenderFrame)
            return this.glyphCanvas.getCanvasContentFrame?.() ?? null;
        if (this._frameContentFrame === undefined) {
            this._frameContentFrame =
                this.glyphCanvas.getCanvasContentFrame?.() ?? null;
        }
        return this._frameContentFrame;
    }
    getThemePalette(): RendererThemePalette {
        const themeKey =
            document.documentElement.getAttribute('data-theme') ?? 'dark';
        if (this._themePalette && this._themeCacheKey === themeKey)
            return this._themePalette;
        const style = getComputedStyle(document.documentElement);
        const read = (name: string): string =>
            style.getPropertyValue(name).trim();
        this._themeCacheKey = themeKey;
        this._themePalette = {
            isDark: themeKey !== 'light',
            backgroundPrimary: read('--background-primary'),
            backgroundEditorSidebar: read('--background-editor-sidebar'),
            textPrimary: read('--text-primary'),
            textSecondary: read('--text-secondary'),
            textMuted: read('--text-muted'),
            accentYellow: read('--accent-yellow'),
            accentGreen: read('--accent-green'),
            accentRed: read('--accent-red'),
            accentMagenta: read('--accent-magenta'),
            accentMagentaDark: read('--accent-magenta-dark'),
            accentCyan: read('--accent-cyan') || read('--accent-yellow'),
            kerningAccentFirst: read('--kerning-accent-first'),
            kerningAccentSecond: read('--kerning-accent-second')
        };
        return this._themePalette;
    }
    private getActiveThemePalette(): RendererThemePalette {
        return this._frameThemePalette ?? this.getThemePalette();
    }
    private isDarkTheme(): boolean {
        return this.getActiveThemePalette().isDark;
    }
    private getOutlineEditorColors(isDarkTheme = this.isDarkTheme()) {
        return isDarkTheme
            ? APP_SETTINGS.OUTLINE_EDITOR.COLORS_DARK
            : APP_SETTINGS.OUTLINE_EDITOR.COLORS_LIGHT;
    }
    private buildClosedShapePath(shape: any): boolean | null {
        const nodes =
            getNodesFromShape(shape) || getNodesFromOutlineShape(shape);
        if (!nodes || nodes.length === 0) return null;
        const closed = getClosedFromOutlineShape(shape);
        this.ctx.beginPath();
        this.buildPathFromNodes(nodes, closed);
        if (closed) this.ctx.closePath();
        return closed;
    }
    private drawCrosshairLines(x: number, y: number): void {
        this.ctx.moveTo(0, y);
        this.ctx.lineTo(this.canvas.width, y);
        this.ctx.moveTo(x, 0);
        this.ctx.lineTo(x, this.canvas.height);
    }
    private drawLabelBadge(
        text: string,
        font: string,
        textX: number,
        textY: number,
        bgY: number,
        fontSize: number,
        padding: number,
        isDarkTheme: boolean,
        lightBgAlpha: number
    ): void {
        this.ctx.font = font;
        const metrics = this.ctx.measureText(text);
        this.ctx.fillStyle = isDarkTheme
            ? 'rgba(0, 0, 0, 0.75)'
            : `rgba(255, 255, 255, ${lightBgAlpha})`;
        this.ctx.fillRect(
            textX - padding,
            bgY,
            metrics.width + padding * 2,
            fontSize + padding * 2
        );
        this.ctx.fillStyle = isDarkTheme
            ? 'rgba(255, 255, 255, 1.0)'
            : 'rgba(0, 0, 0, 1.0)';
        this.ctx.fillText(text, textX, textY);
    }
    private computeVisibleFontBounds(
        viewport: ViewportManager,
        cssWidth: number,
        cssHeight: number
    ): { minX: number; maxX: number; minY: number; maxY: number } | null {
        return this.computeVisibleFontBoundsInRect(viewport, {
            left: 0,
            top: 0,
            width: cssWidth,
            height: cssHeight
        });
    }
    private forEachShapedGlyph(
        fn: (info: {
            glyph: any;
            glyphIndex: number;
            glyphId: number;
            xAdvance: number;
            x: number;
            y: number;
        }) => void,
        options?: {
            resetGlyphBounds?: boolean;
            cullBounds?: {
                minX: number;
                maxX: number;
                minY: number;
                maxY: number;
            } | null;
        }
    ): boolean {
        const shapedGlyphs = this.textRunEditor.shapedGlyphs;
        if (
            !shapedGlyphs ||
            shapedGlyphs.length === 0 ||
            !this.textRunEditor.hbFont
        )
            return false;
        const shouldResetBounds = options?.resetGlyphBounds !== false;
        if (shouldResetBounds) {
            this.glyphCanvas.glyphBounds = new Array(shapedGlyphs.length);
        }
        const cull = options?.cullBounds ?? null;
        const penXByLine: number[] = [];
        for (
            let glyphIndex = 0;
            glyphIndex < shapedGlyphs.length;
            glyphIndex++
        ) {
            const glyph = shapedGlyphs[glyphIndex];
            const lineIndex = glyph.lineIndex ?? 0;
            const xAdvance = glyph.ax || 0;
            let baseX: number;
            if (
                typeof glyph.xPosition === 'number' &&
                Number.isFinite(glyph.xPosition)
            ) {
                baseX = glyph.xPosition;
            } else {
                let penX = penXByLine[lineIndex];
                if (penX === undefined) {
                    penX = glyph.lineOriginX ?? 0;
                }
                baseX = penX;
                penXByLine[lineIndex] = penX + xAdvance;
            }
            const x = baseX + (glyph.dx || 0);
            const y = (glyph.dy || 0) + (glyph.baselineY ?? 0);
            if (cull) {
                const glyphMinX = xAdvance >= 0 ? x : x + xAdvance;
                const glyphMaxX = xAdvance >= 0 ? x + xAdvance : x;
                if (
                    glyphMaxX < cull.minX ||
                    glyphMinX > cull.maxX ||
                    y < cull.minY ||
                    y > cull.maxY
                ) {
                    continue;
                }
            }
            fn({
                glyph,
                glyphIndex,
                glyphId: glyph.g,
                xAdvance,
                x,
                y
            });
        }
        return true;
    }
    /**
     *
     * @param {HTMLCanvasElement} canvas
     * @param {GlyphCanvas} glyphCanvas
     * @param {ViewportManager} viewportManager
     * @param {TextRunEditor} textRunEditor
     */
    constructor(
        canvas: HTMLCanvasElement,
        glyphCanvas: any,
        viewportManager: ViewportManager,
        textRunEditor: TextRunEditor
    ) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d')!;
        this.glyphCanvas = glyphCanvas;
        this.viewportManager = viewportManager;
        this.textRunEditor = textRunEditor;
    }
    /** Font units per screen pixel of canvas chrome (strokes, nodes, labels). */
    private chromeInvScale(): number {
        return canvasChromeScale() / this.viewportManager.scale;
    }
    render() {
        if (!this.ctx || !this.canvas) return;
        // Clear canvas
        this._inRenderFrame = true;
        this._frameCanvasRect = undefined;
        this._frameContentFrame = undefined;
        try {
            this.ctx.save();
            this.ctx.setTransform(1, 0, 0, 1, 0, 0);
            this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
            // Fill background (different color based on focus state)
            const palette = this.getThemePalette();
            this._frameThemePalette = palette;
            // Check if the editor view has the 'focused' class
            const isEditorViewFocused = isViewFocused('view-editor');
            const advertisingBackground = advertisingCanvasBackground();
            if (advertisingBackground)
                this.ctx.fillStyle = advertisingBackground;
            else if (isEditorViewFocused) {
                // Active/focused background (same as .view.focused)
                this.ctx.fillStyle = palette.backgroundPrimary;
            } else {
                // Inactive background (same as editor sidebar)
                this.ctx.fillStyle = palette.backgroundEditorSidebar;
            }
            this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
            this.ctx.restore();
            // Apply transformation
            const transform = this.viewportManager.getTransformMatrix();
            this.ctx.save();
            this.applyMatrixTransform(transform, 'multiply');
            const isStackPreview =
                this.glyphCanvas.stackPreviewAnimator.shouldRenderStackPreview();
            // Apply rotation if stack preview mode is active
            if (isStackPreview) {
                // Apply 30° slant to the left (horizontal skew)
                const slantAngle = this.getStackPreviewSlantAngleRadians();
                this.ctx.transform(1, 0, Math.tan(slantAngle), 1, 0, 0);
            }
            const editOverlayFade =
                this.getFeatureChangeOutlineFadeAlpha() *
                this.glyphCanvas.previewChromeOpacity;
            this.drawSelection();
            if (isStackPreview) {
                // In stack preview mode, render other glyphs normally but replace selected glyph with stack preview
                this.drawShapedGlyphsWithStackPreview();
            } else {
                this.drawShapedGlyphs();
                this.drawTextModeKerningOverlay();
                this.glyphCanvas.contextualPositioning?.draw(
                    this.ctx,
                    this.getActiveThemePalette()
                );
            }
            this.withEditOverlayFade(editOverlayFade, () => {
                this.drawBackgroundEditingTint();
                this.drawEditingMetricsUnderlay();
                this.drawCanvasPluginsBelow();
                if (!isStackPreview) {
                    this.drawOutlineEditor();
                    this.drawSnapVisualization();
                }
                this.drawCanvasPluginsAbove();
            });
            this.withEditOverlayFade(editOverlayFade, () => {
                this.drawMeasurementIntersections();
                this.drawGlyphTooltip();
                this.drawStackPreviewHoverLabel();
            });
            // Draw text mode measurement tool
            this.drawTextModeMeasurements();
            // Draw cursor
            this.drawCursor();
            this.drawTextModeKerningHandle();
            this.drawParagraphWidthHandles();
            this.ctx.restore();
            // Draw UI overlay (zoom level, etc.)
            this.drawUIOverlay();
        } finally {
            this._inRenderFrame = false;
            this._frameCanvasRect = undefined;
            this._frameContentFrame = undefined;
            this._frameThemePalette = null;
        }
    }
    /**
     * Render a passive preview copy of the current text run onto an auxiliary
     * canvas (or a clipped band of the full-window canvas during Medium/Full
     * Space preview), with an optional viewport representation box (hidden on
     * Space preview) and hover-only paragraph column handles.
     */
    renderPassivePreview(
        targetCanvas: HTMLCanvasElement,
        viewport: ViewportManager,
        upperFrameFontBounds: Rect | null,
        options?: PassivePreviewRenderOptions
    ): void {
        const targetCtx = targetCanvas.getContext('2d');
        if (!targetCtx) return;

        const prevCanvas = this.canvas;
        const prevCtx = this.ctx;
        const prevFramePalette = this._frameThemePalette;

        const cssWidth =
            options?.cssWidth && options.cssWidth > 0
                ? options.cssWidth
                : targetCanvas.clientWidth || 0;
        const cssHeight =
            options?.cssHeight && options.cssHeight > 0
                ? options.cssHeight
                : targetCanvas.clientHeight || 0;
        if (cssWidth <= 0 || cssHeight <= 0) return;

        const cssToCanvasX = targetCanvas.width / cssWidth;
        const cssToCanvasY = targetCanvas.height / cssHeight;
        const cssToCanvas = cssToCanvasX;

        const clipRect = options?.clipRect;
        if (clipRect && (clipRect.width <= 0 || clipRect.height <= 0)) {
            return;
        }

        const palette = this.getThemePalette();
        const isDarkTheme = this.isDarkTheme();
        const colors = this.getOutlineEditorColors(isDarkTheme);
        const isEditorViewFocused = isViewFocused('view-editor');
        const advertisingBackground = advertisingCanvasBackground();
        const chromeOpacity = this.glyphCanvas.previewChromeOpacity ?? 1;
        const showViewportFrame =
            options?.showViewportFrame !== false &&
            chromeOpacity > 0 &&
            !this.glyphCanvas.outlineEditor?.isPreviewMode;
        const frameRect =
            showViewportFrame && upperFrameFontBounds
                ? projectFontBoundsToScreen(upperFrameFontBounds, viewport)
                : null;
        const frameStyle =
            frameRect && frameRect.width > 0 && frameRect.height > 0
                ? computeViewportFrameStyle(frameRect)
                : null;

        this.canvas = targetCanvas;
        this.ctx = targetCtx;
        this._frameThemePalette = palette;

        try {
            targetCtx.save();
            targetCtx.setTransform(1, 0, 0, 1, 0, 0);

            const fillX = clipRect ? clipRect.left * cssToCanvasX : 0;
            const fillY = clipRect ? clipRect.top * cssToCanvasY : 0;
            const fillW = clipRect
                ? clipRect.width * cssToCanvasX
                : targetCanvas.width;
            const fillH = clipRect
                ? clipRect.height * cssToCanvasY
                : targetCanvas.height;

            if (clipRect) {
                targetCtx.beginPath();
                targetCtx.rect(fillX, fillY, fillW, fillH);
                targetCtx.clip();
            } else {
                targetCtx.clearRect(
                    0,
                    0,
                    targetCanvas.width,
                    targetCanvas.height
                );
            }

            // Match primary editor background
            if (advertisingBackground) {
                targetCtx.fillStyle = advertisingBackground;
            } else if (isEditorViewFocused) {
                targetCtx.fillStyle = palette.backgroundPrimary;
            } else {
                targetCtx.fillStyle = palette.backgroundEditorSidebar;
            }
            targetCtx.fillRect(fillX, fillY, fillW, fillH);

            // Viewport representation fill for the upper panel's viewport frame
            // (darker than before, outline more prominent than fill; hidden on Space preview)
            if (frameRect && frameStyle) {
                targetCtx.save();
                targetCtx.fillStyle = palette.textMuted;
                targetCtx.globalAlpha = frameStyle.fillAlpha * chromeOpacity;
                targetCtx.fillRect(
                    frameRect.left * cssToCanvasX,
                    frameRect.top * cssToCanvasY,
                    frameRect.width * cssToCanvasX,
                    frameRect.height * cssToCanvasY
                );
                targetCtx.restore();
            }

            // Render shaped glyphs in pure preview mode (no edit chrome)
            targetCtx.save();
            targetCtx.setTransform(cssToCanvasX, 0, 0, cssToCanvasY, 0, 0);
            this.applyMatrixTransform(
                viewport.getTransformMatrix(),
                'multiply'
            );
            const previewCullBounds = clipRect
                ? this.computeVisibleFontBoundsInRect(viewport, clipRect)
                : this.computeVisibleFontBounds(viewport, cssWidth, cssHeight);
            let lastPreviewFillStyle = '';
            this.forEachShapedGlyph(
                ({ glyph, glyphId, x, y }) => {
                    const {
                        glyphData,
                        glyphPath2D,
                        explicitOutline,
                        useExplicitOutline,
                        isNotdef
                    } = this.resolveShapedGlyphOutline(
                        glyphId,
                        glyph.explicitGlyphName
                    );
                    const nextFill = isNotdef
                        ? colors.GLYPH_NOTDEF
                        : colors.GLYPH_NORMAL;
                    if (nextFill !== lastPreviewFillStyle) {
                        targetCtx.fillStyle = nextFill;
                        lastPreviewFillStyle = nextFill;
                    }
                    this.paintShapedGlyphOutline(
                        glyphData,
                        glyphPath2D,
                        explicitOutline,
                        useExplicitOutline,
                        x,
                        y,
                        false
                    );
                },
                {
                    resetGlyphBounds: false,
                    cullBounds: previewCullBounds
                }
            );

            // Hover-only paragraph column width handles on preview panels
            if (
                options?.paragraphHandles &&
                options.paragraphHandles.length > 0 &&
                chromeOpacity > 0 &&
                !this.glyphCanvas.outlineEditor?.isPreviewMode
            ) {
                const invScale =
                    viewport.scale > 0
                        ? canvasChromeScale() / viewport.scale
                        : 1;
                this.paintParagraphWidthHandles(
                    options.paragraphHandles,
                    invScale,
                    options.hoveredParagraphHandle ?? null,
                    options.draggedParagraphHandle ?? null,
                    chromeOpacity
                );
            }
            targetCtx.restore();

            // Viewport representation dashed outline (darker and finer dashes for smaller frames; hidden on Space preview)
            if (frameRect && frameStyle) {
                targetCtx.save();
                targetCtx.setTransform(1, 0, 0, 1, 0, 0);
                targetCtx.strokeStyle = palette.textMuted;
                targetCtx.globalAlpha = frameStyle.strokeAlpha * chromeOpacity;
                targetCtx.lineWidth = 1 * cssToCanvas;
                targetCtx.setLineDash([
                    frameStyle.dashOnPx * cssToCanvas,
                    frameStyle.dashOffPx * cssToCanvas
                ]);
                targetCtx.strokeRect(
                    frameRect.left * cssToCanvasX,
                    frameRect.top * cssToCanvasY,
                    frameRect.width * cssToCanvasX,
                    frameRect.height * cssToCanvasY
                );
                targetCtx.restore();
            }

            // Light divider line separating split preview fields in Medium/Full preview
            if (options?.drawTopDividerLine && clipRect) {
                targetCtx.save();
                targetCtx.setTransform(1, 0, 0, 1, 0, 0);
                targetCtx.strokeStyle = palette.textMuted;
                targetCtx.globalAlpha = 0.25;
                targetCtx.lineWidth = Math.max(1, cssToCanvas);
                const dividerY = Math.round(fillY) + 0.5;
                targetCtx.beginPath();
                targetCtx.moveTo(fillX, dividerY);
                targetCtx.lineTo(fillX + fillW, dividerY);
                targetCtx.stroke();
                targetCtx.restore();
            }

            targetCtx.restore();
        } finally {
            this.canvas = prevCanvas;
            this.ctx = prevCtx;
            this._frameThemePalette = prevFramePalette;
        }
    }
    private computeVisibleFontBoundsInRect(
        viewport: ViewportManager,
        rect: ViewportFrame
    ): { minX: number; maxX: number; minY: number; maxY: number } | null {
        if (!(rect.width > 0) || !(rect.height > 0) || !(viewport.scale > 0)) {
            return null;
        }
        const upm = Math.max(250, Number(window.currentFontModel?.upm) || 1000);
        const margin = upm * 2.5;
        const topLeft = viewport.getFontSpaceCoordinates(rect.left, rect.top);
        const bottomRight = viewport.getFontSpaceCoordinates(
            rect.left + rect.width,
            rect.top + rect.height
        );
        return {
            minX: Math.min(topLeft.x, bottomRight.x) - margin,
            maxX: Math.max(topLeft.x, bottomRight.x) + margin,
            minY: Math.min(topLeft.y, bottomRight.y) - margin,
            maxY: Math.max(topLeft.y, bottomRight.y) + margin
        };
    }
    private withEditOverlayFade(alpha: number, draw: () => void): void {
        if (alpha <= 0) return;
        this.ctx.save();
        this.ctx.globalAlpha *= alpha;
        draw();
        this.ctx.restore();
    }
    private getSelectedGlyphWorldPosition(): {
        index: number;
        glyph: any;
        x: number;
        y: number;
    } | null {
        const index = this.textRunEditor.selectedGlyphIndex;
        if (index < 0 || index >= this.textRunEditor.shapedGlyphs.length)
            return null;
        const glyph = this.textRunEditor.shapedGlyphs[index];
        const layout = this.textRunEditor._getGlyphPosition(index);
        return {
            index,
            glyph,
            x: layout.xPosition + (glyph.dx || 0),
            y: layout.yOffset
        };
    }
    private getStackPreviewEasedProgress(): number {
        const animationProgress = this.getStackPreviewAnimationProgress();
        return 1 - Math.pow(1 - animationProgress, 3);
    }
    private getStackPreviewAnimationProgress(): number {
        const animator = this.glyphCanvas.stackPreviewAnimator;
        let animationProgress;
        if (animator.isAnimating) {
            const elapsed = performance.now() - animator.animationStartTime;
            const rawProgress = Math.min(
                elapsed / animator.config.animationDuration,
                1.0
            );
            animationProgress = animator.isReversing
                ? 1 - rawProgress
                : rawProgress;
        } else animationProgress = animator.isActive ? 1 : 0;
        return animationProgress;
    }
    private getStackPreviewSlantAngleRadians(): number {
        return -30 * (Math.PI / 180) * this.getStackPreviewEasedProgress();
    }
    private getSelectedGlyphBasePosition(): {
        baseX: number;
        baseY: number;
    } | null {
        if (
            this.textRunEditor.selectedGlyphIndex < 0 ||
            this.textRunEditor.selectedGlyphIndex >=
                this.textRunEditor.shapedGlyphs.length
        )
            return null;
        const pos = this.textRunEditor._getGlyphPosition(
            this.textRunEditor.selectedGlyphIndex
        );
        return {
            baseX: pos.xPosition + (pos.xOffset || 0),
            baseY: pos.yOffset
        };
    }
    private getDrawingLocalBounds(
        drawingData: Babelfont.Layer,
        parentTransform: number[] = [1, 0, 0, 1, 0, 0]
    ): Bounds2D | null {
        return Drawing.calculateShapeBounds(
            drawingData?.shapes,
            parentTransform
        );
    }
    private getStackPreviewFrame(requireRenderable = true) {
        const animator = this.glyphCanvas.stackPreviewAnimator;
        if (
            (requireRenderable && !animator.shouldRenderStackPreview()) ||
            animator.drawingTree.length === 0
        )
            return null;
        const basePosition = this.getSelectedGlyphBasePosition();
        if (!basePosition) return null;
        return {
            animator,
            drawingTree: animator.drawingTree,
            basePosition,
            easedProgress: this.getStackPreviewEasedProgress(),
            diagonalAngleRad:
                (animator.config.diagonalOffsetAngle * Math.PI) / 180
        };
    }
    private isPointInDrawingShapes(
        drawingData: Babelfont.Layer,
        mouseX: number,
        mouseY: number,
        invScale: number
    ): boolean {
        if (!drawingData?.shapes) return false;
        for (const shape of drawingData.shapes) {
            if ('reference' in shape) {
                const nestedDrawingData = (shape as any).layerData;
                if (!nestedDrawingData?.shapes) continue;
                const transformRaw =
                    (shape as any).transform ||
                    DecomposedAffineTransform.identity();
                const transform = normalizeAffineTransform(transformRaw);
                this.ctx.save();
                this.applyAffineTransform(transform);
                const hit = this.isPointInDrawingShapes(
                    nestedDrawingData,
                    mouseX,
                    mouseY,
                    invScale
                );
                this.ctx.restore();
                if (hit) return true;
                continue;
            }
            const closed = this.buildClosedShapePath(shape);
            if (closed === null) continue;
            this.ctx.lineWidth =
                APP_SETTINGS.OUTLINE_EDITOR.HIT_TOLERANCE /
                this.viewportManager.scale;
            if (
                (closed && this.ctx.isPointInPath(mouseX, mouseY)) ||
                this.ctx.isPointInStroke(mouseX, mouseY)
            )
                return true;
        }
        return false;
    }
    hitTestStackPreviewDrawing(mouseX: number, mouseY: number): number | null {
        const frame = this.getStackPreviewFrame();
        if (!frame) return null;
        const {
            animator,
            drawingTree,
            basePosition,
            easedProgress,
            diagonalAngleRad
        } = frame;
        const invScale = this.chromeInvScale();
        const viewportTransform = this.viewportManager.getTransformMatrix();
        let bestDrawingTreeIndex: number | null = null;
        let bestDistance = Infinity;
        for (let i = 0; i < drawingTree.length; i++) {
            const node = drawingTree[i];
            this.ctx.save();
            this.applyMatrixTransform(viewportTransform, 'set');
            const slantAngle = this.getStackPreviewSlantAngleRadians();
            this.ctx.transform(1, 0, Math.tan(slantAngle), 1, 0, 0);
            this.ctx.translate(basePosition.baseX, basePosition.baseY);
            this.applyAffineTransform(node.transform);
            const offsetDistance =
                node.depth * animator.config.verticalSpacing * easedProgress;
            this.ctx.translate(
                offsetDistance * Math.cos(diagonalAngleRad),
                offsetDistance * Math.sin(diagonalAngleRad)
            );
            const hit = this.isPointInDrawingShapes(
                node.componentDrawingData,
                mouseX,
                mouseY,
                invScale
            );
            if (hit) {
                const currentTransform = this.ctx.getTransform();
                const originScreenX = currentTransform.e;
                const originScreenY = currentTransform.f;
                const dx = mouseX - originScreenX;
                const dy = mouseY - originScreenY;
                const distance = Math.hypot(dx, dy);
                if (distance < bestDistance) {
                    bestDistance = distance;
                    bestDrawingTreeIndex = i;
                }
            }
            this.ctx.restore();
        }
        return bestDrawingTreeIndex;
    }
    /**
     * Apply inverse transform to cancel out accumulated component transformations.
     * This is used to render UI elements (like nodes, labels) in normal aspect ratio
     * even when they're inside transformed components.
     * Only inverts the linear transformation (scaling, rotation, skewing) while
     * preserving the translation (position).
     * @returns {boolean} True if inverse transform was applied, false if determinant is too small
     */
    private applyMatrixTransform(
        matrix: {
            a: number;
            b: number;
            c: number;
            d: number;
            e: number;
            f: number;
        },
        mode: 'set' | 'multiply',
        ctx: CanvasRenderingContext2D = this.ctx,
        dx = 0,
        dy = 0
    ): void {
        if (mode === 'set') {
            ctx.setTransform(
                matrix.a,
                matrix.b,
                matrix.c,
                matrix.d,
                matrix.e + dx,
                matrix.f + dy
            );
        } else {
            ctx.transform(
                matrix.a,
                matrix.b,
                matrix.c,
                matrix.d,
                matrix.e + dx,
                matrix.f + dy
            );
        }
    }
    private applyAffineTransform(transform: readonly number[]): void {
        this.ctx.transform(
            transform[0],
            transform[1],
            transform[2],
            transform[3],
            transform[4] ?? 0,
            transform[5] ?? 0
        );
    }
    applyInverseComponentTransform(): boolean {
        if (!this.glyphCanvas.outlineEditor.isEditingComponent()) return false;
        const inverse = invertLinearAffine(
            this.glyphCanvas.outlineEditor.getAccumulatedTransform()
        );
        if (!inverse) return false;
        this.applyAffineTransform([
            inverse[0],
            inverse[1],
            inverse[2],
            inverse[3],
            0,
            0
        ]);
        return true;
    }
    private getFeatureChangeOutlineFadeAlpha(): number {
        return (
            this.glyphCanvas.featureChangeAnimator?.getOutlineEditorFadeAlpha() ??
            1
        );
    }
    private pushShapedGlyphBounds(
        glyphIndex: number,
        x: number,
        y: number,
        xAdvance: number,
        pathBounds: Bounds2D | null,
        cachedMetricsBand?: { lowest: number; highest: number } | null
    ): boolean {
        const isVisuallyEmpty = pathBounds
            ? pathBounds.maxX <= pathBounds.minX &&
              pathBounds.maxY <= pathBounds.minY
            : this.glyphCanvas.isShapedGlyphVisuallyEmpty(glyphIndex);
        const metricsBand = isVisuallyEmpty
            ? (cachedMetricsBand ??
              this.glyphCanvas.getTextModeVerticalMetricsBand())
            : null;
        this.glyphCanvas.glyphBounds[glyphIndex] = {
            x,
            y,
            width: xAdvance,
            height: isVisuallyEmpty
                ? (metricsBand?.highest ?? 1000) - (metricsBand?.lowest ?? 0)
                : 1000,
            x1: pathBounds ? pathBounds.minX : 0,
            y1: pathBounds
                ? pathBounds.minY
                : isVisuallyEmpty
                  ? (metricsBand?.lowest ?? 0)
                  : 0,
            x2: pathBounds ? pathBounds.maxX : xAdvance,
            y2: pathBounds
                ? pathBounds.maxY
                : isVisuallyEmpty
                  ? (metricsBand?.highest ?? 1000)
                  : 1000,
            isEmpty: isVisuallyEmpty
        };
        return isVisuallyEmpty;
    }
    drawShapedGlyphs() {
        // Use black on white or white on black based on theme
        const isDarkTheme = this.isDarkTheme();
        const colors = this.getOutlineEditorColors(isDarkTheme);
        const featureChangeDraw =
            this.glyphCanvas.featureChangeAnimator?.getDrawState() ?? null;
        const previewFillAlpha = this.glyphCanvas.getPreviewFillAlpha();
        const canvasRect = this.getFrameCanvasRect();
        const cullBounds = featureChangeDraw
            ? null
            : this.computeVisibleFontBounds(
                  this.viewportManager,
                  canvasRect.width,
                  canvasRect.height
              );
        let lastFillColor = '';
        let frameMetricsBand: { lowest: number; highest: number } | null = null;
        if (
            !this.forEachShapedGlyph(
                ({ glyph, glyphIndex, glyphId, xAdvance, x, y }) => {
                    const explicitGlyphName = glyph.explicitGlyphName;
                    const {
                        glyphData,
                        glyphPath2D,
                        glyphBounds,
                        explicitOutline,
                        useExplicitOutline,
                        isNotdef
                    } = this.resolveShapedGlyphOutline(
                        glyphId,
                        explicitGlyphName
                    );
                    // Get bounds for hit testing
                    const pathBounds = glyphData
                        ? glyphBounds
                        : useExplicitOutline && explicitOutline?.bounds
                          ? {
                                minX: explicitOutline.bounds.xMin,
                                minY: explicitOutline.bounds.yMin,
                                maxX: explicitOutline.bounds.xMax,
                                maxY: explicitOutline.bounds.yMax
                            }
                          : null;
                    if (
                        frameMetricsBand === null &&
                        (!pathBounds ||
                            (pathBounds.maxX <= pathBounds.minX &&
                                pathBounds.maxY <= pathBounds.minY))
                    ) {
                        frameMetricsBand =
                            this.glyphCanvas.getTextModeVerticalMetricsBand();
                    }
                    // Store bounds for hit testing and tooltip positioning
                    const isVisuallyEmpty = this.pushShapedGlyphBounds(
                        glyphIndex,
                        x,
                        y,
                        xAdvance,
                        pathBounds,
                        frameMetricsBand
                    );
                    if (featureChangeDraw) return;
                    // Set color based on hover, selection state, and edit mode
                    const isHovered =
                        glyphIndex ===
                        this.glyphCanvas.outlineEditor.hoveredGlyphIndex;
                    const isSelected =
                        glyphIndex === this.textRunEditor.selectedGlyphIndex;
                    const isExplicitToken = !!explicitGlyphName;
                    // Selected glyph: compiled fill only while Space preview is
                    // on. Leaving preview uses the outline editor instead so
                    // component fills and path strokes do not sit on top of a
                    // second HarfBuzz fill.
                    const skipHarfBuzz =
                        isSelected &&
                        this.glyphCanvas.outlineEditor.active &&
                        !this.glyphCanvas.outlineEditor.isPreviewMode;
                    const placeholderName =
                        explicitGlyphName ||
                        this.textRunEditor.glyphNameBuffer[glyphIndex];
                    if (!skipHarfBuzz) {
                        const fillColor = this.resolveShapedGlyphFillColor({
                            colors,
                            isDarkTheme,
                            isSelected,
                            isHovered,
                            isNotdef,
                            isExplicitToken,
                            previewFillAlpha
                        });
                        const previewColor = isNotdef
                            ? colors.GLYPH_NOTDEF
                            : colors.GLYPH_NORMAL;
                        let restColor = isHovered
                            ? colors.GLYPH_HOVERED_IN_EDITOR
                            : colors.GLYPH_INACTIVE_IN_EDITOR;
                        if (isExplicitToken) {
                            restColor = adjustGlyphRestingColor(
                                restColor,
                                isDarkTheme ? -40 : 40
                            );
                        }
                        const paintFill = (
                            color: string,
                            alpha: number
                        ): void => {
                            if (alpha <= 0) return;
                            if (alpha >= 1) {
                                if (color !== lastFillColor) {
                                    this.ctx.fillStyle = color;
                                    lastFillColor = color;
                                }
                                this.paintShapedGlyphOutline(
                                    glyphData,
                                    glyphPath2D,
                                    explicitOutline,
                                    useExplicitOutline,
                                    x,
                                    y,
                                    isVisuallyEmpty
                                );
                                return;
                            }
                            this.ctx.save();
                            this.ctx.globalAlpha *= alpha;
                            this.ctx.fillStyle = color;
                            this.paintShapedGlyphOutline(
                                glyphData,
                                glyphPath2D,
                                explicitOutline,
                                useExplicitOutline,
                                x,
                                y,
                                isVisuallyEmpty
                            );
                            this.ctx.restore();
                            lastFillColor = '';
                        };
                        const blending =
                            previewFillAlpha > 0 && previewFillAlpha < 1;
                        if (
                            this.glyphCanvas.outlineEditor.active &&
                            !isSelected &&
                            blending &&
                            !this.glyphCanvas.outlineEditor.isPreviewMode
                        ) {
                            paintFill(previewColor, previewFillAlpha);
                            paintFill(
                                restColor,
                                this.glyphCanvas.previewChromeOpacity
                            );
                        } else {
                            const fillAlpha =
                                this.glyphCanvas.outlineEditor.active &&
                                isSelected &&
                                blending
                                    ? previewFillAlpha
                                    : 1;
                            paintFill(fillColor, fillAlpha);
                        }
                    }
                    if (
                        placeholderName &&
                        !skipHarfBuzz &&
                        glyphMayNeedPlaceholder(placeholderName)
                    ) {
                        const emphasis: PlaceholderEmphasis = isSelected
                            ? 'active'
                            : isHovered
                              ? 'hover'
                              : 'rest';
                        this.paintPlaceholderOverlayAt(
                            placeholderName,
                            x,
                            y,
                            emphasis,
                            isExplicitToken,
                            this.glyphCanvas.outlineEditor.active &&
                                !this.glyphCanvas.outlineEditor.isPreviewMode &&
                                !isSelected
                        );
                        lastFillColor = '';
                    }
                    if (
                        explicitGlyphName &&
                        isCcmpShellGlyph(explicitGlyphName)
                    ) {
                        this.drawCcmpShellNotice(x, xAdvance, y);
                        lastFillColor = '';
                    }
                },
                { cullBounds }
            )
        )
            return;
        if (featureChangeDraw)
            this.drawAnimatedFeatureChangeGlyphs(featureChangeDraw, colors);
    }
    private drawCcmpShellNotice(
        glyphX: number,
        advance: number,
        glyphY: number
    ): void {
        const band = this.glyphCanvas.getTextModeVerticalMetricsBand();
        const invScale = this.chromeInvScale();
        const centerX = glyphX + Math.max(advance, 1) / 2;
        const centerY = glyphY + (band.lowest + band.highest) / 2;
        const color =
            this.getActiveThemePalette().textMuted ||
            'rgba(128, 128, 128, 0.9)';
        this.ctx.save();
        this.ctx.translate(centerX, centerY);
        this.ctx.scale(invScale, -invScale);
        this.ctx.textAlign = 'center';
        this.ctx.textBaseline = 'middle';
        this.ctx.fillStyle = color;
        this.ctx.font = '600 15px Inter, sans-serif';
        const badge = 'ccmp';
        const badgeWidth = this.ctx.measureText(badge).width + 14;
        const badgeHeight = 20;
        this.ctx.beginPath();
        this.ctx.roundRect(-badgeWidth / 2, -28, badgeWidth, badgeHeight, 4);
        this.ctx.save();
        this.ctx.globalAlpha *= 0.16;
        this.ctx.fill();
        this.ctx.restore();
        this.ctx.fillText(badge, 0, -18);
        this.ctx.font = '12px Inter, sans-serif';
        this.ctx.fillText('Composed by ccmp', 0, 8);
        this.ctx.restore();
    }
    private drawAnimatedFeatureChangeGlyphs(
        drawState: FeatureChangeDrawState,
        colors: any
    ): void {
        const isDarkTheme = this.isDarkTheme();
        const inEditMode =
            this.glyphCanvas.outlineEditor.active &&
            !this.glyphCanvas.outlineEditor.isPreviewMode;
        const ops = buildAnimatedGlyphDrawOps(
            drawState.from,
            drawState.to,
            drawState.u,
            drawState.alphaOld,
            drawState.alphaNew
        );
        for (const op of ops) {
            if (op.alpha <= 0) continue;
            const glyphIndex = op.toGlyphIndex ?? op.fromGlyphIndex ?? -1;
            const isHovered =
                glyphIndex === this.glyphCanvas.outlineEditor.hoveredGlyphIndex;
            const isSelected =
                op.toGlyphIndex === this.textRunEditor.selectedGlyphIndex;
            const skipHarfBuzz =
                inEditMode &&
                isActiveEditGlyphDrawOp(
                    op,
                    drawState.fromSelectedIndex,
                    drawState.toSelectedIndex
                );
            if (skipHarfBuzz) continue;
            const glyphId = op.glyph.g;
            const explicitGlyphName = op.glyph.explicitGlyphName;
            const {
                glyphData,
                glyphPath2D,
                explicitOutline,
                useExplicitOutline,
                isNotdef
            } = this.resolveShapedGlyphOutline(glyphId, explicitGlyphName);
            const fillColor = this.resolveShapedGlyphFillColor({
                colors,
                isDarkTheme,
                isSelected,
                isHovered,
                isNotdef,
                isExplicitToken: !!explicitGlyphName,
                previewFillAlpha: 0
            });
            const placeholderName =
                explicitGlyphName ||
                (glyphIndex >= 0
                    ? this.textRunEditor.glyphNameBuffer[glyphIndex]
                    : '');
            this.ctx.save();
            this.ctx.globalAlpha = op.alpha;
            this.ctx.fillStyle = fillColor;
            this.paintShapedGlyphOutline(
                glyphData,
                glyphPath2D,
                explicitOutline,
                useExplicitOutline,
                op.x,
                op.y
            );
            if (placeholderName) {
                this.paintPlaceholderOverlayAt(
                    placeholderName,
                    op.x,
                    op.y,
                    'rest',
                    !!explicitGlyphName,
                    inEditMode && !isSelected
                );
            }
            this.ctx.restore();
        }
    }
    private paintShapedGlyphOutline(
        glyphData: string | null,
        glyphPath2D: Path2D | null,
        explicitOutline: any,
        useExplicitOutline: boolean,
        x: number,
        y: number,
        isVisuallyEmpty = false
    ): void {
        if (useExplicitOutline && explicitOutline?.shapes)
            this.drawCachedExplicitGlyphOutline(explicitOutline, x, y);
        else if (glyphData && !isVisuallyEmpty) {
            const path =
                glyphPath2D ??
                (typeof Path2D !== 'undefined' ? new Path2D(glyphData) : null);
            if (!path) return;
            this.ctx.save();
            this.ctx.translate(x, y);
            this.ctx.fill(path);
            this.ctx.restore();
        }
    }
    private paintPlaceholderOverlayAt(
        placeholderName: string,
        x: number,
        y: number,
        emphasis: PlaceholderEmphasis,
        isExplicitToken: boolean,
        dimForEditMode: boolean
    ): void {
        this.ctx.save();
        this.ctx.translate(x, y);
        this.drawPlaceholderOverlay(
            placeholderName,
            emphasis,
            'text',
            isExplicitToken,
            dimForEditMode
        );
        this.ctx.restore();
    }
    private resolveShapedGlyphOutline(
        glyphId: number,
        explicitGlyphName?: string
    ) {
        const cached = this.textRunEditor.getCachedHbGlyphOutline(glyphId);
        const glyphData = cached ? cached.pathData : null;
        const glyphPath2D = cached ? cached.path2D : null;
        const glyphBounds = cached ? cached.bounds : null;
        const explicitOutline = explicitGlyphName
            ? this.textRunEditor.getCachedExplicitGlyphOutline(
                  explicitGlyphName
              )
            : null;
        const useExplicitOutline =
            !!explicitOutline && !!explicitGlyphName && glyphId === 0;
        return {
            glyphData,
            glyphPath2D,
            glyphBounds,
            explicitOutline,
            useExplicitOutline,
            isNotdef: glyphId === 0 && !useExplicitOutline
        };
    }
    private resolveShapedGlyphFillColor(options: {
        colors: typeof APP_SETTINGS.OUTLINE_EDITOR.COLORS_LIGHT;
        isDarkTheme: boolean;
        isSelected: boolean;
        isHovered: boolean;
        isNotdef: boolean;
        isExplicitToken: boolean;
        previewFillAlpha: number;
    }): string {
        const {
            colors,
            isDarkTheme,
            isSelected,
            isHovered,
            isNotdef,
            isExplicitToken,
            previewFillAlpha
        } = options;
        let fillColor: string;
        let adjustExplicit = false;
        if (
            this.glyphCanvas.outlineEditor.active &&
            (this.glyphCanvas.outlineEditor.isPreviewMode ||
                previewFillAlpha > 0)
        )
            fillColor = isNotdef ? colors.GLYPH_NOTDEF : colors.GLYPH_NORMAL;
        else if (this.glyphCanvas.outlineEditor.active) {
            adjustExplicit = true;
            if (isSelected) fillColor = colors.GLYPH_ACTIVE_IN_EDITOR;
            else if (isHovered) fillColor = colors.GLYPH_HOVERED_IN_EDITOR;
            else fillColor = colors.GLYPH_INACTIVE_IN_EDITOR;
        } else {
            adjustExplicit = true;
            if (isHovered && !this.glyphCanvas.outlineEditor.isPreviewMode)
                fillColor = colors.GLYPH_HOVERED;
            else if (isSelected) fillColor = colors.GLYPH_SELECTED;
            else {
                fillColor = isNotdef
                    ? colors.GLYPH_NOTDEF
                    : colors.GLYPH_NORMAL;
            }
        }
        if (isExplicitToken && adjustExplicit) {
            fillColor = adjustGlyphRestingColor(
                fillColor,
                isDarkTheme ? -40 : 40
            );
        }
        return fillColor;
    }
    private getLiveSelectedDrawingWidth(): number | null {
        const overlayWidth =
            this.glyphCanvas.outlineEditor.getLiveSidebearingOverlayWidth();
        if (overlayWidth !== null) return overlayWidth;
        if (
            this.glyphCanvas.outlineEditor.active &&
            this.glyphCanvas.outlineEditor.drawingData &&
            Number.isFinite(this.glyphCanvas.outlineEditor.drawingData.width)
        )
            return this.glyphCanvas.outlineEditor.drawingData.width;
        return null;
    }
    private getTextRunHorizontalExtents(): {
        minX: number;
        maxX: number;
    } | null {
        const liveSelectedDrawingWidth = this.getLiveSelectedDrawingWidth();
        const toExtents = shapedRunHorizontalExtents(
            this.textRunEditor.shapedGlyphs,
            this.textRunEditor.selectedGlyphIndex,
            liveSelectedDrawingWidth
        );
        const drawState =
            this.glyphCanvas.featureChangeAnimator?.getDrawState() ?? null;
        if (!drawState || !toExtents) return toExtents;
        const fromExtents = shapedRunHorizontalExtents(
            drawState.from.glyphs,
            drawState.fromSelectedIndex,
            liveSelectedDrawingWidth
        );
        if (!fromExtents) return toExtents;
        return {
            minX: lerp(fromExtents.minX, toExtents.minX, drawState.u),
            maxX: lerp(fromExtents.maxX, toExtents.maxX, drawState.u)
        };
    }
    private getAnimatedActiveGlyphOriginX(): number | null {
        const animatedOriginX =
            this.glyphCanvas.featureChangeAnimator?.getSelectedGlyphOriginX();
        if (animatedOriginX !== null && animatedOriginX !== undefined)
            return animatedOriginX;
        const selectedGlyphIndex = this.textRunEditor.selectedGlyphIndex;
        if (
            selectedGlyphIndex < 0 ||
            selectedGlyphIndex >= this.textRunEditor.shapedGlyphs.length
        )
            return null;
        const glyphPosition =
            this.textRunEditor._getGlyphPosition(selectedGlyphIndex);
        return glyphPosition.xPosition + glyphPosition.xOffset;
    }
    private getActiveLineBaselineY(): number {
        return this.textRunEditor.getActiveBaselineY();
    }
    private drawBackgroundEditingTint(): void {
        const outlineEditor = this.glyphCanvas.outlineEditor;
        if (
            !outlineEditor.active ||
            !outlineEditor.isEditingBackgroundDrawing()
        )
            return;
        const metricValues = getVisibleVerticalMetricValues(
            outlineEditor.renderVerticalMetrics
        );
        const selectedGlyphIndex = this.textRunEditor.selectedGlyphIndex;
        if (
            metricValues.length === 0 ||
            selectedGlyphIndex < 0 ||
            selectedGlyphIndex >= this.textRunEditor.shapedGlyphs.length
        )
            return;
        const widthOriginX = this.getAnimatedActiveGlyphOriginX();
        if (widthOriginX === null) return;
        const pairedDrawing = outlineEditor.getPairedDrawingModel();
        const width = pairedDrawing?.width ?? outlineEditor.drawingData?.width;
        if (typeof width !== 'number' || !Number.isFinite(width)) return;
        const topY = Math.max(...metricValues) + this.getActiveLineBaselineY();
        const bottomY =
            Math.min(...metricValues) + this.getActiveLineBaselineY();
        const accentYellow = this.getActiveThemePalette().accentYellow;
        this.ctx.save();
        this.ctx.fillStyle = accentYellow;
        this.ctx.globalAlpha *= 0.1;
        this.ctx.fillRect(widthOriginX, bottomY, width, topY - bottomY);
        this.ctx.restore();
    }
    private drawEditingMetricsUnderlay(): void {
        if (!this.glyphCanvas.outlineEditor.active) return;
        const lineExtents = this.getTextRunHorizontalExtents();
        if (!lineExtents) return;
        const verticalMetrics =
            this.glyphCanvas.outlineEditor.renderVerticalMetrics;
        if (!verticalMetrics) return;
        const baselineY = this.getActiveLineBaselineY();
        const uniqueMetricValues =
            getVisibleVerticalMetricValues(verticalMetrics);
        const coreMetricValues = getCoreVerticalMetricValues(verticalMetrics);
        const showAllMetrics = isShowAllMetricsEnabled();
        const coreEntries = getCoreDrawableMetricLineEntries(
            verticalMetrics
        ).map((entry) => ({ ...entry, y: entry.y + baselineY }));
        const additionalEntries = showAllMetrics
            ? getAdditionalDrawableMetricLineEntries(verticalMetrics).map(
                  (entry) => ({ ...entry, y: entry.y + baselineY })
              )
            : [];
        const additionalStrokeEntries = additionalEntries.filter(
            (entry) =>
                !coreMetricValues.some(
                    (coreValue) =>
                        Math.abs(coreValue - (entry.y - baselineY)) < 0.25
                )
        );
        const additionalMetricValues = additionalStrokeEntries
            .map((entry) => entry.y)
            .filter(
                (metricValue, index, values) =>
                    values.findIndex(
                        (candidate) => Math.abs(candidate - metricValue) < 0.25
                    ) === index
            );
        if (uniqueMetricValues.length === 0 && coreMetricValues.length === 0)
            return;
        const extentValues =
            uniqueMetricValues.length > 0
                ? uniqueMetricValues
                : coreMetricValues;
        const topY = Math.max(...extentValues) + baselineY;
        const bottomY = Math.min(...extentValues) + baselineY;
        const colors = this.getOutlineEditorColors();
        const baseMetricColor = desaturateColor(colors.GLYPH_ACTIVE_IN_EDITOR);
        const parsedBaseColor = parseRgbaColor(toRgba(baseMetricColor));
        const underlayColor = parsedBaseColor
            ? `rgba(${parsedBaseColor.r}, ${parsedBaseColor.g}, ${parsedBaseColor.b}, 0.16)`
            : baseMetricColor;
        const baselineColor = parsedBaseColor
            ? `rgba(${parsedBaseColor.r}, ${parsedBaseColor.g}, ${parsedBaseColor.b}, 0.22)`
            : baseMetricColor;
        const additionalUnderlayColor = parsedBaseColor
            ? `rgba(${parsedBaseColor.r}, ${parsedBaseColor.g}, ${parsedBaseColor.b}, 0.08)`
            : underlayColor;
        const additionalLabelColor = parsedBaseColor
            ? `rgba(${parsedBaseColor.r}, ${parsedBaseColor.g}, ${parsedBaseColor.b}, 0.4)`
            : additionalUnderlayColor;
        const overshootFillColor = parsedBaseColor
            ? `rgba(${parsedBaseColor.r}, ${parsedBaseColor.g}, ${parsedBaseColor.b}, 0.05)`
            : underlayColor;
        this.ctx.save();
        this.ctx.lineWidth = this.chromeInvScale();
        const overshootBands = getMetricOvershootBands(
            verticalMetrics,
            showAllMetrics
        );
        if (overshootBands.length > 0) {
            this.ctx.fillStyle = overshootFillColor;
            const bandWidth = lineExtents.maxX - lineExtents.minX;
            for (const band of overshootBands) {
                const yMin = Math.min(band.y, band.y + band.overshoot);
                const height = Math.abs(band.overshoot);
                if (height < 1e-8) continue;
                this.ctx.fillRect(
                    lineExtents.minX,
                    yMin + baselineY,
                    bandWidth,
                    height
                );
            }
        }
        for (const metricValue of coreMetricValues) {
            const isBaseline = Math.abs(metricValue) < 1e-8;
            this.ctx.strokeStyle = isBaseline ? baselineColor : underlayColor;
            this.ctx.beginPath();
            this.ctx.moveTo(lineExtents.minX, metricValue + baselineY);
            this.ctx.lineTo(lineExtents.maxX, metricValue + baselineY);
            this.ctx.stroke();
        }
        if (additionalMetricValues.length > 0) {
            this.ctx.strokeStyle = additionalUnderlayColor;
            for (const metricValue of additionalMetricValues) {
                this.ctx.beginPath();
                this.ctx.moveTo(lineExtents.minX, metricValue);
                this.ctx.lineTo(lineExtents.maxX, metricValue);
                this.ctx.stroke();
            }
        }
        this.drawMetricLineLabels(
            [...coreEntries, ...additionalEntries],
            lineExtents.minX,
            additionalLabelColor
        );
        const selectedGlyphIndex = this.textRunEditor.selectedGlyphIndex;
        if (
            selectedGlyphIndex >= 0 &&
            selectedGlyphIndex < this.textRunEditor.shapedGlyphs.length
        ) {
            const selectedDrawingData =
                this.glyphCanvas.outlineEditor.drawingData;
            const selectedGlyph =
                this.textRunEditor.shapedGlyphs[selectedGlyphIndex];
            const animatedOriginX = this.getAnimatedActiveGlyphOriginX();
            if (animatedOriginX === null) {
                this.ctx.restore();
                return;
            }
            const pairedDrawing =
                this.glyphCanvas.outlineEditor.isEditingBackgroundDrawing()
                    ? this.glyphCanvas.outlineEditor.getPairedDrawingModel()
                    : null;
            const overlayWidth =
                this.glyphCanvas.outlineEditor.getLiveSidebearingOverlayWidth();
            const drawingWidth =
                overlayWidth ??
                pairedDrawing?.width ??
                selectedDrawingData?.width;
            const activeGlyphAdvance =
                typeof drawingWidth === 'number' &&
                Number.isFinite(drawingWidth)
                    ? drawingWidth
                    : Number(selectedGlyph.ax) || 0;
            const activeGlyphStartX = animatedOriginX;
            const activeGlyphEndX = activeGlyphStartX + activeGlyphAdvance;
            this.ctx.strokeStyle = underlayColor;
            this.ctx.beginPath();
            this.ctx.moveTo(activeGlyphStartX, bottomY);
            this.ctx.lineTo(activeGlyphStartX, topY);
            this.ctx.stroke();
            this.ctx.beginPath();
            this.ctx.moveTo(activeGlyphEndX, bottomY);
            this.ctx.lineTo(activeGlyphEndX, topY);
            this.ctx.stroke();
        }
        this.ctx.restore();
    }
    /**
     * Label metric lines with short family names (ascender, xheight, typo, …).
     * Nearby labels merge ("ascender+hhea+typo") until zoom gives each space.
     * Labels sit left of the line start, or pin to the left viewport edge when
     * that start is off-screen or the concatenated text would clip.
     */
    private drawMetricLineLabels(
        entries: MetricLineEntry[],
        lineStartX: number,
        labelColor: string
    ): void {
        if (entries.length === 0) return;
        const invScale = this.chromeInvScale();
        const fontSize = 11 * invScale;
        const labelGapFont = fontSize * 1.15;
        const edgeMarginPx = 8;
        const lineGapFont = 6 * invScale;
        // Collapse exact/near-coincident Ys, collecting families per line.
        type LineGroup = {
            y: number;
            families: Set<MetricLineFamily>;
        };
        const lineGroups: LineGroup[] = [];
        const sortedEntries = [...entries].sort(
            (left, right) => right.y - left.y
        );
        for (const entry of sortedEntries) {
            const existing = lineGroups.find(
                (group) => Math.abs(group.y - entry.y) < 0.25
            );
            if (existing) {
                existing.families.add(entry.family);
                existing.y =
                    (existing.y * (existing.families.size - 1) + entry.y) /
                    existing.families.size;
            } else {
                lineGroups.push({
                    y: entry.y,
                    families: new Set([entry.family])
                });
            }
        }
        // Merge labels that would vertically collide at the current zoom.
        type LabelCluster = {
            y: number;
            families: Set<MetricLineFamily>;
            count: number;
        };
        const clusters: LabelCluster[] = [];
        for (const group of lineGroups) {
            const colliding = clusters.find(
                (cluster) => Math.abs(cluster.y - group.y) < labelGapFont
            );
            if (colliding) {
                for (const family of group.families)
                    colliding.families.add(family);
                colliding.y =
                    (colliding.y * colliding.count + group.y) /
                    (colliding.count + 1);
                colliding.count += 1;
            } else {
                clusters.push({
                    y: group.y,
                    families: new Set(group.families),
                    count: 1
                });
            }
        }
        const contentFrame =
            this.getFrameContentFrame() ??
            this.glyphCanvas.getCanvasContentFrame();
        const pinScreenX = contentFrame.left + edgeMarginPx;
        const lineStartScreen = this.viewportManager.fontToScreenCoordinates(
            lineStartX,
            0
        );
        const lineStartVisible = lineStartScreen.x >= pinScreenX;
        const viewportLeftFontX = this.viewportManager.getFontSpaceCoordinates(
            pinScreenX,
            0
        ).x;
        this.ctx.save();
        this.ctx.font = `${fontSize}px 'Inter UI', sans-serif`;
        this.ctx.fillStyle = labelColor;
        this.ctx.textBaseline = 'middle';
        for (const cluster of clusters) {
            const text = formatAdditionalMetricFamiliesLabel(cluster.families);
            if (!text) continue;
            const textWidth = this.ctx.measureText(text).width;
            const rightAlignedLeft = lineStartX - lineGapFont - textWidth;
            const pinToViewportLeft =
                !lineStartVisible || rightAlignedLeft < viewportLeftFontX;
            this.ctx.save();
            if (!pinToViewportLeft) {
                this.ctx.translate(lineStartX, cluster.y);
                this.ctx.scale(1, -1);
                this.ctx.textAlign = 'right';
                this.ctx.fillText(text, -lineGapFont, 0);
            } else {
                this.ctx.translate(viewportLeftFontX, cluster.y);
                this.ctx.scale(1, -1);
                this.ctx.textAlign = 'left';
                this.ctx.fillText(text, 0, 0);
            }
            this.ctx.restore();
        }
        this.ctx.restore();
    }
    private drawTextModeKerningOverlay(): void {
        if (this.glyphCanvas.outlineEditor.active) return;
        if (this.glyphCanvas.outlineEditor.isPreviewMode) return;
        if (this.glyphCanvas.featureChangeAnimator?.isActive()) return;
        const markerOverlays =
            this.glyphCanvas.getTextModeKerningOverlayStates();
        const activeOverlay = this.glyphCanvas.getTextModeKerningOverlayState();
        if (markerOverlays.length === 0 && !activeOverlay) return;
        const palette = this.getActiveThemePalette();
        const positiveColor = palette.accentGreen;
        const negativeColor = palette.accentRed;
        const markerHeight = 20;
        const canvasRect = this.getFrameCanvasRect();
        const cull = this.computeVisibleFontBounds(
            this.viewportManager,
            canvasRect.width,
            canvasRect.height
        );
        this.ctx.save();
        for (const overlay of markerOverlays) {
            if (overlay.maxX <= overlay.minX) continue;
            if (
                cull &&
                (overlay.maxX < cull.minX ||
                    overlay.minX > cull.maxX ||
                    overlay.bottomY + markerHeight < cull.minY ||
                    overlay.bottomY > cull.maxY)
            ) {
                continue;
            }
            this.ctx.fillStyle =
                overlay.value > 0 ? positiveColor : negativeColor;
            this.ctx.fillRect(
                overlay.minX,
                overlay.bottomY,
                overlay.maxX - overlay.minX,
                markerHeight
            );
        }
        if (activeOverlay && activeOverlay.maxX > activeOverlay.minX) {
            this.ctx.globalAlpha = 0.22;
            this.ctx.fillStyle =
                activeOverlay.value > 0 ? positiveColor : negativeColor;
            this.ctx.fillRect(
                activeOverlay.minX,
                activeOverlay.bottomY,
                activeOverlay.maxX - activeOverlay.minX,
                activeOverlay.topY - activeOverlay.bottomY
            );
        }
        this.ctx.restore();
    }
    drawCachedExplicitGlyphOutline(outlineData: any, x: number, y: number) {
        if (!outlineData?.shapes || !Array.isArray(outlineData.shapes)) return;
        this.ctx.save();
        this.ctx.translate(x, y);
        this.ctx.beginPath();
        const fillContours: { nodes: Babelfont.Node[]; closed: boolean }[] = [];
        for (const shape of outlineData.shapes) {
            const nodes = getNodesFromOutlineShape(shape);
            if (!nodes || nodes.length === 0) continue;
            const closed = getClosedFromOutlineShape(shape);
            const fs = getOutlineShapeFormatSpecific(shape);
            const stroked =
                expandPenPathContours(nodes as any, closed, fs) ??
                expandStrokedPathContours(nodes, closed, fs);
            if (stroked !== null) {
                for (const expanded of stroked) {
                    if (!expanded.nodes.length) continue;
                    fillContours.push({
                        nodes: expanded.nodes as Babelfont.Node[],
                        closed: true
                    });
                }
                continue;
            }
            if (!closed) continue;
            fillContours.push({ nodes, closed });
        }
        const renderedFillContours =
            fillContours.length > 0 && getInktrapConfig().enabled
                ? this.applyInktrapsToContourList(fillContours)
                : fillContours;
        for (const contour of renderedFillContours) {
            if (!contour.nodes.length) continue;
            this.buildPathFromNodes(
                contour.nodes as Babelfont.Node[],
                contour.closed
            );
            this.ctx.closePath();
        }
        this.ctx.fill();
        this.ctx.restore();
    }
    private applyInktrapsToContourList(
        contours: Array<{ nodes: Babelfont.Node[]; closed: boolean }>
    ) {
        return applyInktrapsToContours(
            contours.map((c) => ({
                nodes: c.nodes.map((n) => ({
                    x: n.x,
                    y: n.y,
                    nodetype: n.nodetype,
                    smooth: Boolean(n.smooth)
                })),
                closed: c.closed
            })),
            undefined,
            (
                this.glyphCanvas?.outlineEditor as
                    | { getCurrentDrawingStationId?: () => string | null }
                    | undefined
            )?.getCurrentDrawingStationId?.() ?? null
        );
    }
    /**
     * Unified method to draw a hover label/tooltip with consistent styling.
     * Used for both glyph tooltips in text mode and component labels in edit mode.
     *
     * @param text - The label text to display
     * @param x - X position (center of the label) in font coordinates
     * @param y - Y position (top of the label box) in font coordinates
     * @param invScale - Inverse of current zoom scale for consistent sizing
     * @param offsetX - Optional X offset when canvas has been translated (e.g., inside drawOutlineEditor)
     * @param offsetY - Optional Y offset when canvas has been translated
     */
    drawHoverLabel(
        text: string,
        x: number,
        y: number,
        invScale: number,
        offsetX: number = 0,
        offsetY: number = 0
    ): void {
        const colors = this.getOutlineEditorColors();
        // Font size and metrics (scaled to remain constant regardless of zoom)
        const fontSize = 16 * invScale;
        this.ctx.font = `${fontSize}px 'Inter UI', sans-serif`;
        const metrics = this.ctx.measureText(text);
        const padding = 10 * invScale;
        const bgWidth = metrics.width + padding * 2;
        const bgHeight = fontSize * 1.8;
        // Calculate label bounds in font coordinates (before any adjustments)
        // The label is centered horizontally around x, and starts at y (top edge)
        const labelMinX = x - bgWidth / 2;
        const labelMaxX = x + bgWidth / 2;
        const labelMinY = y - bgHeight; // In flipped Y, label extends downward from y
        const labelMaxY = y;
        // Convert label corners to screen coordinates to check viewport bounds
        const scale = this.viewportManager.scale;
        const panX = this.viewportManager.panX;
        const panY = this.viewportManager.panY;
        // Screen coordinates (Y is flipped in font space)
        // Account for canvas translation offset when called from inside drawOutlineEditor
        const screenMinX = (labelMinX + offsetX) * scale + panX;
        const screenMaxX = (labelMaxX + offsetX) * scale + panX;
        const screenMinY = -(labelMaxY + offsetY) * scale + panY; // Top edge in screen space
        const screenMaxY = -(labelMinY + offsetY) * scale + panY; // Bottom edge in screen space
        // Canvas dimensions
        const contentFrame =
            this.getFrameContentFrame() ??
            this.glyphCanvas.getCanvasContentFrame();
        const canvasLeft = contentFrame.left;
        const canvasTop = contentFrame.top;
        const canvasWidth = contentFrame.width;
        const canvasHeight = contentFrame.height;
        // Use 1/3 of panToGlyph margin for tighter label constraint
        const margin = APP_SETTINGS.OUTLINE_EDITOR.CANVAS_MARGIN / 3;
        // Calculate adjustments needed to keep label within viewport
        let adjustX = 0;
        let adjustY = 0;
        // Check horizontal bounds
        if (screenMinX < canvasLeft + margin) {
            adjustX = (canvasLeft + margin - screenMinX) / scale; // Move right
        } else if (screenMaxX > canvasLeft + canvasWidth - margin) {
            adjustX = (canvasLeft + canvasWidth - margin - screenMaxX) / scale; // Move left
        }
        // Check vertical bounds (remember screen Y is flipped)
        if (screenMinY < canvasTop + margin) {
            adjustY = -(canvasTop + margin - screenMinY) / scale; // Move down in font space
        } else if (screenMaxY > canvasTop + canvasHeight - margin) {
            adjustY = -(canvasTop + canvasHeight - margin - screenMaxY) / scale; // Move up in font space
        }
        // Apply adjustments to position
        const adjustedX = x + adjustX;
        const adjustedY = y + adjustY;
        // Save context to flip text right-side up
        this.ctx.save();
        this.ctx.translate(adjustedX, adjustedY);
        this.ctx.scale(1, -1); // Flip Y to make text right-side up
        // Center horizontally around origin
        const bgX = -bgWidth / 2;
        const bgY = 0; // Top of box at origin
        // Draw background with rounded corners
        const radius = 4 * invScale;
        this.ctx.fillStyle = colors.HOVER_LABEL_BG;
        this.ctx.beginPath();
        this.pathRoundedRect(bgX, bgY, bgWidth, bgHeight, radius);
        this.ctx.fill();
        // Draw border
        this.ctx.strokeStyle = colors.HOVER_LABEL_BORDER;
        this.ctx.lineWidth = 1 * invScale;
        this.ctx.beginPath();
        this.pathRoundedRect(bgX, bgY, bgWidth, bgHeight, radius);
        this.ctx.stroke();
        // Draw text with explicit baseline for consistent rendering
        this.ctx.fillStyle = colors.HOVER_LABEL_TEXT;
        this.ctx.textBaseline = 'top';
        this.ctx.textAlign = 'left';
        this.ctx.fillText(text, bgX + padding, bgY + padding - 3 * invScale);
        this.ctx.restore();
    }
    private pathRoundedRect(
        x: number,
        y: number,
        width: number,
        height: number,
        radius: number
    ): void {
        if (typeof this.ctx.roundRect === 'function') {
            this.ctx.roundRect(x, y, width, height, radius);
            return;
        }
        this.ctx.rect(x, y, width, height);
    }
    private getGuideColor(scope: 'station' | 'drawing'): string {
        return scope === 'station'
            ? 'rgba(220, 64, 64, 0.95)'
            : 'rgba(64, 128, 235, 0.95)';
    }
    private drawGuideLabel(
        text: string,
        x: number,
        y: number,
        invScale: number,
        isDarkTheme: boolean
    ): void {
        this.ctx.save();
        this.ctx.translate(x, y);
        this.ctx.scale(1, -1);
        const fontSize = 11 * invScale;
        const padding = 2 * invScale;
        const offsetX = 8 * invScale;
        const offsetY = 8 * invScale;
        this.ctx.textBaseline = 'top';
        this.drawLabelBadge(
            text,
            `${fontSize}px 'Inter UI', sans-serif`,
            offsetX,
            -offsetY - fontSize + 1 * invScale,
            -offsetY - fontSize - padding + 1 * invScale,
            fontSize,
            padding,
            isDarkTheme,
            0.8
        );
        this.ctx.restore();
    }
    private getNodeChromeFontRadius(invScale: number): number {
        const settings = APP_SETTINGS.OUTLINE_EDITOR;
        return (
            interpolateOutlineChromeScreenSize(
                this.viewportManager.scale,
                settings.NODE_SIZE_AT_MIN_ZOOM,
                settings.NODE_SIZE_AT_MID_ZOOM,
                settings.NODE_SIZE_AT_MAX_ZOOM
            ) * invScale
        );
    }
    private getAnchorChromeFontRadius(
        invScale: number,
        coincidentWithNode: boolean,
        isDiamond: boolean
    ): number {
        const nodeRadius = this.getNodeChromeFontRadius(invScale);
        const settings = APP_SETTINGS.OUTLINE_EDITOR;
        if (coincidentWithNode) return nodeRadius * settings.ANCHOR_SIZE_RATIO;
        return isDiamond
            ? nodeRadius * settings.NODE_DIAMOND_SIZE_RATIO
            : nodeRadius;
    }
    private addOutlineChromePath(
        kind: 'circle' | 'square' | 'diamond',
        radius: number
    ): void {
        if (kind === 'circle') {
            this.ctx.moveTo(radius, 0);
            this.ctx.arc(0, 0, radius, 0, Math.PI * 2);
        } else if (kind === 'diamond') {
            this.ctx.moveTo(0, radius);
            this.ctx.lineTo(radius, 0);
            this.ctx.lineTo(0, -radius);
            this.ctx.lineTo(-radius, 0);
            this.ctx.closePath();
        } else this.ctx.rect(-radius, -radius, radius * 2, radius * 2);
    }
    private paintTransientAnchors(
        invScale: number,
        isDarkTheme: boolean,
        anchorLabels: Array<{
            name: string;
            x: number;
            y: number;
            anchorSize: number;
            fontSize: number;
        }>
    ): void {
        if (
            this.viewportManager.scale <
                APP_SETTINGS.OUTLINE_EDITOR.MIN_ZOOM_FOR_HANDLES ||
            this.glyphCanvas.outlineEditor.isPaintingInterpolatedPreview?.()
        )
            return;
        const anchors =
            this.glyphCanvas.outlineEditor.visibleTransientAnchors();
        if (!anchors.length) return;
        const colors = this.getOutlineEditorColors(isDarkTheme);
        const fontSize = 12 * invScale;
        for (const anchor of anchors) {
            const isHovered =
                this.glyphCanvas.outlineEditor.hoveredTransientAnchor?.name ===
                anchor.name;
            const isSelected =
                this.glyphCanvas.outlineEditor.isDraggingTransientAnchor ||
                this.glyphCanvas.outlineEditor.selectedTransientAnchor?.name ===
                    anchor.name;
            const anchorSize = this.getAnchorChromeFontRadius(
                invScale,
                false,
                false
            );
            const scaledAnchorSize =
                anchorSize * outlineChromeStateScale(isSelected, isHovered);
            this.ctx.save();
            this.ctx.translate(anchor.x, anchor.y);
            this.applyInverseComponentTransform();
            this.paintOutlineChrome(
                'square',
                scaledAnchorSize,
                colors.TRANSIENT_ANCHOR_STROKE,
                isSelected
                    ? colors.TRANSIENT_ANCHOR_SELECTED
                    : colors.TRANSIENT_ANCHOR_NORMAL,
                APP_SETTINGS.OUTLINE_EDITOR.NODE_CHROME_STROKE_WIDTH * invScale
            );
            this.ctx.restore();
            if (isSelected || isHovered) {
                anchorLabels.push({
                    name: anchor.name,
                    x: anchor.x,
                    y: anchor.y,
                    anchorSize: scaledAnchorSize,
                    fontSize
                });
            }
        }
    }
    private pathOutlineChrome(
        kind: 'circle' | 'square' | 'diamond',
        radius: number
    ): void {
        this.ctx.beginPath();
        this.addOutlineChromePath(kind, radius);
    }
    private paintOutlineChrome(
        kind: 'circle' | 'square' | 'diamond',
        radius: number,
        strokeColor: string,
        fillColor: string | null,
        strokeWidth: number,
        fillComposite: GlobalCompositeOperation | null = null
    ): void {
        this.pathOutlineChrome(kind, radius);
        if (fillColor) {
            this.ctx.save();
            if (fillComposite)
                this.ctx.globalCompositeOperation = fillComposite;
            this.ctx.fillStyle = fillColor;
            this.ctx.fill();
            this.ctx.restore();
        }
        this.ctx.lineJoin = 'miter';
        this.ctx.lineWidth = strokeWidth;
        this.ctx.strokeStyle = strokeColor;
        this.ctx.stroke();
    }
    private getZoneHaloWidth(
        objectRadius: number,
        kind: 'circle' | 'square' | 'diamond'
    ): number {
        const settings = APP_SETTINGS.OUTLINE_EDITOR;
        const width = objectRadius * settings.NODE_ZONE_HALO_SIZE_RATIO;
        return kind === 'diamond'
            ? width * settings.NODE_DIAMOND_SIZE_RATIO
            : width;
    }
    private paintZoneHalo(
        kind: 'circle' | 'square' | 'diamond',
        radius: number,
        chromeStrokeWidth: number,
        haloColor: string,
        haloOpacity: number,
        haloStrokeWidth: number
    ): void {
        const innerRadius = radius + chromeStrokeWidth / 2;
        const outerRadius = innerRadius + haloStrokeWidth;
        this.ctx.save();
        this.ctx.globalAlpha = haloOpacity;
        this.ctx.fillStyle = haloColor;
        this.ctx.beginPath();
        this.addOutlineChromePath(kind, outerRadius);
        this.addOutlineChromePath(kind, innerRadius);
        this.ctx.fill('evenodd');
        this.ctx.restore();
    }
    /**
     * LSB/RSB handle accents match property-panel kerning-side colors
     * (second = orange/left, first = blue/right).
     */
    private getSidebearingAccentColors(): { left: string; right: string } {
        const palette = this.getActiveThemePalette();
        const fallback = this.getOutlineEditorColors(
            palette.isDark
        ).SIDEBEARING_SELECTED;
        return {
            left: palette.kerningAccentSecond || fallback,
            right: palette.kerningAccentFirst || fallback
        };
    }
    private getCurrentDrawingAdvanceWidth(): number {
        const overlayWidth =
            this.glyphCanvas.outlineEditor.getLiveSidebearingOverlayWidth();
        if (typeof overlayWidth === 'number' && Number.isFinite(overlayWidth))
            return overlayWidth;
        const drawingWidth =
            this.glyphCanvas.outlineEditor.getCurrentDrawingDataFromStack()
                ?.width;
        return typeof drawingWidth === 'number' && Number.isFinite(drawingWidth)
            ? drawingWidth
            : 0;
    }
    private isOnVerticalMetricLine(x: number, y: number): boolean {
        const tolerance =
            APP_SETTINGS.OUTLINE_EDITOR.NODE_ON_DELIMITER_TOLERANCE;
        const transform =
            this.glyphCanvas.outlineEditor.getAccumulatedTransform();
        const world = applyAffineToPoint(transform, x, y);
        if (Math.abs(world.y) <= tolerance) return true;
        const metricYs = getVisibleVerticalMetricValues(
            this.glyphCanvas.outlineEditor.renderVerticalMetrics
        );
        for (const metricY of metricYs) {
            if (Math.abs(world.y - metricY) <= tolerance) return true;
        }
        return false;
    }
    private isOnCurveDiamondNode(x: number, y: number): boolean {
        const tolerance =
            APP_SETTINGS.OUTLINE_EDITOR.NODE_ON_DELIMITER_TOLERANCE;
        if (Math.abs(x) <= tolerance) return true;
        const width = this.getCurrentDrawingAdvanceWidth();
        if (Math.abs(x - width) <= tolerance) return true;
        if (this.isOnVerticalMetricLine(x, y)) return true;
        const transform =
            this.glyphCanvas.outlineEditor.getAccumulatedTransform();
        const world = applyAffineToPoint(transform, x, y);
        for (const guide of this.glyphCanvas.outlineEditor.getVisibleGuides()) {
            const angleRad = (guide.rootAngle * Math.PI) / 180;
            const dirX = Math.cos(angleRad);
            const dirY = Math.sin(angleRad);
            const distance = Math.abs(
                (world.x - guide.rootX) * dirY - (world.y - guide.rootY) * dirX
            );
            if (distance <= tolerance) return true;
        }
        return false;
    }
    private shouldPaintZoneHalo(x: number, y: number): boolean {
        return (
            this.isOnCurveDiamondNode(x, y) || this.isNodeInOvershootArea(x, y)
        );
    }
    private isNodeInOvershootArea(x: number, y: number): boolean {
        const bands = getMetricOvershootBands(
            this.glyphCanvas.outlineEditor.renderVerticalMetrics,
            true
        );
        if (bands.length === 0) return false;
        const tolerance =
            APP_SETTINGS.OUTLINE_EDITOR.NODE_ON_DELIMITER_TOLERANCE;
        const transform =
            this.glyphCanvas.outlineEditor.getAccumulatedTransform();
        const world = applyAffineToPoint(transform, x, y);
        for (const band of bands) {
            const metricY = band.y;
            const overshootY = band.y + band.overshoot;
            const yMin = Math.min(metricY, overshootY);
            const yMax = Math.max(metricY, overshootY);
            if (yMax - yMin < 1e-8) continue;
            if (world.y >= yMin - tolerance && world.y <= yMax + tolerance)
                return true;
        }
        return false;
    }
    private strokeTrimmedHandleLine(
        fromX: number,
        fromY: number,
        toX: number,
        toY: number,
        fromRadius: number,
        toRadius: number
    ): void {
        const dx = toX - fromX;
        const dy = toY - fromY;
        const distance = Math.hypot(dx, dy);
        if (distance <= fromRadius + toRadius || distance === 0) return;
        const ux = dx / distance;
        const uy = dy / distance;
        this.ctx.beginPath();
        this.ctx.moveTo(fromX + ux * fromRadius, fromY + uy * fromRadius);
        this.ctx.lineTo(toX - ux * toRadius, toY - uy * toRadius);
        this.ctx.stroke();
    }
    private drawOutlineGuides(
        guides: Array<{
            scope: 'station' | 'drawing';
            index: number;
            guide: Babelfont.Guide;
            rootX: number;
            rootY: number;
            rootAngle: number;
        }>,
        invScale: number,
        isDarkTheme: boolean,
        phase: 'lines' | 'handles' = 'lines'
    ): void {
        if (guides.length === 0) return;
        const minZoomForHandles =
            APP_SETTINGS.OUTLINE_EDITOR.MIN_ZOOM_FOR_HANDLES;
        if (this.viewportManager.scale < minZoomForHandles) return;
        const viewportExtent =
            (Math.max(this.canvas.width, this.canvas.height) /
                window.devicePixelRatio /
                this.viewportManager.scale) *
            2;
        const baseHandleRadius = this.getNodeChromeFontRadius(invScale);
        if (phase !== 'handles') {
            this.withContentFrameClip(() => {
                for (const guideEntry of guides) {
                    const angleRad = (guideEntry.rootAngle * Math.PI) / 180;
                    const dirX = Math.cos(angleRad);
                    const dirY = Math.sin(angleRad);
                    const color = this.getGuideColor(guideEntry.scope);
                    this.ctx.save();
                    this.ctx.strokeStyle = color;
                    this.ctx.lineWidth = 1 * invScale;
                    this.ctx.beginPath();
                    this.ctx.moveTo(
                        guideEntry.rootX - dirX * viewportExtent,
                        guideEntry.rootY - dirY * viewportExtent
                    );
                    this.ctx.lineTo(
                        guideEntry.rootX + dirX * viewportExtent,
                        guideEntry.rootY + dirY * viewportExtent
                    );
                    this.ctx.stroke();
                    this.ctx.restore();
                }
            });
        }
        if (phase === 'lines') return;
        const hoveredGuideHandle =
            this.glyphCanvas.outlineEditor.hoveredGuideHandle;
        const selectedGuideHandle =
            this.glyphCanvas.outlineEditor.selectedGuideHandle;
        this.withContentFrameClip(() => {
            for (const guideEntry of guides) {
                const isHovered = sameGuideHandle(
                    guideEntry,
                    hoveredGuideHandle
                );
                const isSelected = sameGuideHandle(
                    guideEntry,
                    selectedGuideHandle
                );
                const color = this.getGuideColor(guideEntry.scope);
                const handleRadius =
                    baseHandleRadius *
                    outlineChromeStateScale(isSelected, isHovered);
                this.ctx.save();
                this.ctx.translate(guideEntry.rootX, guideEntry.rootY);
                this.ctx.beginPath();
                this.ctx.arc(0, 0, handleRadius, 0, Math.PI * 2);
                this.ctx.fillStyle = color;
                this.ctx.fill();
                this.ctx.lineWidth = 1 * invScale;
                this.ctx.strokeStyle = isDarkTheme
                    ? 'rgba(0, 0, 0, 0.9)'
                    : 'rgba(255, 255, 255, 0.95)';
                this.ctx.stroke();
                this.ctx.restore();
                if (guideEntry.guide.name) {
                    this.drawGuideLabel(
                        guideEntry.guide.name,
                        guideEntry.rootX,
                        guideEntry.rootY,
                        invScale,
                        isDarkTheme
                    );
                }
            }
        });
    }
    /**
     * Clip drawing to the camera box above the overlay property panel.
     * The clip is applied in device pixels so it stays correct after the
     * glyph-origin translate used by outline drawing.
     */
    private withContentFrameClip(draw: () => void): void {
        const frame = this.getFrameContentFrame();
        const canvas = this.canvas;
        if (!frame || frame.width <= 0 || frame.height <= 0 || !canvas) {
            draw();
            return;
        }
        const rect = this.getFrameCanvasRect();
        if (rect.width <= 0 || rect.height <= 0) {
            draw();
            return;
        }
        const currentTransform = this.ctx.getTransform();
        this.ctx.save();
        this.ctx.setTransform(1, 0, 0, 1, 0, 0);
        this.ctx.beginPath();
        this.ctx.rect(
            (frame.left / rect.width) * canvas.width,
            (frame.top / rect.height) * canvas.height,
            (frame.width / rect.width) * canvas.width,
            (frame.height / rect.height) * canvas.height
        );
        this.ctx.clip();
        this.ctx.setTransform(currentTransform);
        draw();
        this.ctx.restore();
    }
    drawGlyphTooltip() {
        // Draw glyph name tooltip on hover (in font coordinate space)
        // Don't show tooltip for the selected glyph in glyph edit mode
        // Don't show tooltip in preview mode
        if (
            !this.glyphCanvas.outlineEditor.isPreviewMode &&
            this.glyphCanvas.outlineEditor.hoveredGlyphIndex >= 0 &&
            this.glyphCanvas.outlineEditor.hoveredGlyphIndex <
                this.textRunEditor.shapedGlyphs.length
        ) {
            // Skip tooltip for selected glyph in glyph edit mode
            if (
                this.glyphCanvas.outlineEditor.active &&
                this.glyphCanvas.outlineEditor.hoveredGlyphIndex ===
                    this.textRunEditor.selectedGlyphIndex
            )
                return;
            const hoveredIndex =
                this.glyphCanvas.outlineEditor.hoveredGlyphIndex;
            const glyphId = this.textRunEditor.shapedGlyphs[hoveredIndex].g;
            // Get actual glyph name from the shaped glyph ID (after OpenType feature substitutions)
            // This ensures we show the correct glyph name (e.g., "a.ss04" instead of "a")
            let glyphName: string;
            if (this.textRunEditor.fontBlob) {
                try {
                    glyphName = get_glyph_name(
                        this.textRunEditor.fontBlob,
                        glyphId
                    );
                } catch (e) {
                    console.warn(
                        `Failed to get glyph name for GID ${glyphId}:`,
                        e
                    );
                    glyphName = `GID ${glyphId}`;
                }
            } else glyphName = `GID ${glyphId}`;
            // Get glyph position and advance from shaped data
            const shapedGlyph =
                this.textRunEditor.shapedGlyphs[
                    this.glyphCanvas.outlineEditor.hoveredGlyphIndex
                ];
            const glyphBounds =
                this.glyphCanvas.glyphBounds[
                    this.glyphCanvas.outlineEditor.hoveredGlyphIndex
                ];
            const glyphWidth = shapedGlyph.ax || 0;
            const glyphOriginY =
                glyphBounds?.y ??
                this.textRunEditor._getGlyphPosition(hoveredIndex).yOffset;
            const isEmptyGlyph = !!glyphBounds?.isEmpty;
            // Use visual bounding box for positioning. Empty glyphs have no ink,
            // so center on the advance width and place the label under baseline.
            const visualMinX = isEmptyGlyph ? 0 : glyphBounds?.x1 || 0;
            const visualMaxX = isEmptyGlyph
                ? glyphWidth
                : glyphBounds?.x2 || glyphWidth;
            const visualMinY = isEmptyGlyph ? 0 : glyphBounds?.y1 || 0;
            // Position tooltip centered under the glyph's visual bounding box
            // In font coordinates: Y increases upward, so negative Y is below baseline
            const tooltipX =
                (glyphBounds?.x ?? 0) + (visualMinX + visualMaxX) / 2;
            const tooltipY = glyphOriginY + visualMinY - 100; // 100 units below bottom of visual bounding box / baseline
            const invScale = this.chromeInvScale();
            this.drawHoverLabel(glyphName, tooltipX, tooltipY, invScale);
        }
    }
    /**
     * Helper method to get bounding box of component shapes
     */
    private getComponentBounds(shapes: any[]): ComponentBounds2D {
        const bounds = Drawing.calculateShapeBounds(shapes);
        if (!bounds) {
            return {
                minX: Infinity,
                minY: Infinity,
                maxX: -Infinity,
                maxY: -Infinity,
                hasPoints: false
            };
        }
        return {
            minX: bounds.minX,
            minY: bounds.minY,
            maxX: bounds.maxX,
            maxY: bounds.maxY,
            hasPoints: true
        };
    }
    private getPathFillColor(isDarkTheme: boolean): string {
        const alpha = getPathFillOpacity();
        return isDarkTheme
            ? `rgba(255, 255, 255, ${alpha})`
            : `rgba(0, 0, 0, ${alpha})`;
    }
    private getSubtractionStrokeColor(): string {
        return withColorAlpha(this.getActiveThemePalette().accentMagenta, 0.85);
    }
    private getSubtractionFillColor(): string {
        return withColorAlpha(
            this.getActiveThemePalette().accentMagenta,
            getPathFillOpacity()
        );
    }
    private subtractionOutlineDash(invScale: number): number[] {
        const [dash, gap] =
            APP_SETTINGS.OUTLINE_EDITOR.SUBTRACTION_OUTLINE_DASH;
        return [dash * invScale, gap * invScale];
    }
    private computeComponentFillColor(
        isAutomatic: boolean,
        isSelected: boolean,
        isHovered: boolean,
        isInterpolated: boolean
    ): string {
        const fills = APP_SETTINGS.OUTLINE_EDITOR.COMPONENT_FILLS;
        let fillColor = isAutomatic
            ? isSelected
                ? fills.AUTO_SELECTED
                : isHovered
                  ? fills.AUTO_HOVERED
                  : fills.AUTO_NORMAL
            : isSelected
              ? fills.MANUAL_SELECTED
              : isHovered
                ? fills.MANUAL_HOVERED
                : fills.MANUAL_NORMAL;
        fillColor = toRgba(fillColor);
        if (isInterpolated) fillColor = desaturateColor(fillColor);
        return fillColor;
    }
    private getComponentPunchFillStyle(
        shapeIndex: number,
        isAutomatic: boolean
    ): string {
        const isInterpolated =
            this.glyphCanvas.outlineEditor.isPaintingInterpolatedPreview();
        const isHovered =
            !isInterpolated &&
            this.glyphCanvas.outlineEditor.hoveredComponentIndex === shapeIndex;
        const isSelected =
            !isInterpolated &&
            this.glyphCanvas.outlineEditor.selectedComponents.includes(
                shapeIndex
            );
        return this.computeComponentFillColor(
            isAutomatic,
            isSelected,
            isHovered,
            isInterpolated
        );
    }
    private fillPunchFillContoursOnContext(contours: PunchFillContour[]): void {
        fillPunchFillContoursOnContext(
            this.ctx,
            contours,
            (ctx, nodes) => {
                this.buildPathFromNodes(nodes as Babelfont.Node[], true);
                ctx.closePath();
            },
            this.getSubtractionFillColor()
        );
    }
    private fillOutlineEditorPunchOut(
        drawingData: { shapes?: unknown[] },
        localFillStyle: string
    ): void {
        const isAutomatic = isAutomaticallyAlignedComponentDrawing(
            drawingData as ComponentAlignmentDrawingSnapshot
        );
        const contours = collectPunchFillContours(
            drawingData.shapes,
            createIdentityAffine(),
            localFillStyle,
            {
                defaultClosed: false,
                componentFillFor: (_component, shapeIndex) =>
                    this.getComponentPunchFillStyle(shapeIndex, isAutomatic)
            }
        );
        if (!contours.length) return;
        const main = this.ctx;
        const canvas = main.canvas;
        const transform = main.getTransform();
        // Compute the clipped screen-space bounding box of all punch-out
        // contours so the scratch canvas only covers the active glyph
        // instead of allocating a permanent 23 MB full-viewport bitmap.
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const contour of contours) {
            for (const node of contour.nodes) {
                const sx =
                    transform.a * node.x + transform.c * node.y + transform.e;
                const sy =
                    transform.b * node.x + transform.d * node.y + transform.f;
                if (sx < minX) minX = sx;
                if (sy < minY) minY = sy;
                if (sx > maxX) maxX = sx;
                if (sy > maxY) maxY = sy;
            }
        }
        if (!Number.isFinite(minX) || !Number.isFinite(minY)) return;
        const pad = 2;
        const clipMinX = Math.max(0, Math.floor(minX - pad));
        const clipMinY = Math.max(0, Math.floor(minY - pad));
        const clipMaxX = Math.min(canvas.width, Math.ceil(maxX + pad));
        const clipMaxY = Math.min(canvas.height, Math.ceil(maxY + pad));
        const scratchWidth = clipMaxX - clipMinX;
        const scratchHeight = clipMaxY - clipMinY;
        if (scratchWidth <= 0 || scratchHeight <= 0) return;
        if (!this.punchOutScratch)
            this.punchOutScratch = document.createElement('canvas');
        const offscreen = this.punchOutScratch;
        if (
            offscreen.width !== scratchWidth ||
            offscreen.height !== scratchHeight
        ) {
            offscreen.width = scratchWidth;
            offscreen.height = scratchHeight;
        }
        const offscreenCtx = offscreen.getContext('2d');
        if (!offscreenCtx) {
            this.fillPunchFillContoursOnContext(contours);
            return;
        }
        offscreenCtx.setTransform(1, 0, 0, 1, 0, 0);
        offscreenCtx.clearRect(0, 0, scratchWidth, scratchHeight);
        this.applyMatrixTransform(
            transform,
            'set',
            offscreenCtx,
            -clipMinX,
            -clipMinY
        );
        const previous = this.ctx;
        this.ctx = offscreenCtx;
        try {
            this.fillPunchFillContoursOnContext(contours);
        } finally {
            this.ctx = previous;
        }
        main.save();
        main.setTransform(1, 0, 0, 1, 0, 0);
        main.drawImage(offscreen, clipMinX, clipMinY);
        main.restore();
        // Release backing store immediately if this scratch exceeds 1 MB
        // (512×512×4) so zoomed-in glyphs never retain multi-MB bitmaps.
        if (scratchWidth * scratchHeight > 512 * 512) {
            offscreen.width = 0;
            offscreen.height = 0;
        }
    }
    private drawStrokedPathBackgroundOutlines(
        drawingData: { shapes?: unknown[] },
        isDarkTheme: boolean,
        invScale: number
    ): void {
        const shapes = drawingData?.shapes;
        if (!Array.isArray(shapes) || shapes.length === 0) return;
        const strokeColor = isDarkTheme
            ? `rgba(255, 255, 255, ${APP_SETTINGS.OUTLINE_EDITOR.OUTLINE_OPACITY})`
            : `rgba(0, 0, 0, ${APP_SETTINGS.OUTLINE_EDITOR.OUTLINE_OPACITY})`;
        let drewAny = false;
        this.ctx.save();
        this.ctx.beginPath();
        const collectedContours: {
            nodes: Babelfont.Node[];
            closed: boolean;
        }[] = [];
        const inktrapsActive = getInktrapConfig().enabled;
        for (const shape of shapes) {
            if (!shape || typeof shape !== 'object') continue;
            if ('reference' in shape || 'Component' in shape) continue;
            const nodes = getNodesFromOutlineShape(shape);
            if (!nodes || nodes.length === 0) continue;
            const closed = getClosedFromOutlineShape(shape);
            const fs = getOutlineShapeFormatSpecific(shape);
            const expanded =
                expandPenPathContours(nodes as any, closed, fs) ??
                expandStrokedPathContours(nodes, closed, fs);
            if (expanded && expanded.length > 0) {
                for (const contour of expanded) {
                    if (!contour.nodes.length) continue;
                    collectedContours.push({
                        nodes: contour.nodes as Babelfont.Node[],
                        closed: true
                    });
                }
            } else if (inktrapsActive && closed) {
                collectedContours.push({
                    nodes: nodes as Babelfont.Node[],
                    closed: true
                });
            }
        }
        const finalContours =
            inktrapsActive && collectedContours.length > 0
                ? this.applyInktrapsToContourList(collectedContours)
                : collectedContours;
        for (const contour of finalContours) {
            if (!contour.nodes.length) continue;
            this.buildPathFromNodes(contour.nodes as Babelfont.Node[], true);
            this.ctx.closePath();
            drewAny = true;
        }
        if (drewAny) {
            this.ctx.strokeStyle = strokeColor;
            this.ctx.lineWidth =
                APP_SETTINGS.OUTLINE_EDITOR.OUTLINE_STROKE_WIDTH * invScale;
            this.ctx.stroke();
        }
        this.ctx.restore();
    }
    private drawPenTripletChrome(
        h: PenEvaluatedHandle,
        options: {
            accent: string;
            mutedStroke: string;
            diamondFill: string;
            invScale: number;
            isSelected: boolean;
            hotPart:
                'center' | 'left' | 'right' | 'tensionIn' | 'tensionOut' | null;
            isPreview?: boolean;
            closed?: boolean;
            segmentCount?: number;
            isDarkTheme?: boolean;
            showTensionKnobs?: boolean;
            fenceState?: {
                hitAngleFence: boolean;
                hitInnerFoldFence: boolean;
                snappedCenter: boolean;
            } | null;
        }
    ): void {
        const {
            accent,
            mutedStroke,
            diamondFill,
            invScale,
            isSelected,
            hotPart,
            isPreview,
            closed = false,
            segmentCount = 0,
            isDarkTheme = false,
            showTensionKnobs = false,
            fenceState = null
        } = options;
        const isActive = isSelected || hotPart !== null || Boolean(isPreview);
        const diamondRadius = 4.25 * invScale;
        const centerRadius = 3.75 * invScale;

        this.ctx.save();
        if (isPreview) this.ctx.globalAlpha = 0.72;

        // Triplet bar spanning left <-> right outer pen handles (V/L-bracket for corner miters)
        this.ctx.save();
        this.ctx.beginPath();
        if (h.isCorner) {
            this.ctx.moveTo(h.lx, h.ly);
            this.ctx.lineTo(h.cx, h.cy);
            this.ctx.lineTo(h.rx, h.ry);
        } else {
            this.ctx.moveTo(h.lx, h.ly);
            this.ctx.lineTo(h.rx, h.ry);
        }
        this.ctx.strokeStyle = isActive ? accent : mutedStroke;
        this.ctx.lineWidth = (isActive ? 1.35 : 1) * invScale;
        this.ctx.setLineDash([3 * invScale, 2 * invScale]);
        this.ctx.stroke();
        this.ctx.restore();

        // Solid cut-edge bar across Q1..Q2 when a corner pen point has Cut enabled
        if (
            h.isCorner &&
            h.cornerCut &&
            typeof h.cutQ1x === 'number' &&
            typeof h.cutQ1y === 'number' &&
            typeof h.cutQ2x === 'number' &&
            typeof h.cutQ2y === 'number'
        ) {
            this.ctx.save();
            this.ctx.beginPath();
            this.ctx.moveTo(h.cutQ1x, h.cutQ1y);
            this.ctx.lineTo(h.cutQ2x, h.cutQ2y);
            this.ctx.strokeStyle = isActive ? accent : mutedStroke;
            this.ctx.lineWidth = (isActive ? 2.2 : 1.5) * invScale;
            this.ctx.lineCap = 'round';
            this.ctx.stroke();
            this.ctx.restore();
        }

        // Center point ring/dot on skeleton
        const centerHot = hotPart === 'center' || isSelected;
        this.ctx.beginPath();
        this.ctx.arc(
            h.cx,
            h.cy,
            centerHot ? centerRadius * 1.25 : centerRadius,
            0,
            Math.PI * 2
        );
        if (centerHot || isPreview) {
            this.ctx.fillStyle = accent;
            this.ctx.fill();
        } else {
            this.ctx.fillStyle = diamondFill;
            this.ctx.fill();
        }
        this.ctx.strokeStyle = isActive ? accent : mutedStroke;
        this.ctx.lineWidth = 1.25 * invScale;
        this.ctx.stroke();

        // Outer diamond pen handles at left & right edges
        for (const side of ['left', 'right'] as const) {
            const px = side === 'left' ? h.lx : h.rx;
            const py = side === 'left' ? h.ly : h.ry;
            const sideHot = hotPart === side;
            const r = sideHot ? diamondRadius * 1.3 : diamondRadius;
            this.ctx.beginPath();
            this.ctx.moveTo(px, py - r);
            this.ctx.lineTo(px + r, py);
            this.ctx.lineTo(px, py + r);
            this.ctx.lineTo(px - r, py);
            this.ctx.closePath();
            this.ctx.fillStyle =
                sideHot || isSelected || isPreview ? accent : diamondFill;
            this.ctx.fill();
            this.ctx.strokeStyle = isActive ? accent : mutedStroke;
            this.ctx.lineWidth = 1.25 * invScale;
            this.ctx.stroke();
        }

        // Amber ±60° angle fence fan when dragging hits the angle limit
        if (fenceState?.hitAngleFence) {
            const fanLen =
                Math.max(h.leftWidth, h.rightWidth, 30 * invScale) * 1.15;
            const maxRad = (MAX_PEN_ANGLE_DEG * Math.PI) / 180;
            this.ctx.save();
            this.ctx.strokeStyle = '#f59e0b';
            this.ctx.lineWidth = 1.2 * invScale;
            this.ctx.setLineDash([3 * invScale, 2.5 * invScale]);
            for (const sign of [-1, 1] as const) {
                const rad = sign * maxRad;
                const s = Math.sin(rad);
                const c = Math.cos(rad);
                const dx = h.nx * c - h.ny * s;
                const dy = h.nx * s + h.ny * c;
                this.ctx.beginPath();
                this.ctx.moveTo(h.cx - dx * fanLen, h.cy - dy * fanLen);
                this.ctx.lineTo(h.cx + dx * fanLen, h.cy + dy * fanLen);
                this.ctx.stroke();
            }
            this.ctx.restore();
        }

        // 50/50 center detent ring when Alt-dragging snaps through the midpoint
        if (fenceState?.snappedCenter) {
            this.ctx.save();
            this.ctx.beginPath();
            this.ctx.arc(h.cx, h.cy, 8.5 * invScale, 0, Math.PI * 2);
            this.ctx.strokeStyle = '#10b981';
            this.ctx.lineWidth = 1.35 * invScale;
            this.ctx.setLineDash([2.5 * invScale, 2 * invScale]);
            this.ctx.stroke();
            this.ctx.restore();
        }

        // Amber ring on active outer diamond when soft-fenced at inner fold limit
        if (
            fenceState?.hitInnerFoldFence &&
            (hotPart === 'left' || hotPart === 'right')
        ) {
            const fx = hotPart === 'left' ? h.lx : h.rx;
            const fy = hotPart === 'left' ? h.ly : h.ry;
            this.ctx.save();
            this.ctx.beginPath();
            this.ctx.arc(fx, fy, 9 * invScale, 0, Math.PI * 2);
            this.ctx.strokeStyle = '#f59e0b';
            this.ctx.lineWidth = 1.4 * invScale;
            this.ctx.setLineDash([2.5 * invScale, 2 * invScale]);
            this.ctx.stroke();
            this.ctx.restore();
        }

        // Incoming / outgoing tension rail + 1.00 snap notch + knobs along the skeleton tangent
        const hasModifiedTension =
            Math.abs((h.tensionIn ?? 1) - 1) > 0.01 ||
            Math.abs((h.tensionOut ?? 1) - 1) > 0.01;
        if (
            !isPreview &&
            segmentCount > 0 &&
            (showTensionKnobs ||
                isSelected ||
                hotPart === 'tensionIn' ||
                hotPart === 'tensionOut' ||
                hasModifiedTension)
        ) {
            const { inRail, outRail } = getPenTensionRailGeometry(
                h,
                closed,
                segmentCount,
                invScale
            );
            const tensionColor = isDarkTheme ? '#a78bfa' : '#7c3aed';
            const railColor = isDarkTheme
                ? 'rgba(167, 139, 250, 0.35)'
                : 'rgba(124, 58, 237, 0.28)';
            const knobR = 3.1 * invScale;
            const tickHalf = 4.2 * invScale;
            const endHalf = 2.6 * invScale;
            const perpX = -h.ty;
            const perpY = h.tx;

            for (const [part, rail] of [
                ['tensionIn', inRail],
                ['tensionOut', outRail]
            ] as const) {
                if (!rail) continue;
                const isHot = hotPart === part;
                const showFullRail = isHot || isSelected;
                const r = isHot ? knobR * 1.3 : knobR;

                if (showFullRail) {
                    // Full fenced rail [0.20 .. 2.50] with end-stops and 1.00 snap notch
                    this.ctx.beginPath();
                    this.ctx.moveTo(rail.minPt.x, rail.minPt.y);
                    this.ctx.lineTo(rail.maxPt.x, rail.maxPt.y);
                    this.ctx.strokeStyle = railColor;
                    this.ctx.globalAlpha = 1;
                    this.ctx.lineWidth = 1.6 * invScale;
                    this.ctx.stroke();

                    this.ctx.beginPath();
                    for (const ep of [rail.minPt, rail.maxPt]) {
                        this.ctx.moveTo(
                            ep.x - perpX * endHalf,
                            ep.y - perpY * endHalf
                        );
                        this.ctx.lineTo(
                            ep.x + perpX * endHalf,
                            ep.y + perpY * endHalf
                        );
                    }
                    this.ctx.moveTo(
                        rail.defaultPt.x - perpX * tickHalf,
                        rail.defaultPt.y - perpY * tickHalf
                    );
                    this.ctx.lineTo(
                        rail.defaultPt.x + perpX * tickHalf,
                        rail.defaultPt.y + perpY * tickHalf
                    );
                    this.ctx.strokeStyle = tensionColor;
                    this.ctx.globalAlpha = 0.75;
                    this.ctx.lineWidth = 1.2 * invScale;
                    this.ctx.stroke();
                } else {
                    this.ctx.beginPath();
                    this.ctx.moveTo(h.cx, h.cy);
                    this.ctx.lineTo(rail.curPt.x, rail.curPt.y);
                    this.ctx.strokeStyle = tensionColor;
                    this.ctx.globalAlpha = 0.45;
                    this.ctx.lineWidth = 0.95 * invScale;
                    this.ctx.stroke();
                }

                this.ctx.beginPath();
                this.ctx.arc(rail.curPt.x, rail.curPt.y, r, 0, Math.PI * 2);
                this.ctx.globalAlpha = isHot || isSelected ? 1 : 0.7;
                this.ctx.fillStyle = isHot ? tensionColor : diamondFill;
                this.ctx.fill();
                this.ctx.strokeStyle = tensionColor;
                this.ctx.lineWidth = 1.25 * invScale;
                this.ctx.stroke();
            }
        }

        this.ctx.restore();
    }
    private drawPenPathHandles(
        drawingData: {
            shapes?: unknown[];
        },
        isDarkTheme: boolean,
        invScale: number
    ): void {
        const shapes = drawingData?.shapes;
        if (!Array.isArray(shapes) || shapes.length === 0) return;

        const editor = this.glyphCanvas.outlineEditor;
        const accent = this.getActiveThemePalette().kerningAccentFirst;
        const mutedStroke = isDarkTheme
            ? 'rgba(255, 255, 255, 0.5)'
            : 'rgba(0, 0, 0, 0.45)';
        const diamondFill = isDarkTheme ? '#1e1e1e' : '#ffffff';

        const hovered = editor.hoveredPenTarget;
        const dragging = editor.activePenDrag;

        for (let ci = 0; ci < shapes.length; ci++) {
            const shape = shapes[ci];
            if (!shape || typeof shape !== 'object') continue;
            if ('reference' in shape || 'Component' in shape) continue;
            const nodes = getNodesFromOutlineShape(shape);
            if (!nodes || nodes.length < 2) continue;
            const closed = getClosedFromOutlineShape(shape);
            const fs = getOutlineShapeFormatSpecific(shape);
            const penData = readPathPenData(fs);
            if (!penData) continue;

            const activePoints = resolveEffectivePenPoints(
                nodes as any,
                closed,
                penData
            );
            const evalRes = evaluatePenPath(
                nodes as any,
                closed,
                activePoints,
                penData.defaultWidth
            );
            this.drawPenDevCurvatureCombs(
                nodes as any,
                closed,
                evalRes.contours,
                isDarkTheme,
                invScale
            );
            this.drawPenExpandedOutlineHandles(
                evalRes.contours,
                isDarkTheme,
                invScale
            );
            const segCount = extractSkeletonSegments(
                nodes as any,
                closed
            ).length;
            const penModifierHeld =
                editor.shiftKeyPressed && editor.cmdKeyPressed;
            for (const h of evalRes.handles) {
                const key = `${ci}:${h.id}`;
                const isSelected = editor.selectedPenPointIds.has(key);
                let hotPart:
                    | 'center'
                    | 'left'
                    | 'right'
                    | 'tensionIn'
                    | 'tensionOut'
                    | null = null;
                if (
                    dragging &&
                    dragging.contourIndex === ci &&
                    dragging.pointId === h.id
                ) {
                    hotPart = dragging.part;
                } else if (
                    hovered &&
                    hovered.contourIndex === ci &&
                    hovered.pointId === h.id
                ) {
                    hotPart = hovered.part;
                }
                const activeFence =
                    editor.activePenFenceState &&
                    editor.activePenFenceState.contourIndex === ci &&
                    editor.activePenFenceState.pointId === h.id
                        ? editor.activePenFenceState
                        : null;
                this.drawPenTripletChrome(h, {
                    accent,
                    mutedStroke,
                    diamondFill,
                    invScale,
                    isSelected,
                    hotPart,
                    closed,
                    segmentCount: segCount,
                    isDarkTheme,
                    showTensionKnobs: penModifierHeld,
                    fenceState: activeFence
                });
            }
        }

        // Live Shift+Cmd hover preview for adding a new pen point
        if (editor.hoveredPenAddPreview) {
            this.drawPenTripletChrome(editor.hoveredPenAddPreview.preview, {
                accent,
                mutedStroke,
                diamondFill,
                invScale,
                isSelected: false,
                hotPart: null,
                isPreview: true
            });
        }
    }
    private drawPenDevCurvatureCombs(
        skeletonNodes: Array<{
            x: number;
            y: number;
            nodetype: string;
            smooth?: boolean;
        }>,
        skeletonClosed: boolean,
        contours: Array<{
            nodes: Array<{
                x: number;
                y: number;
                nodetype: string;
                smooth?: boolean;
            }>;
            closed: boolean;
        }>,
        isDarkTheme: boolean,
        invScale: number
    ): void {
        const ctx = this.glyphCanvas.ctx;
        if (!ctx) return;

        type Pt = { x: number; y: number };
        type Cubic = { p0: Pt; p1: Pt; p2: Pt; p3: Pt };

        const extractCubics = (
            pts: Array<{ x: number; y: number; nodetype: string }>,
            closed: boolean
        ): Array<Cubic | null> => {
            const n = pts.length;
            if (n < 2) return [];
            const onIndices: number[] = [];
            for (let i = 0; i < n; i++) {
                if (pts[i].nodetype !== 'OffCurve') onIndices.push(i);
            }
            if (onIndices.length < 2) return [];
            const segCount = closed ? onIndices.length : onIndices.length - 1;
            const out: Array<Cubic | null> = [];
            for (let s = 0; s < segCount; s++) {
                const startIdx = onIndices[s];
                const endIdx = onIndices[(s + 1) % onIndices.length];
                const off: Pt[] = [];
                let cur = (startIdx + 1) % n;
                while (cur !== endIdx) {
                    if (pts[cur].nodetype === 'OffCurve') {
                        off.push({ x: pts[cur].x, y: pts[cur].y });
                    }
                    cur = (cur + 1) % n;
                }
                const p0 = { x: pts[startIdx].x, y: pts[startIdx].y };
                const p3 = { x: pts[endIdx].x, y: pts[endIdx].y };
                if (off.length === 2) {
                    out.push({ p0, p1: off[0], p2: off[1], p3 });
                } else if (off.length === 1) {
                    const q = off[0];
                    out.push({
                        p0,
                        p1: {
                            x: p0.x + (2 / 3) * (q.x - p0.x),
                            y: p0.y + (2 / 3) * (q.y - p0.y)
                        },
                        p2: {
                            x: p3.x + (2 / 3) * (q.x - p3.x),
                            y: p3.y + (2 / 3) * (q.y - p3.y)
                        },
                        p3
                    });
                } else {
                    out.push(null); // Straight line segment
                }
            }
            return out;
        };

        const drawComb = (
            cubics: Cubic[],
            kScale: number,
            maxLen: number,
            signDir: number,
            toothColor: string,
            spineColor: string
        ) => {
            if (cubics.length === 0) return;
            const STEPS = 20;
            ctx.strokeStyle = toothColor;
            ctx.lineWidth = 0.6 * invScale;
            ctx.beginPath();
            const spines: Pt[][] = [];

            for (const c of cubics) {
                const tips: Pt[] = [];
                for (let i = 0; i <= STEPS; i++) {
                    const t = i / STEPS;
                    const mt = 1 - t;
                    const b0 = mt * mt * mt;
                    const b1 = 3 * mt * mt * t;
                    const b2 = 3 * mt * t * t;
                    const b3 = t * t * t;
                    const px =
                        b0 * c.p0.x + b1 * c.p1.x + b2 * c.p2.x + b3 * c.p3.x;
                    const py =
                        b0 * c.p0.y + b1 * c.p1.y + b2 * c.p2.y + b3 * c.p3.y;

                    const d0x = c.p1.x - c.p0.x;
                    const d0y = c.p1.y - c.p0.y;
                    const d1x = c.p2.x - c.p1.x;
                    const d1y = c.p2.y - c.p1.y;
                    const d2x = c.p3.x - c.p2.x;
                    const d2y = c.p3.y - c.p2.y;
                    const vx =
                        3 * (mt * mt * d0x + 2 * mt * t * d1x + t * t * d2x);
                    const vy =
                        3 * (mt * mt * d0y + 2 * mt * t * d1y + t * t * d2y);
                    const ax = 6 * (mt * (d1x - d0x) + t * (d2x - d1x));
                    const ay = 6 * (mt * (d1y - d0y) + t * (d2y - d1y));

                    const sp = Math.hypot(vx, vy);
                    let tx = px;
                    let ty = py;
                    if (sp > 1e-5) {
                        const nx = -vy / sp;
                        const ny = vx / sp;
                        const k = (vx * ay - vy * ax) / (sp * sp * sp);
                        const len = Math.max(
                            -maxLen,
                            Math.min(maxLen, k * kScale * signDir)
                        );
                        tx = px + nx * len;
                        ty = py + ny * len;
                    }
                    tips.push({ x: tx, y: ty });
                    if (i % 2 === 0) {
                        ctx.moveTo(px, py);
                        ctx.lineTo(tx, ty);
                    }
                }
                spines.push(tips);
            }
            ctx.stroke();

            ctx.strokeStyle = spineColor;
            ctx.lineWidth = 1.0 * invScale;
            ctx.beginPath();
            for (const tips of spines) {
                for (let i = 0; i < tips.length; i++) {
                    if (i === 0) ctx.moveTo(tips[i].x, tips[i].y);
                    else ctx.lineTo(tips[i].x, tips[i].y);
                }
            }
            ctx.stroke();
        };

        const blueTooth = isDarkTheme
            ? 'rgba(96, 165, 250, 0.35)'
            : 'rgba(37, 99, 235, 0.35)';
        const blueSpine = isDarkTheme
            ? 'rgba(96, 165, 250, 0.8)'
            : 'rgba(37, 99, 235, 0.75)';
        const roseTooth = isDarkTheme
            ? 'rgba(251, 113, 133, 0.35)'
            : 'rgba(225, 29, 72, 0.35)';
        const roseSpine = isDarkTheme
            ? 'rgba(251, 113, 133, 0.8)'
            : 'rgba(225, 29, 72, 0.75)';
        const skelTooth = isDarkTheme
            ? 'rgba(45, 212, 191, 0.35)'
            : 'rgba(13, 148, 136, 0.32)';
        const skelSpine = isDarkTheme
            ? 'rgba(45, 212, 191, 0.75)'
            : 'rgba(13, 148, 136, 0.7)';

        ctx.save();

        // 1. Skeleton path curvature comb (small, convex/outer side)
        const skelCubics = extractCubics(skeletonNodes, skeletonClosed).filter(
            (c): c is Cubic => c !== null
        );
        drawComb(skelCubics, 1200, 30, -1, skelTooth, skelSpine);

        // 2. Expanded pen outline curvature combs
        if (contours.length === 2) {
            // Closed pen path: contours[0] = outer (blue), contours[1] = inner (rose)
            const outerC = extractCubics(
                contours[0].nodes,
                contours[0].closed
            ).filter((c): c is Cubic => c !== null);
            const innerC = extractCubics(
                contours[1].nodes,
                contours[1].closed
            ).filter((c): c is Cubic => c !== null);
            drawComb(outerC, 1500, 36, -1, blueTooth, blueSpine);
            drawComb(innerC, 1200, 36, -1, roseTooth, roseSpine);
        } else if (contours.length === 1) {
            // Open pen path: right side (rose) -> end cap (Line) -> left side (blue) -> start cap (Line)
            const allSegs = extractCubics(
                contours[0].nodes,
                contours[0].closed
            );
            const rightCubics: Cubic[] = [];
            const leftCubics: Cubic[] = [];
            // Split around the two cap Lines (in closed Babelfont ordering, start cap is last
            // and end cap separates right_segs from reversed left_segs).
            const lineIndices: number[] = [];
            allSegs.forEach((s, idx) => {
                if (s === null) lineIndices.push(idx);
            });
            if (lineIndices.length >= 2) {
                // Segments between the last cap and first cap (wrapping) vs between first and second cap
                const capA = lineIndices[0];
                const capB = lineIndices[lineIndices.length - 1];
                for (let i = 0; i < allSegs.length; i++) {
                    const seg = allSegs[i];
                    if (!seg) continue;
                    if (i > capA && i < capB) leftCubics.push(seg);
                    else rightCubics.push(seg);
                }
                drawComb(leftCubics, 1500, 36, -1, blueTooth, blueSpine);
                drawComb(rightCubics, 1200, 36, -1, roseTooth, roseSpine);
            } else {
                const valid = allSegs.filter((c): c is Cubic => c !== null);
                drawComb(valid, 1400, 36, -1, blueTooth, blueSpine);
            }
        }

        ctx.restore();
    }
    private drawPenExpandedOutlineHandles(
        contours: Array<{
            nodes: Array<{
                x: number;
                y: number;
                nodetype: string;
                smooth?: boolean;
            }>;
            closed: boolean;
        }>,
        isDarkTheme: boolean,
        invScale: number
    ): void {
        const ctx = this.glyphCanvas.ctx;
        if (!ctx || !contours || contours.length === 0) return;

        const lineColor = isDarkTheme
            ? 'rgba(251, 146, 60, 0.5)'
            : 'rgba(234, 88, 12, 0.45)';
        const dotColor = isDarkTheme
            ? 'rgba(251, 146, 60, 0.85)'
            : 'rgba(234, 88, 12, 0.8)';

        const offR = 1.5 * invScale;
        const onR = 1.8 * invScale;

        ctx.save();
        ctx.lineWidth = 0.65 * invScale;

        for (const contour of contours) {
            const pts = contour.nodes;
            const n = pts.length;
            if (n < 2) continue;

            ctx.strokeStyle = lineColor;
            ctx.beginPath();
            for (let i = 0; i < n; i++) {
                const nd = pts[i];
                if (nd.nodetype !== 'OffCurve') continue;
                const prev = pts[(i - 1 + n) % n];
                const next = pts[(i + 1) % n];
                if (prev && prev.nodetype !== 'OffCurve') {
                    ctx.moveTo(prev.x, prev.y);
                    ctx.lineTo(nd.x, nd.y);
                }
                if (next && next.nodetype !== 'OffCurve') {
                    ctx.moveTo(next.x, next.y);
                    ctx.lineTo(nd.x, nd.y);
                }
            }
            ctx.stroke();

            ctx.fillStyle = dotColor;
            for (let i = 0; i < n; i++) {
                const nd = pts[i];
                const r = nd.nodetype === 'OffCurve' ? offR : onR;
                ctx.beginPath();
                ctx.arc(nd.x, nd.y, r, 0, Math.PI * 2);
                ctx.fill();
            }
        }

        ctx.restore();
    }
    private drawStrokedPathPenPointHandles(
        drawingData: { shapes?: unknown[] },
        isDarkTheme: boolean,
        invScale: number
    ): void {
        const shapes = drawingData?.shapes;
        if (!Array.isArray(shapes) || shapes.length === 0) return;
        const editor = this.glyphCanvas.outlineEditor;
        const hovered = editor.hoveredPenPointHandle;
        const dragging = editor.draggingPenPoint;
        const accent = this.getActiveThemePalette().kerningAccentFirst;
        const mutedStroke = isDarkTheme
            ? 'rgba(255, 255, 255, 0.45)'
            : 'rgba(0, 0, 0, 0.45)';
        const diamondFill = isDarkTheme ? '#1e1e1e' : '#ffffff';
        const diamondRadius = 4 * invScale;
        const ringRadius = 5 * invScale;

        this.ctx.save();
        for (let ci = 0; ci < shapes.length; ci++) {
            const shape = shapes[ci];
            if (!shape || typeof shape !== 'object') continue;
            if ('reference' in shape || 'Component' in shape) continue;
            const nodes = getNodesFromOutlineShape(shape);
            if (!nodes || nodes.length === 0) continue;
            const closed = getClosedFromOutlineShape(shape);
            const fs = getOutlineShapeFormatSpecific(shape);
            const selectedNodes = new Set<number>();
            for (const sp of editor.selectedPoints) {
                if (sp.contourIndex === ci) selectedNodes.add(sp.nodeIndex);
            }
            const handles = evaluatePathPenPointHandles(
                nodes as any,
                closed,
                fs
            );
            const selectedPp = editor.selectedPenPoint;
            for (const h of handles) {
                const isSelectedPp = Boolean(
                    selectedPp &&
                    selectedPp.contourIndex === ci &&
                    selectedPp.nodeIndex === h.nodeIndex &&
                    Math.abs(selectedPp.t - h.t) < 1e-4
                );
                const isActive =
                    isSelectedPp ||
                    (dragging &&
                        dragging.contourIndex === ci &&
                        dragging.nodeIndex === h.nodeIndex &&
                        Math.abs(dragging.t - h.t) < 1e-4) ||
                    (hovered &&
                        hovered.contourIndex === ci &&
                        hovered.nodeIndex === h.nodeIndex &&
                        Math.abs(hovered.t - h.t) < 1e-4) ||
                    selectedNodes.has(h.nodeIndex);

                // Center ring on pen points (draggable along the segment to slide `t`)
                const centerHot =
                    (dragging &&
                        dragging.contourIndex === ci &&
                        dragging.nodeIndex === h.nodeIndex &&
                        Math.abs(dragging.t - h.t) < 1e-4 &&
                        dragging.side === 'center') ||
                    (hovered &&
                        hovered.contourIndex === ci &&
                        hovered.nodeIndex === h.nodeIndex &&
                        Math.abs(hovered.t - h.t) < 1e-4 &&
                        hovered.side === 'center');
                this.ctx.beginPath();
                this.ctx.arc(
                    h.center.x,
                    h.center.y,
                    centerHot ? ringRadius * 1.25 : ringRadius,
                    0,
                    Math.PI * 2
                );
                if (centerHot || isSelectedPp) {
                    this.ctx.fillStyle = accent;
                    this.ctx.fill();
                }
                this.ctx.strokeStyle = isActive ? accent : mutedStroke;
                this.ctx.lineWidth = 1.25 * invScale;
                this.ctx.stroke();

                // Width bar spanning left <-> right
                this.ctx.save();
                this.ctx.beginPath();
                this.ctx.moveTo(h.left.x, h.left.y);
                this.ctx.lineTo(h.right.x, h.right.y);
                this.ctx.strokeStyle = isActive ? accent : mutedStroke;
                this.ctx.lineWidth = 1 * invScale;
                this.ctx.setLineDash([3 * invScale, 2 * invScale]);
                this.ctx.stroke();
                this.ctx.restore();

                // Edge diamond handles at left & right stroke boundaries
                for (const side of ['left', 'right'] as const) {
                    const pt = side === 'left' ? h.left : h.right;
                    const sideHot =
                        (dragging &&
                            dragging.contourIndex === ci &&
                            dragging.nodeIndex === h.nodeIndex &&
                            Math.abs(dragging.t - h.t) < 1e-4 &&
                            dragging.side === side) ||
                        (hovered &&
                            hovered.contourIndex === ci &&
                            hovered.nodeIndex === h.nodeIndex &&
                            Math.abs(hovered.t - h.t) < 1e-4 &&
                            hovered.side === side);
                    const r = sideHot ? diamondRadius * 1.25 : diamondRadius;
                    this.ctx.beginPath();
                    this.ctx.moveTo(pt.x, pt.y - r);
                    this.ctx.lineTo(pt.x + r, pt.y);
                    this.ctx.lineTo(pt.x, pt.y + r);
                    this.ctx.lineTo(pt.x - r, pt.y);
                    this.ctx.closePath();
                    this.ctx.fillStyle = sideHot ? accent : diamondFill;
                    this.ctx.fill();
                    this.ctx.strokeStyle = isActive ? accent : mutedStroke;
                    this.ctx.lineWidth = 1.25 * invScale;
                    this.ctx.stroke();
                }
            }
        }
        this.ctx.restore();
    }
    private placeholderGlyphName(): string {
        const stack = this.glyphCanvas.outlineEditor.parseGlyphStack();
        if (stack.length) return stack[stack.length - 1].glyphName || '';
        const index = this.textRunEditor.selectedGlyphIndex;
        return (
            this.textRunEditor.shapedGlyphs[index]?.explicitGlyphName ||
            this.textRunEditor.glyphNameBuffer[index] ||
            this.glyphCanvas.outlineEditor.currentGlyphName ||
            ''
        );
    }
    private drawingHasPathInk(
        drawingData: Babelfont.Layer | null | undefined
    ): boolean {
        return (drawingData?.shapes || []).some(
            (shape) =>
                'nodes' in shape &&
                Array.isArray(shape.nodes) &&
                shape.nodes.length > 0
        );
    }
    private drawPlaceholderOverlay(
        name: string,
        emphasis: PlaceholderEmphasis = 'rest',
        appearance: 'edit' | 'text' = 'edit',
        token = false,
        muted = false
    ): void {
        paintPlaceholderGlyph(this.ctx, name, {
            emphasis,
            appearance,
            token,
            muted,
            paintDecomposed: (parts) =>
                this.paintDecomposedPlaceholders(
                    name,
                    parts,
                    emphasis,
                    appearance,
                    token,
                    muted
                )
        });
    }
    private standInOutlineShapes(contours: PlaceholderContour[]): Array<{
        nodes: Babelfont.Node[];
        closed: boolean;
    }> {
        return contours
            .filter((contour) => contour.nodes.length > 0)
            .map((contour) => ({
                nodes: contour.nodes,
                closed: contour.closed
            }));
    }
    private shapesForComponentDraw(shape: {
        reference?: string;
        layerData?: { shapes?: Babelfont.Shape[] };
    }): Array<{
        nodes?: Babelfont.Node[];
        closed?: boolean;
        reference?: string;
        placeholder?: boolean;
    }> {
        const shapes = shape.layerData?.shapes;
        if (Array.isArray(shapes) && this.componentShapesCarryOutlines(shapes))
            return shapes;
        return this.standInOutlineShapes(
            placeholderContoursForReference(shape.reference || '')
        ).map((contour) => ({
            ...contour,
            placeholder: true
        }));
    }
    private componentShapesCarryOutlines(shapes: Babelfont.Shape[]): boolean {
        return shapes.some((shape) => {
            if (!shape || typeof shape !== 'object') return false;
            if ('reference' in shape && typeof shape.reference === 'string')
                return true;
            if ('Component' in shape) return true;
            return (
                'nodes' in shape &&
                Array.isArray(shape.nodes) &&
                shape.nodes.length > 0
            );
        });
    }
    /**
     * Hit-test a sample outline the same way as compiled ink: nonzero fill
     * plus a screen-pixel stroke tolerance. ccmp pieces use HarfBuzz positions.
     */
    hitTestPlaceholderOutline(
        name: string,
        originX: number,
        originY: number,
        mouseX: number,
        mouseY: number
    ): boolean {
        if (!name || !this.ctx || !this.viewportManager) return false;
        const transform = this.viewportManager.getTransformMatrix();
        this.ctx.save();
        this.applyMatrixTransform(transform, 'set');
        this.ctx.translate(originX, originY);
        const hit = this.hitTestPlaceholderAtTransform(name, mouseX, mouseY, 0);
        this.ctx.restore();
        return hit;
    }
    hasPlaceholderOutline(name: string): boolean {
        return placeholderHasVectorOutline(name);
    }
    private hitTestPlaceholderAtTransform(
        name: string,
        mouseX: number,
        mouseY: number,
        depth: number
    ): boolean {
        if (!name || name === '.notdef' || depth > 5) return false;
        const parts = placeholderCcmpParts(name);
        if (parts.length > 1) {
            const positioned = this.positionDecomposedPlaceholders(name, parts);
            if (
                positioned &&
                positioned.length > 1 &&
                positioned.some((item) => item.name && item.name !== name)
            ) {
                for (const item of positioned) {
                    if (
                        !item.name ||
                        item.name === '.notdef' ||
                        item.name === name
                    )
                        continue;
                    this.ctx.save();
                    this.ctx.translate(item.x, item.y);
                    const hit =
                        this.pointInPlaceholderPath(
                            item.name,
                            mouseX,
                            mouseY
                        ) ||
                        this.hitTestPlaceholderAtTransform(
                            item.name,
                            mouseX,
                            mouseY,
                            depth + 1
                        );
                    this.ctx.restore();
                    if (hit) return true;
                }
                return false;
            }
        }
        return this.pointInPlaceholderPath(name, mouseX, mouseY);
    }
    private pointInPlaceholderPath(
        name: string,
        mouseX: number,
        mouseY: number
    ): boolean {
        const path = buildPlaceholderPath(name);
        if (!path || !this.ctx || !this.viewportManager) return false;
        this.ctx.save();
        this.ctx.setLineDash([]);
        this.ctx.lineWidth =
            APP_SETTINGS.OUTLINE_EDITOR.HIT_TOLERANCE /
            this.viewportManager.scale;
        const hit =
            this.ctx.isPointInPath(path, mouseX, mouseY) ||
            this.ctx.isPointInStroke(path, mouseX, mouseY);
        this.ctx.restore();
        return hit;
    }
    private paintDecomposedPlaceholders(
        shellName: string,
        parts: string[],
        emphasis: PlaceholderEmphasis = 'rest',
        appearance: 'edit' | 'text' = 'edit',
        token = false,
        muted = false
    ): boolean {
        const positioned = this.positionDecomposedPlaceholders(
            shellName,
            parts
        );
        if (
            !positioned ||
            positioned.length < 2 ||
            positioned.every((item) => item.name === shellName)
        )
            return false;
        for (const item of positioned) {
            if (
                !item.name ||
                item.name === '.notdef' ||
                item.name === shellName
            )
                continue;
            this.ctx.save();
            this.ctx.translate(item.x, item.y);
            paintPlaceholderGlyph(this.ctx, item.name, {
                depth: 1,
                emphasis,
                appearance,
                token,
                muted
            });
            this.ctx.restore();
        }
        return true;
    }
    private positionDecomposedPlaceholders(
        shellName: string,
        parts: string[]
    ): Array<{ name: string; x: number; y: number }> | null {
        const textRun = this.textRunEditor;
        const hb = textRun.hb;
        const hbFont = textRun.hbFont;
        if (!hb || !hbFont || parts.length < 2) return null;
        const blob = textRun.shapingFontBlob || textRun.fontBlob;
        if (blob !== this.decomposedPlaceholderBlob) {
            this.decomposedPlaceholderBlob = blob;
            this.decomposedPlaceholderCache.clear();
        }
        const font = (
            window as Window & {
                currentFontModel?: {
                    findGlyph?: (
                        name: string
                    ) => { codepoints?: number[] } | null | undefined;
                };
            }
        ).currentFontModel;
        const shellCodepoint = font?.findGlyph?.(shellName)?.codepoints?.[0];
        let text = '';
        if (typeof shellCodepoint === 'number' && shellCodepoint > 0)
            text = String.fromCodePoint(shellCodepoint);
        else {
            const codepoints: number[] = [];
            for (const part of parts) {
                const codepoint = font?.findGlyph?.(part)?.codepoints?.[0];
                if (typeof codepoint !== 'number') return null;
                codepoints.push(codepoint);
            }
            text = String.fromCodePoint(...codepoints);
        }
        const shapingOptions =
            textRun.featuresManager?.getHarfBuzzShapingOptions?.();
        const features = textRun.featuresManager?.getHarfBuzzFeatures?.();
        const cacheKey = `${text}:${blob?.byteLength || 0}:${shapingOptions?.script || ''}:${shapingOptions?.language || ''}:${features || ''}`;
        let positioned = this.decomposedPlaceholderCache.get(cacheKey);
        if (!positioned) {
            const buffer = hb.createBuffer();
            let glyphs: Array<{
                g: number;
                ax: number;
                dx: number;
                dy: number;
                cl: number;
            }> = [];
            try {
                buffer.addText(text);
                if (
                    shapingOptions?.script &&
                    typeof buffer.setScript === 'function'
                ) {
                    buffer.setScript(shapingOptions.script);
                }
                if (
                    shapingOptions?.language &&
                    typeof buffer.setLanguage === 'function'
                ) {
                    buffer.setLanguage(shapingOptions.language);
                }
                buffer.guessSegmentProperties();
                if (features) hb.shape(hbFont, buffer, features);
                else hb.shape(hbFont, buffer);
                glyphs = buffer.json();
            } catch {
                buffer.destroy();
                return null;
            }
            buffer.destroy();
            let pen = 0;
            positioned = glyphs.map((glyph) => {
                let resolved = '';
                if (blob) {
                    try {
                        resolved = get_glyph_name(blob, glyph.g) || '';
                    } catch {
                        resolved = '';
                    }
                }
                const item = {
                    name: resolved || parts[glyph.cl] || '',
                    x: pen + (glyph.dx || 0),
                    y: glyph.dy || 0
                };
                pen += glyph.ax || 0;
                return item;
            });
            this.decomposedPlaceholderCache.set(cacheKey, positioned);
            while (this.decomposedPlaceholderCache.size > 256) {
                const oldestKey = this.decomposedPlaceholderCache
                    .keys()
                    .next().value;
                if (oldestKey === undefined) break;
                this.decomposedPlaceholderCache.delete(oldestKey);
            }
        }
        return positioned;
    }
    private drawPlaceholderDrawing(
        drawingData: Babelfont.Layer | null | undefined,
        name: string,
        emphasis: PlaceholderEmphasis = 'rest'
    ): void {
        const components = (drawingData?.shapes || []).filter(
            (shape): shape is Babelfont.Component => 'reference' in shape
        );
        if (components.length) return;
        this.drawPlaceholderOverlay(name, emphasis);
    }
    private paintPlaceholderForSelectedGlyph(
        drawingData: Babelfont.Layer | null | undefined
    ): void {
        const origin = this.selectedGlyphOrigin();
        const name = this.placeholderGlyphName();
        if (!origin || !name || this.drawingHasPathInk(drawingData)) return;
        this.ctx.save();
        this.ctx.translate(origin.x, origin.y);
        if (this.glyphCanvas.outlineEditor.isEditingComponent()) {
            this.applyAffineTransform(
                this.glyphCanvas.outlineEditor.getAccumulatedTransform()
            );
        }
        this.drawPlaceholderDrawing(drawingData, name, 'active');
        this.ctx.restore();
    }
    private selectedGlyphOrigin(): { x: number; y: number } | null {
        const pos = this.getSelectedGlyphWorldPosition();
        if (!pos) return null;
        const animatedOriginX =
            this.glyphCanvas.featureChangeAnimator?.getSelectedGlyphOriginX();
        return {
            x:
                animatedOriginX !== null && animatedOriginX !== undefined
                    ? animatedOriginX
                    : pos.x,
            y: pos.y
        };
    }
    drawOutlineEditor() {
        // Validate APP_SETTINGS is available
        if (
            typeof APP_SETTINGS === 'undefined' ||
            !APP_SETTINGS.OUTLINE_EDITOR
        ) {
            console.error(
                '[Renderer]',
                'APP_SETTINGS not available in drawOutlineEditor!'
            );
            return;
        }
        // Draw outline editor when a drawing is selected. Space preview
        // multiplies this pass by previewChromeOpacity in render().
        if (!this.glyphCanvas.outlineEditor.drawingData) return;
        // Get the drawing data at the current position in glyph_stack
        // This will return the root glyph data if not in component editing,
        // or the nested component data if we've entered components
        const currentDrawingData =
            this.glyphCanvas.outlineEditor.getCurrentDrawingDataFromStack();
        const visibleGuides = this.glyphCanvas.outlineEditor.getVisibleGuides();
        const hasPairedGhost =
            this.glyphCanvas.outlineEditor.isPairedDrawingVisible() &&
            this.glyphCanvas.outlineEditor.getPairedDrawingGhostPaths().length >
                0;
        // Skip rendering if there is nothing editable to show.
        if (
            !currentDrawingData ||
            ((!currentDrawingData.shapes ||
                currentDrawingData.shapes.length === 0) &&
                (!currentDrawingData.anchors ||
                    currentDrawingData.anchors.length === 0) &&
                visibleGuides.length === 0 &&
                !hasPairedGhost)
        ) {
            this.paintPlaceholderForSelectedGlyph(currentDrawingData);
            return;
        }
        // Get the position of the selected glyph
        const origin = this.selectedGlyphOrigin();
        if (!origin) return;
        const { x, y } = origin;
        const invScale = this.chromeInvScale();
        const isDarkTheme = this.isDarkTheme();
        this.ctx.save();
        this.ctx.translate(x, y);
        this.drawOutlineGuides(visibleGuides, invScale, isDarkTheme, 'lines');
        // Apply accumulated component transform if editing a component
        // This positions the editor at the component's location in the parent
        // Get the accumulated transform from the current drawing data (which may be interpolated)
        const transform =
            this.glyphCanvas.outlineEditor.getAccumulatedTransform();
        if (this.glyphCanvas.outlineEditor.isEditingComponent()) {
            this.applyAffineTransform(transform);
        }
        if (!this.drawingHasPathInk(currentDrawingData)) {
            this.drawPlaceholderDrawing(
                currentDrawingData,
                this.placeholderGlyphName(),
                'active'
            );
        }
        // Filled glyph background: all additive contours share one nonzero
        // fill so reverse counters punch regardless of path/component order.
        // Subtraction cutters then dest-out in shape order; later additives
        // cover the cutter. Cutter fill stays except where later solids sit.
        this.fillOutlineEditorPunchOut(
            currentDrawingData,
            this.getPathFillColor(isDarkTheme)
        );
        // Draw the real expanded outline contours of stroked paths in the
        // background behind the editable skeleton.
        this.drawStrokedPathBackgroundOutlines(
            currentDrawingData,
            isDarkTheme,
            invScale
        );
        if (!this.glyphCanvas.outlineEditor.isPreviewMode) {
            this.drawStrokedPathPenPointHandles(
                currentDrawingData,
                isDarkTheme,
                invScale
            );
            this.drawPenPathHandles(
                currentDrawingData as any,
                isDarkTheme,
                invScale
            );
        }
        // Draw parent glyph outlines in background if editing a component
        if (this.glyphCanvas.outlineEditor.isEditingComponent()) {
            this.ctx.save();
            const inverse = invertAffine(transform);
            if (inverse) this.applyAffineTransform(inverse);
            // Draw the compiled HarfBuzz outline of the parent glyph
            const glyphIndex = this.textRunEditor.selectedGlyphIndex;
            if (
                glyphIndex >= 0 &&
                glyphIndex < this.textRunEditor.shapedGlyphs.length &&
                this.textRunEditor.hbFont
            ) {
                const shapedGlyph = this.textRunEditor.shapedGlyphs[glyphIndex];
                const glyphId = shapedGlyph.g;
                try {
                    // Get cached glyph outline from HarfBuzz
                    const cached =
                        this.textRunEditor.getCachedHbGlyphOutline(glyphId);
                    const path =
                        cached?.path2D ??
                        (cached?.pathData && typeof Path2D !== 'undefined'
                            ? new Path2D(cached.pathData)
                            : null);
                    if (path) {
                        this.ctx.beginPath();
                        this.ctx.strokeStyle = isDarkTheme
                            ? 'rgba(255, 255, 255, 0.2)'
                            : 'rgba(0, 0, 0, 0.2)';
                        this.ctx.lineWidth = 1 * invScale;
                        this.ctx.stroke(path);
                    }
                } catch (error) {
                    console.error(
                        '[Renderer]',
                        'Failed to draw parent glyph:',
                        error
                    );
                }
            }
            this.ctx.restore(); // Restore to component-transformed state
        }
        // Draw 1-unit grid at high zoom levels with fade-in
        if (
            this.viewportManager.scale >=
            APP_SETTINGS.OUTLINE_EDITOR.MIN_ZOOM_FOR_GRID_FADE_START
        ) {
            // Calculate grid opacity based on zoom level
            let gridOpacity = 1.0;
            const fadeStart =
                APP_SETTINGS.OUTLINE_EDITOR.MIN_ZOOM_FOR_GRID_FADE_START;
            const fadeEnd = APP_SETTINGS.OUTLINE_EDITOR.MIN_ZOOM_FOR_GRID;
            if (this.viewportManager.scale < fadeEnd) {
                // Interpolate opacity between 0 and 1 as zoom goes from fadeStart to fadeEnd
                gridOpacity =
                    (this.viewportManager.scale - fadeStart) /
                    (fadeEnd - fadeStart);
                gridOpacity = Math.max(0, Math.min(1, gridOpacity)); // Clamp to [0, 1]
            }
            // Get glyph bounds from layer data (if available)
            let minX = -100,
                maxX = 700,
                minY = -200,
                maxY = 1000; // Default bounds
            if (currentDrawingData && currentDrawingData.shapes) {
                // Calculate bounds from all contours
                currentDrawingData.shapes.forEach((shape) => {
                    let nodes = getNodesFromShape(shape);
                    if (nodes && nodes.length > 0) {
                        nodes.forEach(({ x, y }: { x: number; y: number }) => {
                            minX = Math.min(minX, x);
                            maxX = Math.max(maxX, x);
                            minY = Math.min(minY, y);
                            maxY = Math.max(maxY, y);
                        });
                    }
                });
                // Add padding
                minX = Math.floor(minX - 50);
                maxX = Math.ceil(maxX + 50);
                minY = Math.floor(minY - 50);
                maxY = Math.ceil(maxY + 50);
            }
            // Draw vertical lines (every 1 unit)
            const colors = this.getOutlineEditorColors(isDarkTheme);
            // Apply opacity to grid color
            const gridColor = colors.GRID;
            const rgbaMatch = gridColor.match(
                /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/
            );
            if (rgbaMatch) {
                const r = rgbaMatch[1];
                const g = rgbaMatch[2];
                const b = rgbaMatch[3];
                const baseAlpha = rgbaMatch[4] ? parseFloat(rgbaMatch[4]) : 1;
                this.ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${baseAlpha * gridOpacity})`;
            } else {
                this.ctx.strokeStyle = gridColor;
                this.ctx.save();
                this.ctx.globalAlpha *= gridOpacity;
            }
            this.ctx.lineWidth = 1 * invScale;
            this.ctx.beginPath();
            for (let x = Math.floor(minX); x <= Math.ceil(maxX); x++) {
                this.ctx.moveTo(x, minY);
                this.ctx.lineTo(x, maxY);
            }
            // Draw horizontal lines (every 1 unit)
            for (let y = Math.floor(minY); y <= Math.ceil(maxY); y++) {
                this.ctx.moveTo(minX, y);
                this.ctx.lineTo(maxX, y);
            }
            this.ctx.stroke();
            if (!rgbaMatch) this.ctx.restore();
        }
        // Collect component labels to draw at the end (on top of everything)
        const componentLabels: Array<{
            componentName: string;
            bounds: ComponentBounds2D;
            transform: number[];
        }> = [];
        // Collect anchor labels to draw last (on top of component labels)
        const anchorLabels: Array<{
            name: string;
            x: number;
            y: number;
            anchorSize: number;
            fontSize: number;
        }> = [];
        const duplicateNodePositionKeys = collectDuplicateNodePositionKeys(
            currentDrawingData?.shapes
        );
        const drawnDuplicateNodeWarningKeys = new Set<string>();
        // Only draw shapes if they exist (empty glyphs like space won't have shapes)
        if (
            currentDrawingData.shapes &&
            Array.isArray(currentDrawingData.shapes)
        ) {
            const isAutomaticComponentDrawing =
                isAutomaticallyAlignedComponentDrawing(currentDrawingData);
            // Apply monochrome for interpolated previews. Exact stored drawings
            // keep object-model color even while a slider drag is still down.
            const isInterpolated =
                this.glyphCanvas.outlineEditor.isPaintingInterpolatedPreview();
            currentDrawingData.shapes.forEach((shape, contourIndex: number) =>
                this.drawShape(
                    shape,
                    contourIndex,
                    !!isInterpolated,
                    duplicateNodePositionKeys,
                    drawnDuplicateNodeWarningKeys
                )
            );
            if (!this.glyphCanvas.outlineEditor.isPreviewMode) {
                const isInterpolated =
                    this.glyphCanvas.outlineEditor.isPaintingInterpolatedPreview();
                const selectedComponentSet = isInterpolated
                    ? null
                    : new Set(
                          this.glyphCanvas.outlineEditor.selectedComponents
                      );
                currentDrawingData.shapes.forEach((shape, index: number) => {
                    if (!('reference' in shape)) {
                        return; // Not a component
                    }
                    // Disable selection/hover highlighting for interpolated data
                    const isHovered =
                        !isInterpolated &&
                        this.glyphCanvas.outlineEditor.hoveredComponentIndex ===
                            index;
                    const isSelected =
                        selectedComponentSet !== null &&
                        selectedComponentSet.has(index);
                    // Get full transform matrix [a, b, c, d, tx, ty]
                    const transformRaw =
                        'reference' in shape && shape.transform
                            ? shape.transform
                            : undefined;
                    const transform = normalizeAffineTransform(transformRaw);
                    const [a, b, c, d, tx, ty] = transform;
                    this.ctx.save();
                    // Apply component transform
                    this.ctx.transform(a, b, c, d, tx, ty);
                    const componentShapes = this.shapesForComponentDraw(shape);
                    if (componentShapes.length) {
                        this.drawComponentWithOutlines(
                            componentShapes,
                            isSelected,
                            isHovered,
                            isAutomaticComponentDrawing,
                            !!isInterpolated,
                            invScale,
                            isDarkTheme,
                            true
                        );
                        // Collect component label data for later drawing (on top of everything)
                        // Only show on hover
                        if (isHovered) {
                            const componentName =
                                shape.reference || 'component';
                            const bounds =
                                this.getComponentBounds(componentShapes);
                            if (bounds.hasPoints) {
                                componentLabels.push({
                                    componentName,
                                    bounds,
                                    transform: [a, b, c, d, tx, ty]
                                });
                            }
                        }
                    }
                    this.ctx.restore();
                });
            }
        }
        this.drawInterpolationDeltas(currentDrawingData, invScale, isDarkTheme);
        // Draw anchors
        // Skip drawing anchors if zoom is under minimum threshold
        // or if showing interpolated data (non-editable)
        const minZoomForHandles =
            APP_SETTINGS.OUTLINE_EDITOR.MIN_ZOOM_FOR_HANDLES;
        if (
            this.viewportManager.scale >= minZoomForHandles &&
            currentDrawingData.anchors &&
            currentDrawingData.anchors.length > 0
        ) {
            const fontSize = 12 * invScale;
            const isInterpolated =
                this.glyphCanvas.outlineEditor.isPaintingInterpolatedPreview();
            const selectedAnchorSet = isInterpolated
                ? null
                : new Set(this.glyphCanvas.outlineEditor.selectedAnchors);
            currentDrawingData.anchors.forEach((anchor: any, index: number) => {
                const { x, y, name } = anchor;
                const isHovered =
                    !isInterpolated &&
                    this.glyphCanvas.outlineEditor.hoveredAnchorIndex === index;
                const isSelected =
                    selectedAnchorSet !== null && selectedAnchorSet.has(index);
                const coincidentWithNode =
                    this.glyphCanvas.outlineEditor.anchorSharesLocationWithNode(
                        x,
                        y
                    );
                const isDiamond = this.isOnVerticalMetricLine(x, y);
                const anchorSize = this.getAnchorChromeFontRadius(
                    invScale,
                    coincidentWithNode,
                    isDiamond
                );
                // Inverse transform keeps anchors square in screen space.
                this.ctx.save();
                this.ctx.translate(x, y);
                this.applyInverseComponentTransform(); // Cancel out component transform
                const colors = this.getOutlineEditorColors(isDarkTheme);
                const strokeColor = colors.ANCHOR_STROKE;
                let fillColor = isSelected
                    ? colors.ANCHOR_SELECTED
                    : colors.ANCHOR_NORMAL;
                if (isInterpolated) fillColor = desaturateColor(fillColor);
                const shapeKind: 'square' | 'diamond' = isDiamond
                    ? 'diamond'
                    : 'square';
                const scaledAnchorSize =
                    anchorSize *
                    outlineChromeStateScale(isSelected, isHovered) *
                    (isDiamond && coincidentWithNode
                        ? APP_SETTINGS.OUTLINE_EDITOR.NODE_DIAMOND_SIZE_RATIO
                        : 1);
                const strokeWidth =
                    APP_SETTINGS.OUTLINE_EDITOR.NODE_CHROME_STROKE_WIDTH *
                    invScale;
                if (this.shouldPaintZoneHalo(x, y)) {
                    this.paintZoneHalo(
                        shapeKind,
                        scaledAnchorSize,
                        strokeWidth,
                        isInterpolated
                            ? desaturateColor(colors.NODE_ZONE_HALO_STROKE)
                            : colors.NODE_ZONE_HALO_STROKE,
                        colors.NODE_ZONE_HALO_OPACITY,
                        this.getZoneHaloWidth(
                            this.getNodeChromeFontRadius(invScale) *
                                (coincidentWithNode
                                    ? APP_SETTINGS.OUTLINE_EDITOR
                                          .ANCHOR_SIZE_RATIO
                                    : 1) *
                                outlineChromeStateScale(isSelected, isHovered),
                            shapeKind
                        )
                    );
                }
                this.paintOutlineChrome(
                    shapeKind,
                    scaledAnchorSize,
                    isInterpolated ? desaturateColor(strokeColor) : strokeColor,
                    fillColor,
                    strokeWidth
                );
                this.ctx.restore();
                // Collect anchor label for drawing later (on top of everything)
                if (name && (isSelected || isHovered)) {
                    anchorLabels.push({
                        name,
                        x,
                        y,
                        anchorSize: scaledAnchorSize,
                        fontSize
                    });
                }
            });
        }
        this.paintTransientAnchors(invScale, isDarkTheme, anchorLabels);
        const sidebearingHandles =
            this.glyphCanvas.outlineEditor.getVisibleSidebearingHandles();
        if (sidebearingHandles.length > 0) {
            const baseHandleRadius = this.getNodeChromeFontRadius(invScale);
            const strokeWidth =
                APP_SETTINGS.OUTLINE_EDITOR.NODE_CHROME_STROKE_WIDTH * invScale;
            const colors = this.getOutlineEditorColors(isDarkTheme);
            const sideAccents = this.getSidebearingAccentColors();
            sidebearingHandles.forEach((handle) => {
                const isHovered =
                    this.glyphCanvas.outlineEditor.hoveredSidebearingHandle
                        ?.side === handle.side;
                const isSelected =
                    this.glyphCanvas.outlineEditor.selectedSidebearingHandle
                        ?.side === handle.side;
                const sideColor =
                    handle.side === 'left'
                        ? sideAccents.left
                        : sideAccents.right;
                const strokeColor = handle.editable
                    ? sideColor
                    : colors.SIDEBEARING_DISABLED;
                const fillAlpha =
                    APP_SETTINGS.OUTLINE_EDITOR.SIDEBEARING_HANDLE_FILL_ALPHA;
                const fillColor = isSelected
                    ? strokeColor
                    : isHovered
                      ? withColorAlpha(strokeColor, fillAlpha)
                      : `rgba(255, 255, 255, ${fillAlpha})`;
                const handleRadius =
                    baseHandleRadius *
                    outlineChromeStateScale(isSelected, isHovered);
                this.ctx.save();
                this.ctx.translate(handle.x, handle.y);
                this.applyInverseComponentTransform();
                this.paintOutlineChrome(
                    'circle',
                    handleRadius,
                    strokeColor,
                    fillColor,
                    strokeWidth
                );
                this.ctx.restore();
            });
        }
        this.drawSelectionResizeBox(invScale, isDarkTheme);
        if (APP_SETTINGS.OUTLINE_EDITOR.SHOW_BBOX_CENTER_CROSSHAIR) {
            const bounds = Drawing.calculateBoundingBox(
                currentDrawingData,
                true,
                undefined,
                undefined,
                undefined,
                { coordinatesInRealSpace: true }
            );
            if (bounds) {
                const centerX = bounds.minX + bounds.width / 2;
                const centerY = bounds.minY + bounds.height / 2;
                const markerRadius = 10 * invScale;
                const colors = this.getOutlineEditorColors(isDarkTheme);
                this.ctx.save();
                this.ctx.translate(centerX, centerY);
                this.applyInverseComponentTransform();
                this.ctx.strokeStyle = colors.MEASUREMENT_TOOL_CROSSHAIR;
                this.ctx.lineWidth = 1.5 * invScale;
                this.ctx.beginPath();
                this.ctx.moveTo(-markerRadius, 0);
                this.ctx.lineTo(markerRadius, 0);
                this.ctx.moveTo(0, -markerRadius);
                this.ctx.lineTo(0, markerRadius);
                this.ctx.stroke();
                this.ctx.restore();
            }
        }
        // Draw component labels on top of everything
        componentLabels.forEach(({ componentName, bounds, transform }) => {
            const [a, b, c, d, tx, ty] = transform;
            const centerX = (bounds.minX + bounds.maxX) / 2;
            const labelY = bounds.minY - 100; // 100 units below bottom in local space
            // Apply component transform to get world coordinates
            // Transform matrix: [a, b, c, d, tx, ty] represents:
            // x' = a*x + c*y + tx
            // y' = b*x + d*y + ty
            const worldX = a * centerX + c * labelY + tx;
            const worldY = b * centerX + d * labelY + ty;
            // Pass glyph offset since we're inside ctx.translate(x, y) context
            this.drawHoverLabel(componentName, worldX, worldY, invScale, x, y);
        });
        // Draw anchor labels on top of component labels
        anchorLabels.forEach(({ name, x, y, anchorSize, fontSize }) => {
            this.ctx.save();
            this.ctx.translate(x, y);
            this.applyInverseComponentTransform(); // Cancel out component transform
            this.ctx.scale(1, -1); // Flip Y axis to fix upside-down text
            const padding = 2 * invScale;
            const textX = anchorSize + 4.5 * invScale;
            const textY = anchorSize;
            this.drawLabelBadge(
                name,
                `${fontSize}px Inter, -apple-system, system-ui, sans-serif`,
                textX,
                textY,
                textY - fontSize * 0.75 - padding,
                fontSize,
                padding,
                isDarkTheme,
                0.75
            );
            this.ctx.restore();
        });
        this.drawPairedDrawingGhost(invScale);
        this.drawMarqueeSelectionRect();
        this.ctx.restore();
        this.ctx.save();
        this.ctx.translate(x, y);
        this.drawOutlineGuides(visibleGuides, invScale, isDarkTheme, 'handles');
        this.ctx.restore();
    }
    private drawDeltaVectorChain(
        startX: number,
        startY: number,
        trail: DeltaTrail,
        color: string,
        invScale: number,
        options: {
            headLenPx: number;
            headHalfWPx: number;
            minLenForHeadPx: number;
            finalEndPadPx: number;
            lineWidthPx: number;
            originRadiusPx: number;
        }
    ): { endX: number; endY: number } {
        const headLen = options.headLenPx * invScale;
        const headHalfW = options.headHalfWPx * invScale;
        const minLenForHead = options.minLenForHeadPx * invScale;
        const finalEndPad = options.finalEndPadPx * invScale;
        const minSegLen = 0.5 * invScale;

        const active = trail.segments.filter(
            (seg) => Math.hypot(seg.dx, seg.dy) >= minSegLen
        );
        if (active.length === 0) {
            return { endX: startX, endY: startY };
        }

        this.ctx.save();
        this.ctx.strokeStyle = color;
        this.ctx.fillStyle = color;
        this.ctx.lineWidth = options.lineWidthPx * invScale;
        this.ctx.lineCap = 'round';
        this.ctx.lineJoin = 'round';

        // Small origin dot at the default drawing's position
        this.ctx.beginPath();
        this.ctx.arc(
            startX,
            startY,
            options.originRadiusPx * invScale,
            0,
            Math.PI * 2
        );
        this.ctx.fill();

        let cx = startX;
        let cy = startY;

        for (let i = 0; i < active.length; i++) {
            const { dx, dy } = active[i];
            const nx = cx + dx;
            const ny = cy + dy;
            const len = Math.hypot(dx, dy);
            const ux = dx / len;
            const uy = dy / len;
            const px = -uy;
            const py = ux;

            const isLast = i === active.length - 1;
            const endPad = isLast ? Math.min(finalEndPad, len * 0.45) : 0;
            const tipX = nx - ux * endPad;
            const tipY = ny - uy * endPad;
            const visibleLen = len - endPad;

            const drawHead = visibleLen >= minLenForHead;
            const lineEndX = drawHead ? tipX - ux * (headLen * 0.75) : tipX;
            const lineEndY = drawHead ? tipY - uy * (headLen * 0.75) : tipY;

            this.ctx.beginPath();
            this.ctx.moveTo(cx, cy);
            this.ctx.lineTo(lineEndX, lineEndY);
            this.ctx.stroke();

            if (drawHead) {
                const backX = tipX - ux * headLen;
                const backY = tipY - uy * headLen;
                this.ctx.beginPath();
                this.ctx.moveTo(tipX, tipY);
                this.ctx.lineTo(backX + px * headHalfW, backY + py * headHalfW);
                this.ctx.lineTo(backX - px * headHalfW, backY - py * headHalfW);
                this.ctx.closePath();
                this.ctx.fill();
            }

            cx = nx;
            cy = ny;
        }

        this.ctx.restore();
        return { endX: cx, endY: cy };
    }
    private drawInterpolationDeltas(
        currentDrawingData: Babelfont.Layer,
        invScale: number,
        isDarkTheme: boolean
    ): void {
        if (!isInterpolationDeltasVisible()) return;
        const outlineEditor = this.glyphCanvas.outlineEditor;
        if (
            outlineEditor.isPreviewMode ||
            outlineEditor.isEditingBackgroundDrawing()
        ) {
            return;
        }
        if (
            this.viewportManager.scale <
            APP_SETTINGS.OUTLINE_EDITOR.MIN_ZOOM_FOR_HANDLES
        ) {
            return;
        }

        const fontModel = window.currentFontModel;
        if (!fontModel?.axes?.length || !fontModel.stations?.length) {
            return;
        }
        const glyphName = this.placeholderGlyphName();
        const glyph = glyphName ? fontModel.findGlyph(glyphName) : null;
        if (!glyph?.drawings?.length || glyph.drawings.length < 2) {
            return;
        }

        const isInterpolated = outlineEditor.isPaintingInterpolatedPreview();
        const activeDrawingId =
            currentDrawingData.id ||
            (!outlineEditor.isEditingComponent()
                ? outlineEditor.selectedDrawingId
                : null);

        let currentDesignLoc: DesignspaceLocation;
        if (isInterpolated) {
            currentDesignLoc = userspaceToDesignspace(
                outlineEditor.getCurrentUserspaceLocation(),
                fontModel.axes
            );
        } else {
            const activeDrawing = activeDrawingId
                ? glyph.drawings.find((d) => d.id === activeDrawingId)
                : null;
            const activeStationId =
                activeDrawing?.station?.type === 'DefaultForMaster'
                    ? activeDrawing.station.master
                    : null;
            const activeStation = activeStationId
                ? fontModel.findStation(activeStationId)
                : null;
            if (activeStation?.location) {
                currentDesignLoc = activeStation.location;
            } else if (
                activeDrawing?.location &&
                Object.keys(activeDrawing.location).length > 0
            ) {
                currentDesignLoc = activeDrawing.location;
            } else {
                currentDesignLoc = userspaceToDesignspace(
                    outlineEditor.getCurrentUserspaceLocation(),
                    fontModel.axes
                );
            }
        }

        const currentNormalizedLocation = normalizeDesignspaceLocation(
            currentDesignLoc,
            fontModel.axes
        );

        const liveOverride =
            !isInterpolated && activeDrawingId
                ? {
                      drawingId: activeDrawingId,
                      drawingData: currentDrawingData,
                      widthOverride: outlineEditor.isEditingComponent()
                          ? null
                          : outlineEditor.getLiveSidebearingOverlayWidth()
                  }
                : null;

        const deltas = computeGlyphInterpolationDeltas({
            axes: fontModel.axes,
            stations: fontModel.stations,
            drawings: glyph.drawings,
            currentNormalizedLocation,
            liveOverride
        });
        if (!deltas) return;

        const colors = this.getOutlineEditorColors(isDarkTheme);
        const onCurveColor = withColorAlpha(
            colors.NODE_NORMAL,
            isDarkTheme ? 0.34 : 0.36
        );
        const offCurveColor = withColorAlpha(colors.CONTROL_POINT_STROKE, 0.24);
        const anchorColor = withColorAlpha(colors.ANCHOR_STROKE, 0.42);
        const componentColor = withColorAlpha(
            colors.COMPONENT_FILL_SELECTED,
            0.44
        );
        const widthColor = withColorAlpha(
            this.getSidebearingAccentColors().right,
            isDarkTheme ? 0.44 : 0.46
        );

        const offCurveOpts = {
            headLenPx: 4.5,
            headHalfWPx: 2.1,
            minLenForHeadPx: 9,
            finalEndPadPx: 4,
            lineWidthPx: 1,
            originRadiusPx: 1.2
        };
        const onCurveOpts = {
            headLenPx: 5.5,
            headHalfWPx: 2.5,
            minLenForHeadPx: 10,
            finalEndPadPx: 5.5,
            lineWidthPx: 1,
            originRadiusPx: 1.5
        };
        const anchorOpts = {
            headLenPx: 5.5,
            headHalfWPx: 2.6,
            minLenForHeadPx: 10,
            finalEndPadPx: 6,
            lineWidthPx: 1.1,
            originRadiusPx: 1.6
        };

        // 1. Off-curve control points underneath
        for (const node of deltas.nodes) {
            if (!node.isOffCurve) continue;
            this.drawDeltaVectorChain(
                node.originX,
                node.originY,
                node,
                offCurveColor,
                invScale,
                offCurveOpts
            );
        }

        // 2. On-curve nodes
        for (const node of deltas.nodes) {
            if (node.isOffCurve) continue;
            this.drawDeltaVectorChain(
                node.originX,
                node.originY,
                node,
                onCurveColor,
                invScale,
                onCurveOpts
            );
        }

        // 3. Component reference points
        for (const comp of deltas.components) {
            const { endX, endY } = this.drawDeltaVectorChain(
                comp.originX,
                comp.originY,
                comp,
                componentColor,
                invScale,
                {
                    ...anchorOpts,
                    finalEndPadPx: 5
                }
            );
            // Small faint crosshair at current component reference point
            const crossHalf = 3.5 * invScale;
            this.ctx.save();
            this.ctx.strokeStyle = componentColor;
            this.ctx.lineWidth = 1.1 * invScale;
            this.ctx.beginPath();
            this.ctx.moveTo(endX - crossHalf, endY);
            this.ctx.lineTo(endX + crossHalf, endY);
            this.ctx.moveTo(endX, endY - crossHalf);
            this.ctx.lineTo(endX, endY + crossHalf);
            this.ctx.stroke();
            this.ctx.restore();
        }

        // 4. Anchors
        for (const anchor of deltas.anchors) {
            this.drawDeltaVectorChain(
                anchor.originX,
                anchor.originY,
                anchor,
                anchorColor,
                invScale,
                anchorOpts
            );
        }

        // 5. Advance width (along the RSB handle's Y position, or lowest metric line)
        if (deltas.width) {
            const rsbHandle = outlineEditor
                .getVisibleSidebearingHandles()
                .find((handle) => handle.side === 'right');
            const widthY =
                rsbHandle?.y ??
                getLowestVisibleVerticalMetricValue(
                    outlineEditor.renderVerticalMetrics
                ) ??
                0;
            this.drawDeltaVectorChain(
                deltas.width.originX,
                widthY,
                deltas.width,
                widthColor,
                invScale,
                anchorOpts
            );
        }
    }
    private drawSelectionResizeBox(
        invScale: number,
        isDarkTheme: boolean
    ): void {
        const bounds =
            this.glyphCanvas.outlineEditor.getVisibleSelectionTransformBounds();
        if (!bounds) return;
        const handles =
            this.glyphCanvas.outlineEditor.getVisibleSelectionResizeHandles();
        if (handles.length === 0) return;
        const strokeColor = isDarkTheme
            ? 'rgba(210, 210, 210, 0.9)'
            : 'rgba(168, 168, 168, 0.95)';
        const handleFillColor = isDarkTheme
            ? 'rgba(156, 247, 240, 1)'
            : 'rgba(20, 118, 110, 1)';
        const hoveredHandleKey =
            this.glyphCanvas.outlineEditor.hoveredResizeHandle?.key;
        const lineWidth = 1.5 * invScale;
        this.ctx.save();
        this.ctx.strokeStyle = strokeColor;
        this.ctx.lineWidth = lineWidth;
        this.ctx.setLineDash([Math.max(1.5 * invScale, 1), 3.5 * invScale]);
        this.ctx.beginPath();
        this.ctx.rect(bounds.minX, bounds.minY, bounds.width, bounds.height);
        this.ctx.stroke();
        this.ctx.restore();
        const handleSize = Math.max(8 * invScale, 10 * invScale);
        handles.forEach((handle) => {
            this.ctx.save();
            this.ctx.translate(handle.x, handle.y);
            this.applyInverseComponentTransform();
            this.ctx.beginPath();
            this.ctx.rect(
                -handleSize / 2,
                -handleSize / 2,
                handleSize,
                handleSize
            );
            this.ctx.fillStyle =
                hoveredHandleKey === handle.key ? handleFillColor : strokeColor;
            this.ctx.fill();
            this.ctx.lineWidth = Math.max(invScale, lineWidth * 0.75);
            this.ctx.strokeStyle = isDarkTheme
                ? 'rgba(0, 0, 0, 0.55)'
                : 'rgba(255, 255, 255, 0.7)';
            this.ctx.stroke();
            this.ctx.restore();
        });
    }
    private drawPairedDrawingGhost(invScale: number): void {
        if (!this.glyphCanvas.outlineEditor.isPairedDrawingVisible()) return;
        const ghostPaths =
            this.glyphCanvas.outlineEditor.getPairedDrawingGhostPaths();
        if (!ghostPaths.length) return;
        this.ctx.save();
        this.ctx.globalAlpha *= 0.35;
        this.ctx.strokeStyle = this.getActiveThemePalette().accentYellow;
        this.ctx.lineWidth = 1.5 * invScale;
        ghostPaths.forEach((path) => {
            if (path.nodes.length === 0) return;
            this.ctx.beginPath();
            this.buildPathFromNodes(path.nodes, path.closed);
            if (path.closed) this.ctx.closePath();
            this.ctx.stroke();
        });
        this.ctx.restore();
    }
    drawShape(
        shape: Babelfont.Shape,
        contourIndex: number,
        isInterpolated: boolean,
        duplicateNodePositionKeys: Set<string> | null = null,
        drawnDuplicateNodeWarningKeys: Set<string> | null = null
    ) {
        const invScale = this.chromeInvScale();
        const isDarkTheme = this.isDarkTheme();
        if ('reference' in shape) {
            // Component - will be drawn separately as markers
            return;
        }
        // Handle Path object from to_dict() - nodes might be in shape.Path.nodes
        let nodes = getNodesFromShape(shape);
        if (!nodes || nodes.length === 0) return;
        const addPointPreview =
            !isInterpolated &&
            this.glyphCanvas.outlineEditor.hoveredAddPointPreview &&
            this.glyphCanvas.outlineEditor.hoveredAddPointPreview.shapeIndex ===
                contourIndex
                ? this.glyphCanvas.outlineEditor.hoveredAddPointPreview
                : null;
        const commandCurvePreview =
            !isInterpolated &&
            this.glyphCanvas.outlineEditor.hoveredCommandCurvePreview &&
            this.glyphCanvas.outlineEditor.hoveredCommandCurvePreview
                .shapeIndex === contourIndex
                ? this.glyphCanvas.outlineEditor.hoveredCommandCurvePreview
                : null;
        const segmentPreview = addPointPreview || commandCurvePreview;
        const closed = getClosedFromOutlineShape(shape);
        const commandPathPreview =
            !isInterpolated &&
            this.glyphCanvas.outlineEditor.getCommandPathPreviewContourIndex() ===
                contourIndex
                ? this.glyphCanvas.outlineEditor.getCommandPathPreview()
                : null;
        // Apply live drawing preview overrides (smooth tip state & aligned
        // previous curve handle) directly to the rendered node copy so the
        // actual contour, handles, and smooth node chrome update seamlessly
        // without drawing a doubled curve.
        if (commandPathPreview) {
            if (
                commandPathPreview.kind === 'line' &&
                commandPathPreview.adjustedPrevCurve
            ) {
                const adj = commandPathPreview.adjustedPrevCurve;
                nodes = nodes.map((n, idx) => {
                    if (idx === adj.handle2Index) {
                        return {
                            ...n,
                            x: adj.adjustedHandle2.x,
                            y: adj.adjustedHandle2.y
                        };
                    }
                    if (idx === adj.tipIndex) {
                        return { ...n, smooth: true };
                    }
                    return n;
                });
            } else if (
                (commandPathPreview.kind === 'curve' ||
                    commandPathPreview.kind === 'handle-pull') &&
                commandPathPreview.tipSmooth &&
                nodes[commandPathPreview.tipIndex]
            ) {
                nodes = nodes.map((n, idx) =>
                    idx === commandPathPreview.tipIndex
                        ? { ...n, smooth: true }
                        : n
                );
            }
        }
        const addPointPreviewDescriptor = segmentPreview
            ? Drawing.getPathSegmentDescriptors({ nodes, closed }).find(
                  (descriptor) =>
                      descriptor.segmentId === segmentPreview.segmentId
              ) || null
            : null;
        const previewControlNodeIndices = new Set(
            addPointPreviewDescriptor?.runControlNodeIndices ?? []
        );
        const colors = this.getOutlineEditorColors(isDarkTheme);
        const isNodeHovered = (nodeIndex: number): boolean =>
            !isInterpolated &&
            !!this.glyphCanvas.outlineEditor.hoveredPointIndex &&
            this.glyphCanvas.outlineEditor.hoveredPointIndex.contourIndex ===
                contourIndex &&
            this.glyphCanvas.outlineEditor.hoveredPointIndex.nodeIndex ===
                nodeIndex;
        let selectedNodeIndices: Set<number> | null = null;
        if (!isInterpolated) {
            const selectedPoints =
                this.glyphCanvas.outlineEditor.selectedPoints;
            if (selectedPoints?.length) {
                for (let i = 0; i < selectedPoints.length; i++) {
                    const p = selectedPoints[i];
                    if (p.contourIndex === contourIndex) {
                        if (!selectedNodeIndices)
                            selectedNodeIndices = new Set<number>();
                        selectedNodeIndices.add(p.nodeIndex);
                    }
                }
            }
        }
        const isNodeSelected = (nodeIndex: number): boolean =>
            selectedNodeIndices !== null && selectedNodeIndices.has(nodeIndex);
        const getOffCurveOnCurveIndex = (nodeIndex: number): number | null => {
            if (nodes[nodeIndex]?.nodetype !== 'OffCurve') return null;
            let prevIdx = nodeIndex - 1;
            if (prevIdx < 0) prevIdx = nodes.length - 1;
            let nextIdx = nodeIndex + 1;
            if (nextIdx >= nodes.length) nextIdx = 0;
            if (nodes[prevIdx].nodetype === 'OffCurve') {
                let targetIdx = nextIdx;
                if (nodes[nextIdx].nodetype === 'OffCurve') {
                    targetIdx++;
                    if (targetIdx >= nodes.length) targetIdx = 0;
                }
                return nodes[targetIdx].nodetype === 'OffCurve'
                    ? null
                    : targetIdx;
            }
            const prevType = nodes[prevIdx].nodetype;
            if (
                prevType === 'Move' ||
                prevType === 'Curve' ||
                prevType === 'QCurve' ||
                prevType === 'Line'
            )
                return prevIdx;
            return null;
        };
        const hoveredPointIndex =
            !isInterpolated &&
            this.glyphCanvas.outlineEditor.hoveredPointIndex?.contourIndex ===
                contourIndex
                ? this.glyphCanvas.outlineEditor.hoveredPointIndex.nodeIndex
                : null;
        const hoveredSeg =
            !isInterpolated &&
            this.glyphCanvas.outlineEditor.hoveredPathSegment?.shapeIndex ===
                contourIndex
                ? this.glyphCanvas.outlineEditor.hoveredPathSegment
                : null;
        const hoveredPointOwner =
            hoveredPointIndex !== null
                ? getOffCurveOnCurveIndex(hoveredPointIndex)
                : null;
        const hoverMix = (rest: string, selected: string): string =>
            mixColors(
                rest,
                selected,
                APP_SETTINGS.OUTLINE_EDITOR.CHROME_HOVER_MIX
            );
        const isOnCurveHoverCluster = (nodeIndex: number): boolean => {
            if (nodes[nodeIndex]?.nodetype === 'OffCurve') return false;
            if (hoveredPointIndex === nodeIndex) return true;
            if (hoveredPointOwner === nodeIndex) return true;
            return !!(
                hoveredSeg &&
                (hoveredSeg.startNodeIndex === nodeIndex ||
                    hoveredSeg.endNodeIndex === nodeIndex)
            );
        };
        const isHandleHoverCluster = (nodeIndex: number): boolean => {
            if (nodes[nodeIndex]?.nodetype !== 'OffCurve') return false;
            if (hoveredPointIndex === nodeIndex) return true;
            const owner = getOffCurveOnCurveIndex(nodeIndex);
            if (owner === null) return false;
            if (hoveredPointIndex === owner) return true;
            if (!hoveredSeg) return false;
            if (hoveredSeg.controlNodeIndices.includes(nodeIndex)) return true;
            return (
                hoveredSeg.type === 'line' &&
                (hoveredSeg.startNodeIndex === owner ||
                    hoveredSeg.endNodeIndex === owner) &&
                !!nodes[owner]?.smooth
            );
        };
        const isChromeHoverCluster = (nodeIndex: number): boolean =>
            isOnCurveHoverCluster(nodeIndex) || isHandleHoverCluster(nodeIndex);
        const isSegmentHoverCluster = (descriptor: {
            segmentId: number;
        }): boolean => hoveredSeg?.segmentId === descriptor.segmentId;
        const isSubtractionPath = outlineShapeIsSubtraction(shape);
        const unselectedOutline = isSubtractionPath
            ? this.getSubtractionStrokeColor()
            : isDarkTheme
              ? `rgba(255, 255, 255, ${APP_SETTINGS.OUTLINE_EDITOR.OUTLINE_OPACITY})`
              : `rgba(0, 0, 0, ${APP_SETTINGS.OUTLINE_EDITOR.OUTLINE_OPACITY})`;
        const outlineWidth =
            APP_SETTINGS.OUTLINE_EDITOR.OUTLINE_STROKE_WIDTH * invScale;
        const applySubtractionDash = (): void => {
            this.ctx.setLineDash(
                isSubtractionPath ? this.subtractionOutlineDash(invScale) : []
            );
        };
        const pathDescriptors = Drawing.getPathSegmentDescriptors({
            nodes,
            closed
        });
        const selectedPathSegments = pathDescriptors.filter(
            (descriptor) =>
                isNodeSelected(descriptor.startNodeIndex) &&
                isNodeSelected(descriptor.endNodeIndex)
        );
        const isHandleImplicitlySelected = (handleIndex: number): boolean => {
            if (nodes[handleIndex]?.nodetype !== 'OffCurve') return false;
            const owner = getOffCurveOnCurveIndex(handleIndex);
            if (owner === null || !isNodeSelected(owner)) return false;
            const ownerOnSelectedSegment = selectedPathSegments.filter(
                (segment) =>
                    segment.startNodeIndex === owner ||
                    segment.endNodeIndex === owner
            );
            if (ownerOnSelectedSegment.length === 0) return true;
            if (
                ownerOnSelectedSegment.some((segment) =>
                    segment.controlNodeIndices.includes(handleIndex)
                )
            )
                return true;
            return ownerOnSelectedSegment.some(
                (segment) => segment.type === 'line' && !!nodes[owner]?.smooth
            );
        };
        if (pathDescriptors.length === 0) {
            this.ctx.save();
            applySubtractionDash();
            this.ctx.beginPath();
            this.ctx.strokeStyle = unselectedOutline;
            this.ctx.lineWidth = outlineWidth;
            this.buildPathFromNodes(nodes, closed);
            if (closed) this.ctx.closePath();
            this.ctx.stroke();
            this.ctx.restore();
        } else {
            const strokeSegment = (
                descriptor: (typeof pathDescriptors)[number],
                strokeStyle: string,
                lineWidth: number
            ): void => {
                const pieces =
                    segmentPreview &&
                    descriptor.segmentId === segmentPreview.segmentId
                        ? segmentPreview.segments
                        : [descriptor];
                if (pieces.length === 0 || pieces[0].points.length < 2) return;
                this.ctx.save();
                applySubtractionDash();
                this.ctx.beginPath();
                this.ctx.moveTo(pieces[0].points[0].x, pieces[0].points[0].y);
                pieces.forEach((piece) => {
                    this.appendPreviewSegmentToPath(this.ctx, piece);
                });
                this.ctx.strokeStyle = strokeStyle;
                this.ctx.lineWidth = lineWidth;
                this.ctx.stroke();
                this.ctx.restore();
            };
            pathDescriptors.forEach((descriptor) => {
                const segmentSelected =
                    isNodeSelected(descriptor.startNodeIndex) &&
                    isNodeSelected(descriptor.endNodeIndex);
                const isHoveredSegment = isSegmentHoverCluster(descriptor);
                if (segmentSelected || isHoveredSegment) return;
                strokeSegment(descriptor, unselectedOutline, outlineWidth);
            });
            pathDescriptors.forEach((descriptor) => {
                const segmentSelected =
                    isNodeSelected(descriptor.startNodeIndex) &&
                    isNodeSelected(descriptor.endNodeIndex);
                const isHoveredSegment = isSegmentHoverCluster(descriptor);
                if (!segmentSelected && !isHoveredSegment) return;
                strokeSegment(
                    descriptor,
                    segmentSelected
                        ? colors.OUTLINE_SELECTED
                        : hoverMix(unselectedOutline, colors.OUTLINE_SELECTED),
                    outlineWidth *
                        (segmentSelected
                            ? 1
                            : outlineChromeStateScale(false, true))
                );
            });
        }
        const startIdx = this.getPathStartIndex(nodes);
        if (commandPathPreview) {
            this.ctx.save();
            const handleDotRadius = 3 * invScale;
            if (commandPathPreview.kind === 'line') {
                this.ctx.beginPath();
                this.ctx.strokeStyle = colors.NODE_HOVERED;
                this.ctx.lineWidth = 1 * invScale;
                this.ctx.moveTo(
                    commandPathPreview.start.x,
                    commandPathPreview.start.y
                );
                this.ctx.lineTo(
                    commandPathPreview.end.x,
                    commandPathPreview.end.y
                );
                this.ctx.stroke();
            } else if (commandPathPreview.kind === 'curve') {
                // Draw implied balanced preview handles first (faint dashed arms + dots)
                this.ctx.save();
                this.ctx.strokeStyle = colors.NODE_HOVERED;
                this.ctx.lineWidth = 1 * invScale;
                this.ctx.globalAlpha = 0.65;
                this.ctx.setLineDash([3 * invScale, 3 * invScale]);
                this.ctx.beginPath();
                this.ctx.moveTo(
                    commandPathPreview.start.x,
                    commandPathPreview.start.y
                );
                this.ctx.lineTo(
                    commandPathPreview.handle1.x,
                    commandPathPreview.handle1.y
                );
                this.ctx.moveTo(
                    commandPathPreview.end.x,
                    commandPathPreview.end.y
                );
                this.ctx.lineTo(
                    commandPathPreview.handle2.x,
                    commandPathPreview.handle2.y
                );
                this.ctx.stroke();
                this.ctx.setLineDash([]);
                this.ctx.fillStyle = colors.NODE_HOVERED;
                for (const h of [
                    commandPathPreview.handle1,
                    commandPathPreview.handle2
                ]) {
                    this.ctx.beginPath();
                    this.ctx.arc(h.x, h.y, handleDotRadius, 0, Math.PI * 2);
                    this.ctx.fill();
                }
                this.ctx.restore();

                // Draw the implied balanced cubic curve
                this.ctx.beginPath();
                this.ctx.strokeStyle = colors.NODE_HOVERED;
                this.ctx.lineWidth = 1.25 * invScale;
                this.ctx.moveTo(
                    commandPathPreview.start.x,
                    commandPathPreview.start.y
                );
                this.ctx.bezierCurveTo(
                    commandPathPreview.handle1.x,
                    commandPathPreview.handle1.y,
                    commandPathPreview.handle2.x,
                    commandPathPreview.handle2.y,
                    commandPathPreview.end.x,
                    commandPathPreview.end.y
                );
                this.ctx.stroke();

                // Draw implied smooth node circle at the preview endpoint
                const previewNodeRadius =
                    this.getNodeChromeFontRadius(invScale) *
                    APP_SETTINGS.OUTLINE_EDITOR.NODE_SMOOTH_SIZE_RATIO;
                this.ctx.save();
                this.ctx.beginPath();
                this.ctx.arc(
                    commandPathPreview.end.x,
                    commandPathPreview.end.y,
                    previewNodeRadius,
                    0,
                    Math.PI * 2
                );
                this.ctx.fillStyle = isDarkTheme ? '#1e1e1e' : '#ffffff';
                this.ctx.fill();
                this.ctx.strokeStyle = colors.NODE_HOVERED;
                this.ctx.lineWidth =
                    APP_SETTINGS.OUTLINE_EDITOR.NODE_CHROME_STROKE_WIDTH *
                    invScale;
                this.ctx.stroke();
                this.ctx.restore();
            } else if (commandPathPreview.kind === 'handle-pull') {
                // Active outgoing handle being pulled from the last placed node
                this.ctx.strokeStyle = colors.NODE_HOVERED;
                this.ctx.lineWidth = 1 * invScale;
                this.ctx.beginPath();
                this.ctx.moveTo(
                    commandPathPreview.anchor.x,
                    commandPathPreview.anchor.y
                );
                this.ctx.lineTo(
                    commandPathPreview.outgoingHandle.x,
                    commandPathPreview.outgoingHandle.y
                );
                this.ctx.stroke();
                this.ctx.fillStyle = colors.NODE_HOVERED;
                this.ctx.beginPath();
                this.ctx.arc(
                    commandPathPreview.outgoingHandle.x,
                    commandPathPreview.outgoingHandle.y,
                    handleDotRadius,
                    0,
                    Math.PI * 2
                );
                this.ctx.fill();
            }
            this.ctx.restore();
        }
        const minZoomForHandles =
            APP_SETTINGS.OUTLINE_EDITOR.MIN_ZOOM_FOR_HANDLES;
        const settings = APP_SETTINGS.OUTLINE_EDITOR;
        const pointSize = this.getNodeChromeFontRadius(invScale);
        const strokeWidth = settings.NODE_CHROME_STROKE_WIDTH * invScale;
        const smoothDotRatio = settings.NODE_SMOOTH_DOT_RATIO;
        const controlRatio = settings.CONTROL_POINT_SIZE_RATIO;
        const smoothRatio = settings.NODE_SMOOTH_SIZE_RATIO;
        const diamondRatio = settings.NODE_DIAMOND_SIZE_RATIO;
        const strokePad = strokeWidth / 2;
        const chromeOuterRadius = (
            node: Babelfont.Node,
            nodeIndex: number
        ): number => {
            const stateScale = outlineChromeStateScale(
                isNodeSelected(nodeIndex),
                isNodeHovered(nodeIndex) || isChromeHoverCluster(nodeIndex)
            );
            if (node.nodetype === 'OffCurve')
                return pointSize * stateScale * controlRatio + strokePad;
            const onCurveRatio = node.smooth ? smoothRatio : 1;
            const diamondScale = this.isOnCurveDiamondNode(node.x, node.y)
                ? diamondRatio
                : 1;
            return (
                pointSize * stateScale * onCurveRatio * diamondScale + strokePad
            );
        };
        // Skip drawing direction arrow and handles if zoom is under minimum threshold
        if (this.viewportManager.scale >= minZoomForHandles) {
            // Draw direction arrow from the first node
            if (nodes.length > 1) {
                const { x: firstX, y: firstY } = nodes[startIdx];
                const nextIdx = (startIdx + 1) % nodes.length;
                const { x: nextX, y: nextY } = nodes[nextIdx];
                // Calculate direction vector from first node to next
                const dx = nextX - firstX;
                const dy = nextY - firstY;
                const distance = Math.sqrt(dx * dx + dy * dy);
                if (distance > 0) {
                    // Normalize direction
                    const ndx = dx / distance;
                    const ndy = dy / distance;
                    const baseSize = this.getNodeChromeFontRadius(invScale);
                    // Arrow is slightly bigger than nodes
                    const arrowLength = baseSize * 4.5;
                    const arrowWidth = baseSize * 2.5;
                    // Arrow tip position starts at the first node and extends outward
                    const tipX = firstX + ndx * arrowLength;
                    const tipY = firstY + ndy * arrowLength;
                    // Arrow base is at the first node
                    const baseX = firstX;
                    const baseY = firstY;
                    // Arrow wings (perpendicular offsets)
                    const perpX = -ndy * arrowWidth;
                    const perpY = ndx * arrowWidth;
                    // Draw arrow
                    this.ctx.beginPath();
                    this.ctx.moveTo(tipX, tipY);
                    this.ctx.lineTo(baseX + perpX, baseY + perpY);
                    this.ctx.lineTo(baseX - perpX, baseY - perpY);
                    this.ctx.closePath();
                    let fillColor = colors.NODE_NORMAL;
                    if (isInterpolated) fillColor = desaturateColor(fillColor);
                    this.ctx.save();
                    this.ctx.globalAlpha =
                        APP_SETTINGS.OUTLINE_EDITOR.CONTOUR_DIRECTION_ARROW_OPACITY;
                    this.ctx.fillStyle = fillColor;
                    this.ctx.fill();
                    this.ctx.restore();
                }
            }
            // Draw control point handle lines (from off-curve to adjacent on-curve points)
            const handleOpacity =
                APP_SETTINGS.OUTLINE_EDITOR.HANDLE_LINE_OPACITY;
            const idleHandleLine = isDarkTheme
                ? `rgba(255, 255, 255, ${handleOpacity})`
                : `rgba(0, 0, 0, ${handleOpacity})`;
            const strokeHandleLine = (
                fromIndex: number,
                fromX: number,
                fromY: number,
                toX: number,
                toY: number,
                fromRadius: number,
                toRadius: number
            ): void => {
                const isActive =
                    isNodeSelected(fromIndex) ||
                    isHandleImplicitlySelected(fromIndex);
                const isHoveredLine = isHandleHoverCluster(fromIndex);
                this.ctx.strokeStyle = isActive
                    ? colors.HANDLE_LINE_SELECTED
                    : isHoveredLine
                      ? hoverMix(idleHandleLine, colors.HANDLE_LINE_SELECTED)
                      : idleHandleLine;
                this.ctx.lineWidth = 1 * invScale;
                this.strokeTrimmedHandleLine(
                    fromX,
                    fromY,
                    toX,
                    toY,
                    fromRadius,
                    toRadius
                );
            };
            nodes.forEach((node: Babelfont.Node, nodeIndex: number) => {
                if (previewControlNodeIndices.has(nodeIndex)) return;
                const targetIdx = getOffCurveOnCurveIndex(nodeIndex);
                if (targetIdx === null) return;
                const target = nodes[targetIdx];
                strokeHandleLine(
                    nodeIndex,
                    node.x,
                    node.y,
                    target.x,
                    target.y,
                    chromeOuterRadius(node, nodeIndex),
                    chromeOuterRadius(target, targetIdx)
                );
            });
            if (segmentPreview) {
                const previewOffRadius = pointSize * controlRatio + strokePad;
                const previewOnRadius = pointSize + strokePad;
                const strokePreviewHandle = (
                    a: { x: number; y: number },
                    b: { x: number; y: number }
                ) =>
                    this.strokeTrimmedHandleLine(
                        a.x,
                        a.y,
                        b.x,
                        b.y,
                        previewOnRadius,
                        previewOffRadius
                    );
                this.ctx.strokeStyle = idleHandleLine;
                this.ctx.lineWidth = 1 * invScale;
                segmentPreview.segments.forEach((segment) => {
                    if (segment.type === 'quadratic') {
                        strokePreviewHandle(
                            segment.points[0],
                            segment.points[1]
                        );
                        strokePreviewHandle(
                            segment.points[2],
                            segment.points[1]
                        );
                    } else if (segment.type === 'cubic') {
                        strokePreviewHandle(
                            segment.points[0],
                            segment.points[1]
                        );
                        strokePreviewHandle(
                            segment.points[3],
                            segment.points[2]
                        );
                    }
                });
            }
        }
        // Draw nodes (points)
        // Nodes are drawn at the same zoom threshold as handles
        if (this.viewportManager.scale < minZoomForHandles) return;
        const drawNodeChrome = (
            x: number,
            y: number,
            isOffCurve: boolean,
            isSmooth: boolean,
            stateScale: number,
            strokeColor: string,
            fillColor: string | null,
            desaturate: boolean
        ): number => {
            const shapeKind: 'circle' | 'square' | 'diamond' = isOffCurve
                ? 'circle'
                : this.isOnCurveDiamondNode(x, y)
                  ? 'diamond'
                  : isSmooth
                    ? 'circle'
                    : 'square';
            const radius =
                pointSize *
                stateScale *
                (isOffCurve ? controlRatio : isSmooth ? smoothRatio : 1) *
                (shapeKind === 'diamond' ? diamondRatio : 1);
            if (!isOffCurve && this.shouldPaintZoneHalo(x, y)) {
                this.paintZoneHalo(
                    shapeKind,
                    radius,
                    strokeWidth,
                    desaturate
                        ? desaturateColor(colors.NODE_ZONE_HALO_STROKE)
                        : colors.NODE_ZONE_HALO_STROKE,
                    colors.NODE_ZONE_HALO_OPACITY,
                    this.getZoneHaloWidth(pointSize * stateScale, shapeKind)
                );
            }
            this.paintOutlineChrome(
                shapeKind,
                radius,
                strokeColor,
                fillColor,
                strokeWidth
            );
            if (isSmooth) {
                this.ctx.beginPath();
                this.ctx.arc(
                    0,
                    0,
                    pointSize * stateScale * smoothRatio * smoothDotRatio,
                    0,
                    Math.PI * 2
                );
                this.ctx.fillStyle = desaturate
                    ? desaturateColor(colors.NODE_SMOOTH_DOT)
                    : colors.NODE_SMOOTH_DOT;
                this.ctx.fill();
            }
            return radius;
        };
        nodes.forEach((node: Babelfont.Node, nodeIndex: number) => {
            const { x, y, nodetype: type } = node;
            const isHovered = isNodeHovered(nodeIndex);
            const isSelected = isNodeSelected(nodeIndex);
            const inHoverCluster = isChromeHoverCluster(nodeIndex);
            if (previewControlNodeIndices.has(nodeIndex)) return;
            // Closed contours do not expose a Move start node in the editor.
            if (type === 'Move' && closed) return;
            const isOffCurve = type === 'OffCurve';
            const onCurveOwnerSelected =
                isOffCurve && isHandleImplicitlySelected(nodeIndex);
            const handleLooksSelected =
                isOffCurve && (isSelected || onCurveOwnerSelected);
            let strokeColor = isOffCurve
                ? handleLooksSelected
                    ? colors.HANDLE_LINE_SELECTED
                    : inHoverCluster
                      ? hoverMix(
                            colors.CONTROL_POINT_OUTLINE,
                            colors.HANDLE_LINE_SELECTED
                        )
                      : colors.CONTROL_POINT_OUTLINE
                : colors.NODE_NORMAL;
            let fillColor = isOffCurve
                ? isSelected
                    ? colors.CONTROL_POINT_SELECTED
                    : onCurveOwnerSelected
                      ? colors.CONTROL_POINT_OWNER_SELECTED_FILL
                      : inHoverCluster
                        ? hoverMix(
                              colors.NODE_UNSELECTED_FILL,
                              colors.CONTROL_POINT_OWNER_SELECTED_FILL
                          )
                        : colors.NODE_UNSELECTED_FILL
                : isSelected
                  ? colors.NODE_NORMAL
                  : inHoverCluster
                    ? hoverMix(colors.NODE_UNSELECTED_FILL, colors.NODE_NORMAL)
                    : colors.NODE_UNSELECTED_FILL;
            if (isInterpolated) {
                strokeColor = desaturateColor(strokeColor);
                if (fillColor) fillColor = desaturateColor(fillColor);
            }
            const stateScale = outlineChromeStateScale(
                isSelected,
                isHovered || inHoverCluster
            );
            this.ctx.save();
            this.ctx.translate(x, y);
            this.applyInverseComponentTransform();
            const radius = drawNodeChrome(
                x,
                y,
                isOffCurve,
                !!node.smooth,
                stateScale,
                strokeColor,
                fillColor,
                isInterpolated
            );
            const nodePositionKey = getNodePositionKey(x, y);
            if (
                duplicateNodePositionKeys?.has(nodePositionKey) &&
                !drawnDuplicateNodeWarningKeys?.has(nodePositionKey)
            ) {
                const warningRadius = radius * 2.175;
                const underlineY = warningRadius + radius * 0.5;
                this.ctx.beginPath();
                this.ctx.arc(0, 0, warningRadius, 0, Math.PI * 2);
                this.ctx.strokeStyle = DUPLICATE_NODE_WARNING_COLOR;
                this.ctx.lineWidth = Math.max(invScale, radius * 0.33);
                this.ctx.stroke();
                this.ctx.beginPath();
                this.ctx.moveTo(-warningRadius * 0.8, underlineY);
                this.ctx.lineTo(warningRadius * 0.8, underlineY);
                this.ctx.stroke();
                drawnDuplicateNodeWarningKeys?.add(nodePositionKey);
            }
            this.ctx.restore();
        });
        if (segmentPreview) {
            const previewPoints = segmentPreview.segments.flatMap((segment) => {
                const last = segment.points.length - 1;
                return segment.points.slice(1).map((point, idx) => ({
                    point,
                    type: idx === last - 1 ? 'oncurve' : 'offcurve'
                }));
            });
            previewPoints.slice(0, -1).forEach(({ point, type }) => {
                this.ctx.save();
                this.ctx.translate(point.x, point.y);
                this.applyInverseComponentTransform();
                const isOffCurve = type === 'offcurve';
                const isInsertedOnCurve =
                    !isOffCurve &&
                    addPointPreview !== null &&
                    Math.abs(point.x - addPointPreview.point.x) < 0.001 &&
                    Math.abs(point.y - addPointPreview.point.y) < 0.001;
                const isSmoothInsertPreview =
                    isInsertedOnCurve &&
                    addPointPreview.segments.some(
                        (segment) =>
                            segment.type === 'cubic' ||
                            segment.type === 'quadratic'
                    );
                drawNodeChrome(
                    point.x,
                    point.y,
                    isOffCurve,
                    isSmoothInsertPreview,
                    1,
                    desaturateColor(
                        isOffCurve
                            ? colors.CONTROL_POINT_OUTLINE
                            : colors.NODE_NORMAL
                    ),
                    null,
                    true
                );
                this.ctx.restore();
            });
        }
    }
    drawMarqueeSelectionRect() {
        const rect =
            this.glyphCanvas.outlineEditor.getVisibleMarqueeSelectionBox();
        if (!rect) return;
        const invScale = this.chromeInvScale();
        const isDarkTheme = this.isDarkTheme();
        this.ctx.save();
        this.ctx.fillStyle = isDarkTheme
            ? 'rgba(96, 165, 250, 0.05)'
            : 'rgba(37, 99, 235, 0.05)';
        this.ctx.strokeStyle = isDarkTheme
            ? 'rgba(147, 197, 253, 0.4)'
            : 'rgba(29, 78, 216, 0.35)';
        this.ctx.lineWidth = 1 * invScale;
        this.ctx.setLineDash([4 * invScale, 4 * invScale]);
        this.ctx.fillRect(rect.minX, rect.minY, rect.width, rect.height);
        this.ctx.strokeRect(rect.minX, rect.minY, rect.width, rect.height);
        this.ctx.restore();
    }
    drawUIOverlay() {
        const previewGuide = this.glyphCanvas.previewViewportGuide;
        const showPreviewGuide = Boolean(
            previewGuide &&
            this.glyphCanvas.previewChromeOpacity < 1 &&
            getPreviewArea() === 'small'
        );
        const showMeasurement =
            this.glyphCanvas.measurementTool.shouldDrawVisuals();
        const penHud = this.glyphCanvas.outlineEditor?.activePenHud;
        if (!showPreviewGuide && !showMeasurement && !penHud) return;
        this.ctx.save();
        this.ctx.setTransform(1, 0, 0, 1, 0, 0);
        const rect = this.getFrameCanvasRect();
        const contentFrame = showMeasurement
            ? this.getFrameContentFrame()
            : null;
        const cssToCanvasX =
            rect.width > 0 ? this.canvas.width / rect.width : 1;
        const cssToCanvasY =
            rect.height > 0 ? this.canvas.height / rect.height : 1;
        const overlayLeft = (contentFrame?.left ?? 0) * cssToCanvasX;
        const overlayTop = (contentFrame?.top ?? 0) * cssToCanvasY;
        if (
            showPreviewGuide &&
            previewGuide &&
            rect.width > 0 &&
            rect.height > 0
        ) {
            const cssToCanvas = this.canvas.width / rect.width;
            this.ctx.save();
            this.ctx.strokeStyle = this.getActiveThemePalette().textMuted;
            this.ctx.globalAlpha = 0.35;
            this.ctx.lineWidth = 1 * cssToCanvas;
            this.ctx.setLineDash([8 * cssToCanvas, 5 * cssToCanvas]);
            this.ctx.strokeRect(
                (previewGuide.left / rect.width) * this.canvas.width,
                (previewGuide.top / rect.height) * this.canvas.height,
                (previewGuide.width / rect.width) * this.canvas.width,
                (previewGuide.height / rect.height) * this.canvas.height
            );
            this.ctx.restore();
        }
        // Draw live Pen HUD pill beside the cursor while actively dragging
        if (penHud && rect.width > 0 && rect.height > 0) {
            const dpr = cssToCanvasX;
            const fontSize = 11 * dpr;
            const padX = 9 * dpr;
            const dotR = 3.2 * dpr;
            const dotGap = 11 * dpr;
            const pillH = 22 * dpr;

            this.ctx.save();
            this.ctx.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
            const textW = this.ctx.measureText(penHud.text).width;
            const pillW = padX * 2 + dotGap + textW;

            let px = (penHud.mouseX + 16) * cssToCanvasX;
            let py = (penHud.mouseY + 14) * cssToCanvasY;
            if (px + pillW > this.canvas.width - 8 * dpr) {
                px = Math.max(
                    8 * dpr,
                    (penHud.mouseX - 16) * cssToCanvasX - pillW
                );
            }
            if (py + pillH > this.canvas.height - 8 * dpr) {
                py = Math.max(
                    8 * dpr,
                    (penHud.mouseY - 14) * cssToCanvasY - pillH
                );
            }

            const r = pillH * 0.5;
            this.ctx.beginPath();
            this.ctx.roundRect(px, py, pillW, pillH, r);
            this.ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
            this.ctx.fill();
            this.ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
            this.ctx.lineWidth = 1 * dpr;
            this.ctx.stroke();

            this.ctx.beginPath();
            this.ctx.arc(
                px + padX + dotR,
                py + pillH * 0.5,
                dotR,
                0,
                Math.PI * 2
            );
            this.ctx.fillStyle = penHud.accent;
            this.ctx.fill();

            this.ctx.fillStyle = '#f8fafc';
            this.ctx.textBaseline = 'middle';
            this.ctx.fillText(
                penHud.text,
                px + padX + dotGap,
                py + pillH * 0.5 + 0.5 * dpr
            );
            this.ctx.restore();
        }
        // Draw crosshair or a user-defined line when the measurement key is pressed in editing mode
        if (showMeasurement) {
            const isDarkTheme = this.isDarkTheme();
            const colors = this.getOutlineEditorColors(isDarkTheme);
            this.ctx.save();
            if (
                contentFrame &&
                contentFrame.width > 0 &&
                contentFrame.height > 0 &&
                rect.width > 0 &&
                rect.height > 0
            ) {
                this.ctx.beginPath();
                this.ctx.rect(
                    (contentFrame.left / rect.width) * this.canvas.width,
                    (contentFrame.top / rect.height) * this.canvas.height,
                    (contentFrame.width / rect.width) * this.canvas.width,
                    (contentFrame.height / rect.height) * this.canvas.height
                );
                this.ctx.clip();
            }
            this.ctx.globalAlpha *=
                APP_SETTINGS.OUTLINE_EDITOR
                    .MEASUREMENT_TOOL_GUIDE_LINES_OPACITY *
                this.glyphCanvas.previewChromeOpacity;
            this.ctx.strokeStyle = colors.MEASUREMENT_TOOL_CROSSHAIR;
            this.ctx.lineWidth = 1;
            this.ctx.beginPath();
            if (this.glyphCanvas.measurementTool.isDragging) {
                // Draw user-defined line from origin to current mouse position
                const originCanvasX =
                    (this.glyphCanvas.measurementTool.originX *
                        this.canvas.width) /
                    rect.width;
                const originCanvasY =
                    (this.glyphCanvas.measurementTool.originY *
                        this.canvas.height) /
                    rect.height;
                // Draw faint crosshair lines at origin and mouse position
                this.drawCrosshairLines(originCanvasX, originCanvasY);
                this.drawCrosshairLines(
                    this.glyphCanvas.mouseCanvasX,
                    this.glyphCanvas.mouseCanvasY
                );
                this.ctx.stroke();
                // Draw measurement labels (width, height, diagonal distance)
                // Get origin and mouse positions in font space
                const { x: originFontX, y: originFontY } =
                    this.viewportManager.getFontSpaceCoordinates(
                        this.glyphCanvas.measurementTool.originX,
                        this.glyphCanvas.measurementTool.originY
                    );
                const { x: mouseFontX, y: mouseFontY } =
                    this.viewportManager.getFontSpaceCoordinates(
                        this.glyphCanvas.mouseX,
                        this.glyphCanvas.mouseY
                    );
                const deltaX = Math.abs(mouseFontX - originFontX);
                const deltaY = Math.abs(mouseFontY - originFontY);
                const diagonal = Math.sqrt(deltaX * deltaX + deltaY * deltaY);
                this.ctx.save();
                this.ctx.globalAlpha = this.glyphCanvas.previewChromeOpacity;
                const labelPalette = this.getActiveThemePalette();
                const labelBackground = labelPalette.backgroundPrimary;
                const labelText = labelPalette.textPrimary;
                const dragLabelFont =
                    '18px system-ui, -apple-system, sans-serif';
                const drawDragDistanceLabel = (
                    text: string,
                    x: number,
                    y: number,
                    align: CanvasTextAlign,
                    baseline: CanvasTextBaseline
                ) => {
                    this.ctx.font = dragLabelFont;
                    this.ctx.textAlign = align;
                    this.ctx.textBaseline = baseline;
                    const textWidth = this.ctx.measureText(text).width;
                    const fontSize = 18;
                    const padX = 5;
                    const padY = 3;
                    const chipWidth = textWidth + padX * 2;
                    const chipHeight = fontSize + padY * 2;
                    let left = x - padX;
                    if (align === 'center') left = x - chipWidth / 2;
                    else if (align === 'right') left = x - chipWidth + padX;
                    let top = y - padY;
                    if (baseline === 'middle') top = y - chipHeight / 2;
                    else if (baseline === 'bottom') top = y - chipHeight + padY;
                    this.ctx.fillStyle = labelBackground;
                    this.ctx.fillRect(left, top, chipWidth, chipHeight);
                    this.ctx.fillStyle = labelText;
                    this.ctx.fillText(text, x, y);
                };
                // Width label on top (centered between origin and mouse X)
                const widthLabelX =
                    (originCanvasX + this.glyphCanvas.mouseCanvasX) / 2;
                const widthLabelY = Math.min(
                    originCanvasY,
                    this.glyphCanvas.mouseCanvasY
                );
                drawDragDistanceLabel(
                    `${Math.round(deltaX)}`,
                    widthLabelX,
                    widthLabelY - 9,
                    'center',
                    'bottom'
                );
                // Height label on the right (centered between origin and mouse Y)
                const heightLabelX = Math.max(
                    originCanvasX,
                    this.glyphCanvas.mouseCanvasX
                );
                const heightLabelY =
                    (originCanvasY + this.glyphCanvas.mouseCanvasY) / 2;
                drawDragDistanceLabel(
                    `${Math.round(deltaY)}`,
                    heightLabelX + 9,
                    heightLabelY,
                    'left',
                    'middle'
                );
                // Diagonal distance at mouse position (outer corner)
                const mouseIsRightOfOrigin =
                    this.glyphCanvas.mouseCanvasX > originCanvasX;
                const mouseIsAboveOrigin =
                    this.glyphCanvas.mouseCanvasY < originCanvasY;
                drawDragDistanceLabel(
                    `⌀${Math.round(diagonal)}`,
                    this.glyphCanvas.mouseCanvasX +
                        (mouseIsRightOfOrigin ? 9 : -9),
                    this.glyphCanvas.mouseCanvasY +
                        (mouseIsAboveOrigin ? -9 : 9),
                    mouseIsRightOfOrigin ? 'left' : 'right',
                    mouseIsAboveOrigin ? 'bottom' : 'top'
                );
                this.ctx.restore();
                // Draw main measurement line
                this.ctx.beginPath();
                this.ctx.moveTo(originCanvasX, originCanvasY);
                this.ctx.lineTo(
                    this.glyphCanvas.mouseCanvasX,
                    this.glyphCanvas.mouseCanvasY
                );
            } else {
                // Draw crosshair at mouse position
                this.drawCrosshairLines(
                    this.glyphCanvas.mouseCanvasX,
                    this.glyphCanvas.mouseCanvasY
                );
            }
            this.ctx.stroke();
            this.ctx.restore();
            // Draw coordinate labels for crosshair (not for custom drag line)
            if (!this.glyphCanvas.measurementTool.isDragging) {
                // Get mouse position in font space
                const { x: mouseFontX, y: mouseFontY } =
                    this.viewportManager.getFontSpaceCoordinates(
                        this.glyphCanvas.mouseX,
                        this.glyphCanvas.mouseY
                    );
                // Calculate glyph origin position to make x coordinate relative
                let glyphOriginX = 0;
                if (
                    this.textRunEditor.selectedGlyphIndex >= 0 &&
                    this.textRunEditor.selectedGlyphIndex <
                        this.textRunEditor.shapedGlyphs.length
                ) {
                    // Accumulate advance widths up to selected glyph
                    for (
                        let i = 0;
                        i < this.textRunEditor.selectedGlyphIndex;
                        i++
                    ) {
                        glyphOriginX +=
                            this.textRunEditor.shapedGlyphs[i].ax || 0;
                    }
                    // Add the selected glyph's offset
                    const glyph =
                        this.textRunEditor.shapedGlyphs[
                            this.textRunEditor.selectedGlyphIndex
                        ];
                    glyphOriginX += glyph.dx || 0;
                }
                this.ctx.save();
                // Use screen space for labels
                this.ctx.resetTransform();
                const labelColor = isDarkTheme ? '#FFFFFF' : '#000000';
                this.ctx.fillStyle = labelColor;
                this.ctx.font = '14px system-ui, -apple-system, sans-serif';
                const labelPadding = 6;
                // Y-coordinate label on left edge
                this.ctx.textBaseline = 'bottom';
                this.ctx.textAlign = 'left';
                const yLabel = `y=${Math.round(mouseFontY)}`;
                this.ctx.fillText(
                    yLabel,
                    overlayLeft + labelPadding,
                    this.glyphCanvas.mouseCanvasY - labelPadding
                );
                // X-coordinate label at top (relative to glyph origin)
                this.ctx.textBaseline = 'top';
                this.ctx.textAlign = 'left';
                const relativeX = mouseFontX - glyphOriginX;
                const xLabel = `x=${Math.round(relativeX)}`;
                this.ctx.fillText(
                    xLabel,
                    this.glyphCanvas.mouseCanvasX + labelPadding,
                    overlayTop + labelPadding
                );
                this.ctx.restore();
            }
        }
        this.ctx.restore();
    }
    /**
     * Draw canvas plugins above the outline editor.
     * Calls the draw_above() method of each loaded plugin.
     */
    drawCanvasPluginsAbove() {
        this._drawCanvasPlugins('above');
    }
    /**
     * Draw canvas plugins below the outline editor.
     * Calls the draw_below() method of each loaded plugin.
     */
    drawCanvasPluginsBelow() {
        this._drawCanvasPlugins('below');
    }
    /**
     * Internal method to draw canvas plugins at a specific position.
     */
    private _drawCanvasPlugins(position: 'above' | 'below') {
        // Only draw plugins when we have an active outline editor with drawing data
        if (
            !this.glyphCanvas.outlineEditor.drawingData ||
            !window.canvasPluginManager ||
            !window.canvasPluginManager.isLoaded()
        )
            return;
        // Get the current glyph position and name
        const pos = this.getSelectedGlyphWorldPosition();
        if (!pos) return;
        // Get glyph name from glyphNameBuffer (current shaped output)
        // instead of looking up GID in font manager (which uses full font glyph order)
        const glyphName = this.textRunEditor.glyphNameBuffer[pos.index] || '';
        // Get the current drawing data
        const drawingData =
            this.glyphCanvas.outlineEditor.getCurrentDrawingDataFromStack();
        if (!drawingData) return;
        // Save context and translate to glyph position
        this.ctx.save();
        this.ctx.translate(pos.x, pos.y);
        // Apply accumulated component transform if editing a component
        const transform =
            this.glyphCanvas.outlineEditor.getAccumulatedTransform();
        if (this.glyphCanvas.outlineEditor.isEditingComponent())
            this.applyAffineTransform(transform);
        // Call plugins (the actual drawing is synchronous, just the wrapper returns a promise)
        // We catch errors but don't wait for the promise - restore context immediately
        const pluginMethod =
            position === 'above'
                ? window.canvasPluginManager.drawPluginsAbove.bind(
                      window.canvasPluginManager
                  )
                : window.canvasPluginManager.drawPluginsBelow.bind(
                      window.canvasPluginManager
                  );
        pluginMethod(
            drawingData,
            glyphName,
            this.ctx,
            this.viewportManager
        ).catch((error: any) => {
            console.error(
                `[Renderer] Error drawing canvas plugins (${position}):`,
                error
            );
        });
        // Restore context immediately after calling plugins (synchronous)
        this.ctx.restore();
    }
    private isExactOriginSnapReturn(
        snapVisualizationState: {
            snapTarget: {
                xSource: { source: string } | null;
                ySource: { source: string } | null;
                snappedX: number;
                snappedY: number;
            } | null;
            naturalPos: { x: number; y: number } | null;
            originPos: { x: number; y: number } | null;
        } | null
    ): boolean {
        const snapTarget = snapVisualizationState?.snapTarget;
        const originPos = snapVisualizationState?.originPos;
        if (!snapTarget || !originPos) return false;
        return (
            snapTarget.snappedX === originPos.x &&
            snapTarget.snappedY === originPos.y &&
            (snapTarget.xSource?.source === 'origin' ||
                snapTarget.ySource?.source === 'origin')
        );
    }
    /**
     * Red bullseye used for an open-contour close and for a drag that has
     * landed back on its own origin. Drawn at full opacity, outside the
     * faded snap-guide layer.
     */
    private drawCloseTargetMarker(
        x: number,
        y: number,
        active: boolean,
        invScale: number,
        color: string
    ): void {
        const targetRadius = 5 * invScale;
        const ringRadius = targetRadius * (active ? 2.75 : 2);
        this.ctx.save();
        this.ctx.strokeStyle = color;
        this.ctx.fillStyle = color;
        this.ctx.lineWidth = 1 * invScale;
        this.ctx.beginPath();
        this.ctx.arc(x, y, ringRadius, 0, Math.PI * 2);
        this.ctx.stroke();
        this.ctx.beginPath();
        this.ctx.moveTo(x - ringRadius, y);
        this.ctx.lineTo(x + ringRadius, y);
        this.ctx.moveTo(x, y - ringRadius);
        this.ctx.lineTo(x, y + ringRadius);
        this.ctx.stroke();
        if (active) {
            this.ctx.beginPath();
            this.ctx.arc(x, y, targetRadius, 0, Math.PI * 2);
            this.ctx.fill();
        }
        this.ctx.restore();
    }
    /**
     * Draw snap visualization:
     * - Neighboring glyph snap nodes as faint dots
     * - Highlight the snap source node and draw a faint line to it
     */
    drawSnapVisualization() {
        // Only render when editing mode is active and we have a selected glyph
        if (
            !this.glyphCanvas.outlineEditor.active ||
            !this.glyphCanvas.outlineEditor.drawingData
        )
            return;
        const pos = this.getSelectedGlyphWorldPosition();
        if (!pos) return;
        const colors = this.getOutlineEditorColors();
        const invScale = this.chromeInvScale();
        this.ctx.save();
        this.ctx.translate(pos.x, pos.y);
        const snapVisualizationState =
            this.glyphCanvas.outlineEditor.getSnapVisualizationState();
        const closeTargets = snapVisualizationState?.closeTargets || [];
        const exactOriginReturn = this.isExactOriginSnapReturn(
            snapVisualizationState
        );
        const highlightLineColor = exactOriginReturn
            ? colors.CLOSE_TARGET
            : colors.SNAP_HIGHLIGHT_LINE;
        const highlightNodeColor = exactOriginReturn
            ? colors.CLOSE_TARGET
            : colors.SNAP_HIGHLIGHT_NODE;
        const isCloseTargetSnap = (snappedX: number, snappedY: number) =>
            closeTargets.some(
                (target) => target.x === snappedX && target.y === snappedY
            );
        this.ctx.save();
        this.ctx.globalAlpha *=
            APP_SETTINGS.OUTLINE_EDITOR.SNAP_VISUALIZATION_OPACITY;
        // ---- Neighboring glyph snap nodes ----
        {
            const candidates = snapVisualizationState?.debugCandidates || [];
            if (candidates.length > 0) {
                const dotRadius = 3 * invScale;
                this.ctx.save();
                this.ctx.fillStyle = colors.SNAP_DEBUG_NODE;
                this.ctx.strokeStyle = exactOriginReturn
                    ? colors.CLOSE_TARGET
                    : colors.SNAP_HIGHLIGHT_NODE;
                this.ctx.lineWidth = 1 * invScale;
                for (const c of candidates) {
                    if (c.source === 'origin') {
                        if (exactOriginReturn) continue;
                        const originRadius = dotRadius * 1.75;
                        this.ctx.beginPath();
                        this.ctx.arc(c.x, c.y, originRadius, 0, Math.PI * 2);
                        this.ctx.stroke();
                        this.ctx.beginPath();
                        this.ctx.moveTo(c.x - originRadius, c.y);
                        this.ctx.lineTo(c.x + originRadius, c.y);
                        this.ctx.moveTo(c.x, c.y - originRadius);
                        this.ctx.lineTo(c.x, c.y + originRadius);
                        this.ctx.stroke();
                    } else {
                        this.ctx.beginPath();
                        this.ctx.arc(c.x, c.y, dotRadius, 0, Math.PI * 2);
                        this.ctx.fill();
                    }
                }
                this.ctx.restore();
            }
        }
        // ---- Snap highlight: one guide per active snap axis ----
        // xSource and ySource may be different nodes (independent axis snaps)
        // or the same node (exact XY point snap). Draw a guide for each.
        const snapTarget = snapVisualizationState?.snapTarget || null;
        const naturalPos = snapVisualizationState?.naturalPos || null;
        if (
            snapTarget &&
            naturalPos &&
            !exactOriginReturn &&
            !isCloseTargetSnap(snapTarget.snappedX, snapTarget.snappedY)
        ) {
            const highlightRadius = 5 * invScale;
            const highlightRingRadius = highlightRadius * 2;
            const lineWidth = 1 * invScale;
            const { xSource, ySource, snappedX, snappedY } = snapTarget;
            const drawSnapLineAndMarker = (
                lineStartX: number,
                lineStartY: number,
                lineEndX: number,
                lineEndY: number,
                targetX: number,
                targetY: number
            ) => {
                this.ctx.save();
                this.ctx.strokeStyle = highlightLineColor;
                this.ctx.fillStyle = highlightNodeColor;
                this.ctx.lineWidth = lineWidth;
                if (lineStartX !== lineEndX || lineStartY !== lineEndY) {
                    this.ctx.beginPath();
                    this.ctx.moveTo(lineStartX, lineStartY);
                    this.ctx.lineTo(lineEndX, lineEndY);
                    this.ctx.stroke();
                }
                this.ctx.beginPath();
                this.ctx.arc(targetX, targetY, highlightRadius, 0, Math.PI * 2);
                this.ctx.fill();
                this.ctx.beginPath();
                this.ctx.arc(
                    targetX,
                    targetY,
                    highlightRingRadius,
                    0,
                    Math.PI * 2
                );
                this.ctx.stroke();
                this.ctx.restore();
            };
            const drawGuide = (source: NonNullable<typeof xSource>) => {
                if (source.source === 'metric' || source.source === 'edge') {
                    drawSnapLineAndMarker(
                        naturalPos.x,
                        naturalPos.y,
                        snappedX,
                        snappedY,
                        snappedX,
                        snappedY
                    );
                } else {
                    drawSnapLineAndMarker(
                        snappedX,
                        snappedY,
                        source.x,
                        source.y,
                        source.x,
                        source.y
                    );
                }
            };
            // When both axes snap to the same object, draw one guide.
            // When they snap to different objects, draw one guide per axis.
            if (xSource && ySource && xSource === ySource) drawGuide(xSource);
            else {
                if (xSource) drawGuide(xSource);
                if (ySource) drawGuide(ySource);
            }
            // Extra origin guide for the combined (originX, metricY) case:
            // when a metric snap locked both axes (snapped to originX on X and
            // metricY on Y), also draw a line from the snapped position back to
            // the original node position so the user can see how far they've
            // moved vertically from the origin.
            const originPos = snapVisualizationState?.originPos || null;
            const isLineSnapXY =
                xSource &&
                ySource &&
                xSource === ySource &&
                (xSource.source === 'metric' || xSource.source === 'edge');
            if (
                isLineSnapXY &&
                originPos &&
                (originPos.x !== snappedX || originPos.y !== snappedY)
            ) {
                drawSnapLineAndMarker(
                    snappedX,
                    snappedY,
                    originPos.x,
                    originPos.y,
                    originPos.x,
                    originPos.y
                );
            }
        }
        this.ctx.restore();
        if (closeTargets.length > 0) {
            for (const target of closeTargets) {
                this.drawCloseTargetMarker(
                    target.x,
                    target.y,
                    target.active,
                    invScale,
                    colors.CLOSE_TARGET
                );
            }
        }
        const originPos = snapVisualizationState?.originPos || null;
        if (exactOriginReturn && originPos) {
            this.drawCloseTargetMarker(
                originPos.x,
                originPos.y,
                true,
                invScale,
                colors.CLOSE_TARGET
            );
        }
        this.ctx.restore();
    }
    /**
     * Intersections of a glyph-space line with the outlines currently drawn
     * by the outline editor, including nested component transforms.
     */
    intersectEditedOutlinesOnLine(
        p1: { x: number; y: number },
        p2: { x: number; y: number }
    ): Array<{ x: number; y: number; t: number }> {
        const editor = this.glyphCanvas.outlineEditor;
        const currentDrawingData = editor.getCurrentDrawingDataFromStack();
        if (!currentDrawingData?.shapes) return [];
        return Drawing.intersectPathsWithLine(
            flattenShapesToPaths(
                currentDrawingData.shapes,
                editor.getAccumulatedTransform()
            ),
            p1,
            p2
        );
    }
    drawMeasurementIntersections() {
        // Only draw when the measurement key is pressed, in editing mode, and we have drawing data
        if (
            !this.glyphCanvas.measurementTool.shouldDrawVisuals() ||
            !this.glyphCanvas.outlineEditor.drawingData
        )
            return;
        // Get the selected glyph's position
        const pos = this.getSelectedGlyphWorldPosition();
        if (!pos) return;
        let horizontalIntersections: Array<{
            x: number;
            y: number;
            t: number;
        }> = [];
        let verticalIntersections: Array<{ x: number; y: number; t: number }> =
            [];
        if (this.glyphCanvas.measurementTool.isDragging) {
            const origin = this.glyphCanvas.toGlyphLocal(
                this.glyphCanvas.measurementTool.originX,
                this.glyphCanvas.measurementTool.originY
            );
            const current = this.glyphCanvas.toGlyphLocal(
                this.glyphCanvas.mouseX,
                this.glyphCanvas.mouseY
            );
            horizontalIntersections = this.intersectEditedOutlinesOnLine(
                { x: origin.glyphX, y: origin.glyphY },
                { x: current.glyphX, y: current.glyphY }
            );
        } else {
            const { glyphX, glyphY } = this.glyphCanvas.toGlyphLocal(
                this.glyphCanvas.mouseX,
                this.glyphCanvas.mouseY
            );
            const largeDistance = 100000;
            horizontalIntersections = this.intersectEditedOutlinesOnLine(
                { x: -largeDistance, y: glyphY },
                { x: largeDistance, y: glyphY }
            );
            verticalIntersections = this.intersectEditedOutlinesOnLine(
                { x: glyphX, y: -largeDistance },
                { x: glyphX, y: largeDistance }
            );
        }
        // Get color from settings
        const colors = this.getOutlineEditorColors();
        this.ctx.fillStyle = colors.MEASUREMENT_TOOL_DOT;
        // Calculate dot radius in font units (inverse of scale to keep constant screen size)
        const dotRadius = 5 * this.chromeInvScale();
        const transformToWorld = (point: { x: number; y: number }) => ({
            x: point.x + pos.x,
            y: point.y + pos.y
        });
        // Draw measurement lines and dots first, then labels on top
        this.ctx.strokeStyle = colors.MEASUREMENT_TOOL_LINE;
        this.ctx.lineWidth = 2 * this.chromeInvScale();
        // Collect label data to draw later (on top)
        const labelsToRender: Array<{
            x: number;
            y: number;
            distance: number;
            orientation: 'horizontal' | 'vertical';
        }> = [];
        // Only draw over inked areas (even-indexed segments), skip counters (odd-indexed segments)
        const drawSegments = (
            intersections: { x: number; y: number }[],
            orientation: 'horizontal' | 'vertical',
            measureDistance: (
                p1: { x: number; y: number },
                p2: { x: number; y: number }
            ) => number
        ) => {
            for (let i = 0; i < intersections.length - 1; i += 2) {
                const p1 = transformToWorld(intersections[i]);
                const p2 = transformToWorld(intersections[i + 1]);
                this.ctx.beginPath();
                this.ctx.moveTo(p1.x, p1.y);
                this.ctx.lineTo(p2.x, p2.y);
                this.ctx.stroke();
                labelsToRender.push({
                    x: (p1.x + p2.x) / 2,
                    y: (p1.y + p2.y) / 2,
                    distance: measureDistance(p1, p2),
                    orientation
                });
            }
        };
        if (
            this.glyphCanvas.measurementTool.isDragging &&
            horizontalIntersections.length > 0
        ) {
            drawSegments(horizontalIntersections, 'horizontal', (p1, p2) =>
                Math.hypot(p2.x - p1.x, p2.y - p1.y)
            );
        } else {
            drawSegments(horizontalIntersections, 'horizontal', (p1, p2) =>
                Math.abs(p2.x - p1.x)
            );
            drawSegments(verticalIntersections, 'vertical', (p1, p2) =>
                Math.abs(p2.y - p1.y)
            );
        }
        // Draw intersection dots in world coordinates
        this.ctx.fillStyle = colors.MEASUREMENT_TOOL_DOT;
        for (const list of [horizontalIntersections, verticalIntersections]) {
            for (const intersection of list) {
                const worldPos = transformToWorld(intersection);
                this.ctx.beginPath();
                this.ctx.arc(worldPos.x, worldPos.y, dotRadius, 0, Math.PI * 2);
                this.ctx.fill();
            }
        }
        // Draw labels on top of everything
        for (const label of labelsToRender) {
            this.drawMeasurementLabel(
                label.x,
                label.y,
                label.distance,
                label.orientation
            );
        }
    }
    /**
     * Draw a measurement label at the specified position
     */
    private drawMeasurementLabel(
        x: number,
        y: number,
        distance: number,
        orientation: 'horizontal' | 'vertical',
        placeBelow: boolean = false
    ) {
        const colors = this.getOutlineEditorColors();
        // Format distance to 1 decimal place
        const distanceText = distance.toFixed(1);
        // Font size in world units (to maintain constant screen size)
        const invScale = this.chromeInvScale();
        const fontSize = 12 * invScale;
        this.ctx.save();
        // Translate to world position and flip Y to make text readable
        this.ctx.translate(x, y);
        this.ctx.scale(1, -1);
        const labelFontSize = fontSize * 0.83;
        this.ctx.font = `${labelFontSize}px 'Inter UI', sans-serif`;
        this.ctx.textAlign = 'center';
        this.ctx.textBaseline = 'middle';
        // Measure text dimensions
        const metrics = this.ctx.measureText(distanceText);
        const textWidth = metrics.width;
        const textHeight = labelFontSize * 1.2;
        // Calculate background padding
        const padding = 4 * invScale;
        const bgWidth = textWidth + padding * 2;
        const bgHeight = textHeight + padding;
        // Offset label position based on orientation
        let offsetX = 0;
        let offsetY = 0;
        if (orientation === 'horizontal') {
            // Place label above or below the line based on placeBelow parameter
            if (placeBelow) offsetY = bgHeight / 2 + 8 * invScale;
            else offsetY = -bgHeight / 2 - 8 * invScale;
        } else {
            // Place label slightly to the right of the line
            offsetX = bgWidth / 2 + 8 * invScale;
        }
        // Draw background rectangle
        this.ctx.fillStyle = colors.MEASUREMENT_TOOL_LABEL_BG;
        this.ctx.fillRect(
            offsetX - bgWidth / 2,
            offsetY - bgHeight / 2,
            bgWidth,
            bgHeight
        );
        // Draw text
        this.ctx.fillStyle = colors.MEASUREMENT_TOOL_LABEL_TEXT;
        this.ctx.fillText(distanceText, offsetX, offsetY);
        this.ctx.restore();
    }
    buildPathFromNodes(
        nodes: Babelfont.Node[],
        closed = true,
        pathTarget?: Path2D
    ) {
        // Build a canvas path from a nodes array
        // pathTarget: if provided (Path2D object), draws to it; otherwise draws to this.ctx
        // Returns the startIdx for use in drawing direction arrows
        if (!nodes || nodes.length === 0) return -1;
        // Use the provided path target or default to canvas context
        const target = pathTarget || this.ctx;
        const startIdx = this.getPathStartIndex(nodes);
        const { x: startX, y: startY } = nodes[startIdx];
        target.moveTo(startX, startY);
        // Draw contour by looking ahead for control points
        const getNodeIndex = (offset: number): number | null => {
            const logicalIndex = startIdx + offset;
            if (closed) {
                return (
                    ((logicalIndex % nodes.length) + nodes.length) %
                    nodes.length
                );
            }
            return logicalIndex < nodes.length ? logicalIndex : null;
        };
        let i = 0;
        while (i < nodes.length) {
            const idx = getNodeIndex(i);
            const nextIdx = getNodeIndex(i + 1);
            const next2Idx = getNodeIndex(i + 2);
            const next3Idx = getNodeIndex(i + 3);
            if (idx === null || nextIdx === null) break;
            const { nodetype: type } = nodes[idx];
            const {
                x: next1X,
                y: next1Y,
                nodetype: next1Type
            } = nodes[nextIdx];
            // Check if we're at an on-curve point
            if (type !== 'OffCurve') {
                // We're at an on-curve point, look ahead for next segment
                if (next1Type === 'OffCurve') {
                    if (next2Idx === null) break;
                    // Next is off-curve - check if cubic (two consecutive off-curve)
                    const {
                        x: next2X,
                        y: next2Y,
                        nodetype: next2Type
                    } = nodes[next2Idx];
                    if (next2Type === 'OffCurve') {
                        if (next3Idx === null) break;
                        const { x: next3X, y: next3Y } = nodes[next3Idx];
                        // Cubic bezier: two off-curve control points + on-curve endpoint
                        target.bezierCurveTo(
                            next1X,
                            next1Y,
                            next2X,
                            next2Y,
                            next3X,
                            next3Y
                        );
                        i += 3; // Skip the two control points and endpoint
                    } else {
                        // Single off-curve - shouldn't happen with cubic, just draw line
                        target.lineTo(next2X, next2Y);
                        i += 2;
                    }
                } else if (next1Type !== 'Move') {
                    // Next is on-curve - draw line
                    target.lineTo(next1X, next1Y);
                    i++;
                } else {
                    // Skip quadratic
                    i++;
                }
            } else {
                // Skip off-curve or quadratic points (should be handled by looking ahead)
                i++;
            }
        }
        return startIdx;
    }
    private appendPreviewSegmentToPath(
        target: CanvasPath | Path2D,
        segment:
            | {
                  type: 'line' | 'quadratic' | 'cubic';
                  points: Array<{ x: number; y: number }>;
              }
            | {
                  type: 'line' | 'quadratic' | 'cubic';
                  points: Array<{ x: number; y: number }>;
              }
    ): void {
        if (segment.type === 'line') {
            target.lineTo(segment.points[1].x, segment.points[1].y);
            return;
        }
        if (segment.type === 'quadratic') {
            target.quadraticCurveTo(
                segment.points[1].x,
                segment.points[1].y,
                segment.points[2].x,
                segment.points[2].y
            );
            return;
        }
        target.bezierCurveTo(
            segment.points[1].x,
            segment.points[1].y,
            segment.points[2].x,
            segment.points[2].y,
            segment.points[3].x,
            segment.points[3].y
        );
    }
    private getPathStartIndex(nodes: Babelfont.Node[]): number {
        let startIdx = 0;
        let foundMove = false;
        for (let i = 0; i < nodes.length; i++) {
            const { nodetype: type } = nodes[i];
            if (type === 'Move') {
                startIdx = i;
                foundMove = true;
                break;
            }
        }
        if (foundMove) return startIdx;
        for (let i = 0; i < nodes.length; i++) {
            const { nodetype: type } = nodes[i];
            if (type === 'Curve' || type === 'QCurve' || type === 'Line') {
                startIdx = i;
                break;
            }
        }
        return startIdx;
    }
    /**
     * The handle that drags the kerning of the pair at the caret. Like the
     * sidebearing handles it keeps a constant screen size and stays inside
     * the visible canvas; the glyph canvas places it.
     */
    private drawTextModeKerningHandle(): void {
        const handle = this.glyphCanvas.getTextModeKerningHandle?.();
        if (!handle) return;
        const invScale = this.chromeInvScale();
        const isDragging = this.glyphCanvas.textModeKerningHandleDrag !== null;
        const isHovered =
            isDragging || this.glyphCanvas.textModeKerningHandleHovered;
        // Same colours as the kerning overlay: green for positive, red for
        // negative values, neutral without kerning.
        const palette = this.getActiveThemePalette();
        const accent =
            handle.value > 0
                ? palette.accentGreen
                : handle.value < 0
                  ? palette.accentRed
                  : palette.textSecondary;
        const fillAlpha =
            APP_SETTINGS.OUTLINE_EDITOR.SIDEBEARING_HANDLE_FILL_ALPHA;
        const fillColor = isDragging
            ? accent
            : isHovered
              ? withColorAlpha(accent, fillAlpha)
              : `rgba(255, 255, 255, ${fillAlpha})`;
        const radius =
            6 * invScale * outlineChromeStateScale(isDragging, isHovered);
        this.ctx.save();
        this.ctx.translate(handle.x, handle.y);
        this.paintOutlineChrome(
            'circle',
            radius,
            accent,
            fillColor,
            APP_SETTINGS.OUTLINE_EDITOR.NODE_CHROME_STROKE_WIDTH * invScale
        );
        this.ctx.restore();
    }
    /**
     * Paragraph column width handles sit slightly above each paragraph and
     * slide down inside the visible viewport margin frame.
     */
    private drawParagraphWidthHandles(): void {
        const handles = this.glyphCanvas.getVisibleParagraphWidthHandles?.();
        if (!handles || handles.length === 0) return;
        const chromeOpacity = this.glyphCanvas.previewChromeOpacity ?? 1;
        if (chromeOpacity <= 0) return;

        this.paintParagraphWidthHandles(
            handles,
            this.chromeInvScale(),
            this.glyphCanvas.paragraphWidthHandleHovered,
            this.glyphCanvas.paragraphWidthHandleDrag,
            chromeOpacity
        );
    }
    private paintParagraphWidthHandles(
        handles: VisibleParagraphWidthHandle[],
        invScale: number,
        hovered: {
            paragraphIndex: number;
            side: ParagraphWidthHandleSide;
        } | null,
        drag: {
            paragraphIndex: number;
            side: ParagraphWidthHandleSide;
        } | null,
        chromeOpacity: number
    ): void {
        const palette = this.getActiveThemePalette();
        const isAnyActive = drag !== null || hovered !== null;
        const isExplicit = this.textRunEditor.paragraphWidth !== null;
        const baseAccent =
            isAnyActive || isExplicit
                ? palette.accentCyan
                : palette.textSecondary;
        const fillAlpha =
            APP_SETTINGS.OUTLINE_EDITOR.SIDEBEARING_HANDLE_FILL_ALPHA;
        const strokeWidth =
            APP_SETTINGS.OUTLINE_EDITOR.NODE_CHROME_STROKE_WIDTH * invScale;

        this.ctx.save();
        if (chromeOpacity < 1) {
            this.ctx.globalAlpha *= chromeOpacity;
        }

        // Draw subtle dashed vertical column boundaries while hovering or
        // dragging either paragraph width handle so both edges stay visible.
        if (isAnyActive) {
            this.ctx.save();
            this.ctx.strokeStyle = withColorAlpha(palette.accentCyan, 0.45);
            this.ctx.lineWidth = 1 * invScale;
            this.ctx.setLineDash([4 * invScale, 4 * invScale]);
            this.ctx.beginPath();
            for (let i = 0; i < handles.length; i++) {
                const handle = handles[i];
                this.ctx.moveTo(handle.x, handle.y);
                this.ctx.lineTo(handle.x, handle.bottomFontY);
            }
            this.ctx.stroke();
            this.ctx.restore();
        }

        for (let i = 0; i < handles.length; i++) {
            const handle = handles[i];
            const isDraggingThis =
                drag !== null &&
                drag.paragraphIndex === handle.paragraphIndex &&
                drag.side === handle.side;
            const isHoveredThis =
                isDraggingThis ||
                (hovered !== null &&
                    hovered.paragraphIndex === handle.paragraphIndex &&
                    hovered.side === handle.side);
            const accent =
                isDraggingThis || isHoveredThis
                    ? palette.accentCyan
                    : baseAccent;
            const fillColor = isDraggingThis
                ? accent
                : isHoveredThis
                  ? withColorAlpha(accent, fillAlpha)
                  : `rgba(255, 255, 255, ${fillAlpha})`;
            const radius =
                6 *
                invScale *
                outlineChromeStateScale(isDraggingThis, isHoveredThis);
            this.ctx.save();
            this.ctx.translate(handle.x, handle.y);
            this.paintOutlineChrome(
                'circle',
                radius,
                accent,
                fillColor,
                strokeWidth
            );
            this.ctx.restore();
        }

        this.ctx.restore();
    }
    drawCursor() {
        // Draw the text cursor at the current position
        // Don't draw cursor if not visible, in glyph edit mode, in preview mode, or when measurement tool is active in text mode
        if (
            !this.glyphCanvas.cursorVisible ||
            this.glyphCanvas.outlineEditor.active ||
            this.glyphCanvas.outlineEditor.isPreviewMode ||
            this.glyphCanvas.measurementTool.shouldDrawTextModeMeasurements()
        )
            return;
        const invScale = this.chromeInvScale();
        // Draw cursor line - dimmed when not focused, bright when focused
        const opacity = this.glyphCanvas.isFocused ? 0.8 : 0.3;
        // Use dark cursor for light theme, white cursor for dark theme
        const isLightTheme = !this.isDarkTheme();
        const cursorColor = isLightTheme
            ? `rgba(0, 0, 0, ${opacity})`
            : `rgba(255, 255, 255, ${opacity})`;
        const cursorX =
            this.glyphCanvas.featureChangeAnimator?.getInterpolatedAnchorFontX() ??
            this.textRunEditor.cursorX;
        this.ctx.strokeStyle = cursorColor;
        this.ctx.lineWidth = 2 * invScale;
        this.ctx.beginPath();
        this.ctx.moveTo(cursorX, (this.textRunEditor.cursorY || 0) + 1000);
        this.ctx.lineTo(cursorX, (this.textRunEditor.cursorY || 0) - 300);
        this.ctx.stroke();
    }
    /**
     * Draw shaped glyphs with stack preview for selected glyph
     */
    drawShapedGlyphsWithStackPreview() {
        const colors = this.getOutlineEditorColors();
        this.forEachShapedGlyph(({ glyphIndex, glyphId, xAdvance, x, y }) => {
            const cached = this.textRunEditor.getCachedHbGlyphOutline(glyphId);
            const glyphData = cached ? cached.pathData : null;
            const pathBounds = cached ? cached.bounds : null;
            this.pushShapedGlyphBounds(glyphIndex, x, y, xAdvance, pathBounds);
            // For selected glyph, draw stack preview instead
            if (glyphIndex === this.textRunEditor.selectedGlyphIndex) {
                this.drawStackPreview();
                return;
            }
            // Draw other glyphs normally with HarfBuzz
            this.ctx.fillStyle = colors.GLYPH_INACTIVE_IN_EDITOR;
            const placeholderName =
                this.textRunEditor.glyphNameBuffer[glyphIndex];
            if (glyphData || placeholderName) {
                this.ctx.save();
                this.ctx.translate(x, y);
                const path =
                    cached?.path2D ??
                    (glyphData && typeof Path2D !== 'undefined'
                        ? new Path2D(glyphData)
                        : null);
                if (path) this.ctx.fill(path);
                if (placeholderName) {
                    this.drawPlaceholderOverlay(
                        placeholderName,
                        'rest',
                        'text',
                        false,
                        true
                    );
                }
                this.ctx.restore();
            }
        });
    }
    drawSelection() {
        // Draw selection highlight
        if (
            !this.textRunEditor.hasSelection() ||
            !this.textRunEditor.clusterMap ||
            this.textRunEditor.clusterMap.length === 0
        )
            return;
        // Don't draw selection background when in edit mode (outline editor active)
        // Selection state is preserved, but background is hidden until we exit edit mode
        if (this.glyphCanvas.outlineEditor.active) return;
        const range = this.textRunEditor.getSelectionRange();
        const selectionFill = 'rgba(100, 150, 255, 0.3)';
        const isEditorViewFocused = isViewFocused('view-editor');
        // Draw selection highlight for each cluster in range
        this.ctx.fillStyle = isEditorViewFocused
            ? selectionFill
            : desaturateColor(selectionFill);
        for (const cluster of this.textRunEditor.clusterMap) {
            // Check if this cluster overlaps with selection
            const clusterStart = cluster.start;
            const clusterEnd = cluster.end;
            // Skip if cluster is completely outside selection
            if (clusterEnd <= range.start || clusterStart >= range.end)
                continue;
            // Calculate which part of the cluster is selected
            // Use the actual overlap, not interpolated positions
            const selStart = Math.max(range.start, clusterStart);
            const selEnd = Math.min(range.end, clusterEnd);
            // Calculate visual position and width for selected portion
            const clusterLen = clusterEnd - clusterStart;
            const isPartialMultiChar =
                !(selStart === clusterStart && selEnd === clusterEnd) &&
                clusterLen > 1;
            let highlightX: number;
            let highlightWidth: number;
            if (!isPartialMultiChar) {
                highlightX = cluster.x;
                highlightWidth = cluster.width;
            } else {
                const startProgress = (selStart - clusterStart) / clusterLen;
                const endProgress = (selEnd - clusterStart) / clusterLen;
                highlightWidth = cluster.width * (endProgress - startProgress);
                highlightX = cluster.isRTL
                    ? cluster.x + cluster.width * (1 - endProgress)
                    : cluster.x + cluster.width * startProgress;
            }
            // Draw highlight rectangle
            this.ctx.fillRect(
                highlightX,
                (cluster.y ?? 0) - 300,
                highlightWidth,
                1300
            );
        }
    }
    /**
     * Draw measurement tool for text mode
     * Shows horizontal line at mouse Y position with distance measurements from glyph edges to outline intersections
     */
    drawTextModeMeasurements() {
        // Only draw when the measurement key is pressed, in text mode, and we have a font
        if (!this.glyphCanvas.measurementKeyPressed) return;
        if (!this.glyphCanvas.measurementTool.shouldDrawTextModeMeasurements())
            return;
        if (
            this.glyphCanvas.outlineEditor.active ||
            !this.textRunEditor.shapedGlyphs ||
            this.textRunEditor.shapedGlyphs.length === 0 ||
            !window.currentFontModel
        )
            return;
        const isDarkTheme = this.isDarkTheme();
        const colors = this.getOutlineEditorColors(isDarkTheme);
        // Get mouse position in font space (using mouseX/mouseY which are in screen pixels)
        const { x: mouseGlyphX, y: mouseGlyphY } =
            this.viewportManager.getFontSpaceCoordinates(
                this.glyphCanvas.mouseX,
                this.glyphCanvas.mouseY
            );
        // Draw horizontal line across entire viewport at mouse Y position
        // Style it like the edit mode crosshair (solid line, 1px canvas width)
        this.ctx.save();
        this.ctx.strokeStyle = colors.MEASUREMENT_TOOL_CROSSHAIR;
        this.ctx.lineWidth = 1;
        // Get viewport bounds in font space
        const viewportLeft =
            -this.viewportManager.panX / this.viewportManager.scale;
        const viewportRight =
            (this.canvas.width - this.viewportManager.panX) /
            this.viewportManager.scale;
        this.ctx.beginPath();
        this.ctx.moveTo(viewportLeft, mouseGlyphY);
        this.ctx.lineTo(viewportRight, mouseGlyphY);
        this.ctx.stroke();
        this.ctx.restore();
        // Draw y-coordinate label on left viewport edge (in screen space to avoid y-flip)
        this.ctx.save();
        this.ctx.resetTransform();
        this.ctx.fillStyle = isDarkTheme ? '#FFFFFF' : '#000000';
        this.ctx.font = '14px system-ui, -apple-system, sans-serif';
        this.ctx.textBaseline = 'bottom';
        this.ctx.textAlign = 'left';
        const yLabel = `y=${Math.round(mouseGlyphY)}`;
        const labelPadding = 6;
        this.ctx.fillText(
            yLabel,
            labelPadding,
            this.glyphCanvas.mouseCanvasY - labelPadding
        );
        this.ctx.restore();
        // Get current station ID for drawing lookup
        const fontModel = window.currentFontModel;
        if (
            !fontModel ||
            !fontModel.stations ||
            fontModel.stations.length === 0
        )
            return;
        // In text mode, use selectedStationId from textRunEditor
        // In edit mode, get station from selected drawing
        let stationId = fontModel.stations[0].id;
        if (this.textRunEditor.selectedStationId) {
            // Text mode: use the station ID set by autoSelectMatchingStation
            stationId = this.textRunEditor.selectedStationId;
        } else if (this.glyphCanvas.outlineEditor.selectedDrawingId) {
            // Edit mode: find the station from the selected drawing
            const selectedDrawing = fontModel.glyphs
                .flatMap((g: any) => g.drawings || [])
                .find(
                    (l: any) =>
                        l.id ===
                        this.glyphCanvas.outlineEditor.selectedDrawingId
                );
            if (selectedDrawing && selectedDrawing.station)
                stationId = selectedDrawing.station.id;
        }
        // Process each glyph in the text line
        const invScale = this.chromeInvScale();
        // Track previous right label position for overlap detection
        let previousRightLabelEnd: number | null = null;
        this.textRunEditor.shapedGlyphs.forEach(
            (glyph: any, glyphIndex: number) => {
                const xAdvance = glyph.ax || 0;
                const pos = this.textRunEditor._getGlyphPosition(glyphIndex);
                const glyphX = pos.xPosition + (glyph.dx || 0);
                const glyphY = pos.yOffset;
                // Get glyph name from glyphNameBuffer (current shaped output)
                // instead of looking up GID in font manager (which uses full font glyph order)
                const glyphName =
                    this.textRunEditor.glyphNameBuffer[glyphIndex];
                if (!glyphName) return;
                const glyphWrapper = fontModel.findGlyph(glyphName);
                if (!glyphWrapper || !glyphWrapper.drawings || !stationId)
                    return;
                const drawing = glyphWrapper.drawings.find(
                    (l: any) => l.station && l.station.master === stationId
                );
                const actualDrawing = drawing || glyphWrapper.drawings[0];
                if (!actualDrawing) return;
                // Get the actual width from this drawing (not from shaped glyph which may be from a different station)
                const actualWidth = (actualDrawing as any).width || xAdvance;
                // Calculate measurement Y in glyph-local space
                const lineY = mouseGlyphY - glyphY;
                const sidebearings = (
                    actualDrawing as any
                ).getSidebearingsAtHeight(lineY);
                // Only draw if we have valid sidebearings (i.e., outline intersects the line)
                if (sidebearings !== null) {
                    const leftDistance = sidebearings.left;
                    const rightDistance = sidebearings.right;
                    const firstWorldX = leftDistance + glyphX;
                    const lastWorldX = actualWidth - rightDistance + glyphX;
                    const glyphLeftX = glyphX;
                    const glyphRightX = glyphX + actualWidth;
                    this.ctx.save();
                    // Draw dots at intersections
                    this.ctx.fillStyle = colors.MEASUREMENT_TOOL_LINE;
                    const dotRadius = 3 * invScale;
                    for (const dotX of [firstWorldX, lastWorldX]) {
                        this.ctx.beginPath();
                        this.ctx.arc(
                            dotX,
                            mouseGlyphY,
                            dotRadius,
                            0,
                            Math.PI * 2
                        );
                        this.ctx.fill();
                    }
                    // Draw measurement lines from glyph edges to intersections & vertical edge ticks
                    this.ctx.strokeStyle = colors.MEASUREMENT_TOOL_LINE;
                    this.ctx.lineWidth = invScale;
                    const halfTick = 10 * invScale;
                    this.ctx.beginPath();
                    this.ctx.moveTo(glyphLeftX, mouseGlyphY);
                    this.ctx.lineTo(firstWorldX, mouseGlyphY);
                    this.ctx.moveTo(lastWorldX, mouseGlyphY);
                    this.ctx.lineTo(glyphRightX, mouseGlyphY);
                    for (const edgeX of [glyphLeftX, glyphRightX]) {
                        this.ctx.moveTo(edgeX, mouseGlyphY - halfTick);
                        this.ctx.lineTo(edgeX, mouseGlyphY + halfTick);
                    }
                    this.ctx.stroke();
                    // Draw labels for the measurements
                    const fontSize = 12 * invScale;
                    const labelFontSize = fontSize * 0.83;
                    // Calculate label positions and check for overlap
                    const leftLabelX = (glyphLeftX + firstWorldX) / 2;
                    const rightLabelX = (lastWorldX + glyphRightX) / 2;
                    // Estimate label width (conservative estimate)
                    const estimatedLabelWidth =
                        leftDistance.toFixed(1).length * labelFontSize * 0.6 +
                        16 * invScale;
                    // Check if left label would overlap with previous right label
                    const leftLabelStart = leftLabelX - estimatedLabelWidth / 2;
                    const leftLabelPlaceBelow =
                        previousRightLabelEnd !== null &&
                        leftLabelStart < previousRightLabelEnd;
                    // Left label
                    this.drawMeasurementLabel(
                        leftLabelX,
                        mouseGlyphY,
                        leftDistance,
                        'horizontal',
                        leftLabelPlaceBelow
                    );
                    // Right label (always above)
                    this.drawMeasurementLabel(
                        rightLabelX,
                        mouseGlyphY,
                        rightDistance,
                        'horizontal',
                        false
                    );
                    // Update previous right label end position for next iteration
                    const rightLabelWidth =
                        rightDistance.toFixed(1).length * labelFontSize * 0.6 +
                        16 * invScale;
                    previousRightLabelEnd = rightLabelX + rightLabelWidth / 2;
                    this.ctx.restore();
                }
            }
        );
    }
    /**
     * Render stack preview mode showing component nesting layers
     */
    drawStackPreview(): void {
        const frame = this.getStackPreviewFrame(false);
        if (!frame) return;
        const {
            animator,
            drawingTree,
            basePosition: { baseX, baseY },
            easedProgress,
            diagonalAngleRad
        } = frame;
        // Draw debug bounds if enabled
        if (animator.config.debugDrawBounds && animator.debugBounds) {
            const bounds = animator.debugBounds;
            const invScale = this.chromeInvScale();
            this.ctx.save();
            this.ctx.strokeStyle = 'rgba(255, 0, 0, 0.8)';
            this.ctx.lineWidth = 2 * invScale;
            this.ctx.setLineDash([10 * invScale, 5 * invScale]);
            this.ctx.strokeRect(
                bounds.minX,
                bounds.minY,
                bounds.maxX - bounds.minX,
                bounds.maxY - bounds.minY
            );
            this.ctx.restore();
        }
        // Collect guide lines from ALL layers with outlines (not just max depth)
        interface PathOriginPair {
            topX: number;
            topY: number;
            baseX: number;
            baseY: number;
        }
        const guideLines: PathOriginPair[] = [];
        // Get path origins from ALL layers - only outline paths, not components
        drawingTree.forEach((node) => {
            // Skip layers without depth (base layer has no offset)
            if (node.depth === 0) return;
            const drawingData = node.componentDrawingData;
            if (!drawingData || !drawingData.shapes) return;
            drawingData.shapes.forEach((shape: any) => {
                if ('Component' in shape) return; // Only process paths, not components
                let nodes = getNodesFromShape(shape);
                if (nodes && nodes.length > 0) {
                    // Find first on-curve point (origin)
                    for (let i = 0; i < nodes.length; i++) {
                        const { x, y, nodetype: type } = nodes[i];
                        if (
                            type === 'Curve' ||
                            type === 'QCurve' ||
                            type === 'Line'
                        ) {
                            // Calculate diagonal offset for this depth using config angle
                            const offsetDistance =
                                node.depth *
                                this.glyphCanvas.stackPreviewAnimator.config
                                    .verticalSpacing *
                                easedProgress;
                            const diagXOffset =
                                offsetDistance * Math.cos(diagonalAngleRad);
                            const diagYOffset =
                                offsetDistance * Math.sin(diagonalAngleRad);
                            // Top position (with offset applied)
                            const topX =
                                node.transform[0] * x +
                                node.transform[2] * y +
                                node.transform[4] +
                                baseX +
                                diagXOffset;
                            const topY =
                                node.transform[1] * x +
                                node.transform[3] * y +
                                node.transform[5] +
                                baseY +
                                diagYOffset;
                            // Base position (without offset - subtract the diagonal offset)
                            const baseX_pos = topX - diagXOffset;
                            const baseY_pos = topY - diagYOffset;
                            guideLines.push({
                                topX,
                                topY,
                                baseX: baseX_pos,
                                baseY: baseY_pos
                            });
                            break;
                        }
                    }
                }
            });
        });
        if (guideLines.length > 0) {
            const invScale = this.chromeInvScale();
            const isDarkTheme = this.isDarkTheme();
            this.ctx.save();
            this.ctx.strokeStyle = isDarkTheme
                ? 'rgba(255, 255, 255, 0.3)'
                : 'rgba(0, 0, 0, 0.3)';
            this.ctx.lineWidth = 1 * invScale;
            this.ctx.setLineDash([5 * invScale, 5 * invScale]);
            for (const line of guideLines) {
                this.ctx.beginPath();
                this.ctx.moveTo(line.topX, line.topY);
                this.ctx.lineTo(line.baseX, line.baseY);
                this.ctx.stroke();
            }
            this.ctx.restore();
        }
        const activeHighlightDrawingTreeIndex =
            animator.hoveredDrawingTreeIndex ??
            animator.highlightedDrawingTreeIndex;
        const animationProgress = this.getStackPreviewAnimationProgress();
        const isSamePath = (pathA: number[], pathB: number[]): boolean => {
            if (pathA.length !== pathB.length) return false;
            for (let i = 0; i < pathA.length; i++) {
                if (pathA[i] !== pathB[i]) return false;
            }
            return true;
        };
        const getDrawingOpacity = (node: any): number => {
            // Entering stack preview: keep the origin layer fully visible and fade in all others.
            if (animator.isAnimating && !animator.isReversing) {
                const isOriginDrawing = isSamePath(
                    node.componentPath,
                    animator.highlightedComponentPath
                );
                return isOriginDrawing ? 1 : animationProgress;
            }
            // Exiting via double-click: keep only the exact target layer fully visible,
            // while all other layers fade out continuously.
            if (
                animator.isAnimating &&
                animator.isReversing &&
                animator.transitionTargetComponentPath
            ) {
                const isTargetDrawing = isSamePath(
                    node.componentPath,
                    animator.transitionTargetComponentPath
                );
                return isTargetDrawing ? 1 : animationProgress;
            }
            return 1;
        };
        const getDrawingOpacitySafe = (node: any): number => {
            const opacity = getDrawingOpacity(node);
            if (opacity < 0) return 0;
            if (opacity > 1) return 1;
            return opacity;
        };
        // Render all layers with animated diagonal offset (45° to top-right)
        drawingTree.forEach((node, drawingTreeIndex) => {
            const drawingOpacity = getDrawingOpacitySafe(node);
            if (drawingOpacity <= 0.001) return;
            this.ctx.save();
            this.ctx.globalAlpha *= drawingOpacity;
            // Translate to base glyph position
            this.ctx.translate(baseX, baseY);
            // Apply accumulated transform for this component instance
            this.applyAffineTransform(node.transform);
            // Apply animated diagonal offset using config angle
            const offsetDistance =
                node.depth *
                this.glyphCanvas.stackPreviewAnimator.config.verticalSpacing *
                easedProgress;
            const diagonalAngleRad =
                (this.glyphCanvas.stackPreviewAnimator.config
                    .diagonalOffsetAngle *
                    Math.PI) /
                180;
            const xOffset = offsetDistance * Math.cos(diagonalAngleRad);
            const yOffset = offsetDistance * Math.sin(diagonalAngleRad);
            this.ctx.translate(xOffset, yOffset);
            // Draw this component instance
            this.drawComponentInstance(node);
            if (
                activeHighlightDrawingTreeIndex !== null &&
                drawingTreeIndex === activeHighlightDrawingTreeIndex
            )
                this.drawStackPreviewDrawingHighlight(node);
            this.ctx.restore();
        });
    }
    private strokeDrawingOutlinesRecursively(
        drawingData: Babelfont.Layer
    ): void {
        if (!drawingData?.shapes) return;
        for (const shape of drawingData.shapes) {
            if ('reference' in shape) {
                const nestedDrawingData = (shape as any).layerData;
                if (!nestedDrawingData?.shapes) continue;
                const transform = normalizeAffineTransform(
                    (shape as any).transform
                );
                this.ctx.save();
                this.applyAffineTransform(transform);
                this.strokeDrawingOutlinesRecursively(nestedDrawingData);
                this.ctx.restore();
                continue;
            }
            if (this.buildClosedShapePath(shape) === null) continue;
            this.ctx.stroke();
        }
    }
    private drawStackPreviewDrawingHighlight(node: any): void {
        const isDarkTheme = this.isDarkTheme();
        const animator = this.glyphCanvas.stackPreviewAnimator;
        const highlightFade =
            animator.isAnimating && animator.isReversing
                ? this.getStackPreviewAnimationProgress()
                : 1;
        this.ctx.save();
        this.ctx.globalAlpha *= highlightFade;
        this.ctx.strokeStyle = isDarkTheme
            ? 'rgba(255, 255, 255, 0.14)'
            : 'rgba(0, 0, 0, 0.12)';
        this.ctx.lineWidth = 10 * this.chromeInvScale();
        this.ctx.lineJoin = 'round';
        this.ctx.lineCap = 'round';
        this.strokeDrawingOutlinesRecursively(node.componentDrawingData);
        this.ctx.restore();
    }
    drawStackPreviewHoverLabel(): void {
        const frame = this.getStackPreviewFrame();
        if (!frame) return;
        const {
            animator,
            drawingTree,
            basePosition,
            easedProgress,
            diagonalAngleRad
        } = frame;
        const hoveredDrawingTreeIndex = animator.hoveredDrawingTreeIndex;
        if (hoveredDrawingTreeIndex === null) return;
        const node = drawingTree[hoveredDrawingTreeIndex];
        if (!node) return;
        const offsetDistance =
            node.depth * animator.config.verticalSpacing * easedProgress;
        const localBounds = this.getDrawingLocalBounds(
            node.componentDrawingData
        );
        let labelX =
            basePosition.baseX +
            node.transform[4] +
            offsetDistance * Math.cos(diagonalAngleRad);
        let labelY =
            basePosition.baseY +
            node.transform[5] +
            offsetDistance * Math.sin(diagonalAngleRad) -
            100;
        if (localBounds) {
            const corners = [
                applyAffineToPoint(
                    node.transform,
                    localBounds.minX,
                    localBounds.minY
                ),
                applyAffineToPoint(
                    node.transform,
                    localBounds.maxX,
                    localBounds.minY
                ),
                applyAffineToPoint(
                    node.transform,
                    localBounds.minX,
                    localBounds.maxY
                ),
                applyAffineToPoint(
                    node.transform,
                    localBounds.maxX,
                    localBounds.maxY
                )
            ];
            const transformedMinX = Math.min(...corners.map((p) => p.x));
            const transformedMaxX = Math.max(...corners.map((p) => p.x));
            const transformedMinY = Math.min(...corners.map((p) => p.y));
            labelX =
                basePosition.baseX +
                (transformedMinX + transformedMaxX) / 2 +
                offsetDistance * Math.cos(diagonalAngleRad);
            labelY =
                basePosition.baseY +
                transformedMinY -
                100 +
                offsetDistance * Math.sin(diagonalAngleRad);
        }
        const labelText =
            node.glyphName || this.glyphCanvas.getCurrentGlyphName();
        this.drawHoverLabel(labelText, labelX, labelY, this.chromeInvScale());
    }
    /**
     * Draw a single component instance in stack preview mode
     * Draw paths and component boxes, but DON'T recurse into nested components
     */
    drawComponentInstance(node: any): void {
        const drawingData = node.componentDrawingData;
        if (!drawingData || !drawingData.shapes) return;
        const invScale = this.chromeInvScale();
        const isDarkTheme = this.isDarkTheme();
        const isAutomaticComponentDrawing =
            isAutomaticallyAlignedComponentDrawing(drawingData);
        // Draw paths (not components)
        drawingData.shapes.forEach((shape: any, index: number) => {
            if ('reference' in shape) return;
            this.drawShape(shape, index, false);
        });
        // Draw blue boxes for components (same as normal editing mode)
        drawingData.shapes.forEach((shape: any, index: number) => {
            if (!('reference' in shape)) return;
            const componentShapes = this.shapesForComponentDraw(shape);
            if (!componentShapes.length) return;
            this.ctx.save();
            this.applyAffineTransform(
                normalizeAffineTransform(shape.transform)
            );
            // Draw the component's flattened outline (blue box) using existing function
            this.drawComponentWithOutlines(
                componentShapes,
                false,
                false,
                isAutomaticComponentDrawing,
                false,
                invScale,
                isDarkTheme
            );
            this.ctx.restore();
        });
    }
    /**
     * Draw component with flattened outline shapes using explicit path fill and stroke.
     * Reusable method for both normal editing mode and stack preview.
     */
    private drawComponentWithOutlines(
        shapes: any[],
        isSelected: boolean,
        isHovered: boolean,
        isAutomatic: boolean,
        isInterpolated: boolean,
        invScale: number,
        isDarkTheme: boolean,
        skipFill = false
    ): boolean {
        type FlattenedOutlineShape = {
            nodes: any[];
            transform: number[] | null;
            closed: boolean;
            subtract: boolean;
            placeholder: boolean;
        };
        // Collect all outline shapes (non-component shapes with nodes) at each nesting level
        const collectOutlineShapes = (
            shapes: any[],
            transform: number[] | null = null
        ): FlattenedOutlineShape[] => {
            const outlineShapes: FlattenedOutlineShape[] = [];
            shapes.forEach((componentShape) => {
                if ('reference' in componentShape) {
                    const nestedTransform = componentShape.transform
                        ? multiplyAffineTransforms(
                              transform || createIdentityAffine(),
                              normalizeAffineTransform(componentShape.transform)
                          )
                        : transform;
                    const nestedShapes = componentShape.layerData?.shapes;
                    const nested = Array.isArray(nestedShapes)
                        ? collectOutlineShapes(nestedShapes, nestedTransform)
                        : [];
                    if (nested.length) outlineShapes.push(...nested);
                    else {
                        const reference =
                            typeof componentShape.reference === 'string'
                                ? componentShape.reference
                                : '';
                        for (const leaf of placeholderContoursForReference(
                            reference
                        )) {
                            if (!leaf.nodes.length) continue;
                            outlineShapes.push({
                                nodes: leaf.nodes,
                                transform: nestedTransform,
                                closed: leaf.closed,
                                subtract: false,
                                placeholder: true
                            });
                        }
                    }
                } else if (
                    componentShape.nodes &&
                    componentShape.nodes.length > 0
                ) {
                    const compClosed = Boolean(componentShape.closed);
                    const compSub = outlineShapeIsSubtraction(componentShape);
                    const compFs =
                        getOutlineShapeFormatSpecific(componentShape);
                    const expanded =
                        expandPenPathContours(
                            componentShape.nodes as any,
                            compClosed,
                            compFs
                        ) ??
                        expandStrokedPathContours(
                            componentShape.nodes,
                            compClosed,
                            compFs
                        );
                    if (expanded !== null) {
                        for (const contour of expanded) {
                            if (!contour.nodes.length) continue;
                            outlineShapes.push({
                                nodes: contour.nodes as Babelfont.Node[],
                                transform: transform,
                                closed: true,
                                subtract: compSub,
                                placeholder: componentShape.placeholder === true
                            });
                        }
                    } else {
                        outlineShapes.push({
                            nodes: componentShape.nodes,
                            transform: transform,
                            closed: compClosed,
                            subtract: compSub,
                            placeholder: componentShape.placeholder === true
                        });
                    }
                }
            });
            return outlineShapes;
        };
        const outlineShapes = collectOutlineShapes(shapes);
        if (outlineShapes.length === 0) return false;
        const fillColor = this.computeComponentFillColor(
            isAutomatic,
            isSelected,
            isHovered,
            isInterpolated
        );
        const strokeColor = adjustGlyphRestingColor(
            fillColor,
            -APP_SETTINGS.OUTLINE_EDITOR.COMPONENT_STROKE_DARKEN_PERCENT
        );
        this.ctx.shadowBlur = 0;
        this.ctx.shadowColor = 'transparent';
        if (!skipFill) {
            this.ctx.beginPath();
            outlineShapes.forEach(({ nodes, transform, closed }) => {
                if (!closed) return;
                if (transform) {
                    this.ctx.save();
                    this.applyAffineTransform(transform);
                }
                this.buildPathFromNodes(nodes, closed);
                this.ctx.closePath();
                if (transform) this.ctx.restore();
            });
            this.ctx.fillStyle = fillColor;
            this.ctx.fill();
        }
        // Stroke all explicit component paths so manual and automatic components
        // stay visually distinct from neighboring inactive glyph fills.
        const placeholderStroke = this.isDarkTheme()
            ? 'rgba(230, 230, 230, 0.95)'
            : 'rgba(60, 60, 60, 0.95)';
        outlineShapes.forEach((shape) => {
            const { transform, subtract, placeholder } = shape;
            this.ctx.save();
            if (transform) this.applyAffineTransform(transform);
            if (this.buildClosedShapePath(shape) === null) {
                this.ctx.restore();
                return;
            }
            this.ctx.strokeStyle = placeholder
                ? placeholderStroke
                : strokeColor;
            this.ctx.lineWidth =
                APP_SETTINGS.OUTLINE_EDITOR.COMPONENT_STROKE_WIDTH * invScale;
            this.ctx.setLineDash(
                placeholder || subtract ? placeholderOutlineDash(this.ctx) : []
            );
            this.ctx.stroke();
            this.ctx.restore();
        });
        return true;
    }
}
