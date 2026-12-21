import { getPreviewArea } from '../window-ui-state';
import {
    formatPointSize,
    getScreenUnitScale,
    MAX_VIEWPORT_SCALE,
    parsePointSize,
    pointSizeToViewportScale,
    SCREEN_UNIT_SCALE_CHANGED_EVENT,
    viewportScaleToPointSize
} from './point-size';
import {
    createNumericLayoutField,
    createPointSizeActionButton,
    textLayoutControls
} from './text-layout-controls';
import {
    ViewportManager,
    type Point,
    type Rect,
    type ViewportFrame
} from './viewport';
import type { PassivePreviewRenderOptions } from './renderer';
import type { ParagraphLayoutInfo } from './text-run-layout';
import {
    computeDraggedParagraphColumn,
    computeVisibleParagraphWidthHandles,
    hitTestParagraphWidthHandles,
    isPointerOverParagraphText,
    type ParagraphWidthHandleSide,
    type VisibleParagraphWidthHandle
} from './paragraph-width-handles';

export interface PreviewSplitHost {
    container: HTMLElement;
    primarySlot: HTMLElement | null;
    canvas: HTMLCanvasElement | null;
    viewportManager: ViewportManager | null;
    renderer: {
        renderPassivePreview(
            targetCanvas: HTMLCanvasElement,
            viewport: ViewportManager,
            upperFrameFontBounds: Rect | null,
            options?: PassivePreviewRenderOptions
        ): void;
    } | null;
    previewChromeOpacity: number;
    outlineEditor?: {
        isPreviewMode?: boolean;
        spaceKeyPressed?: boolean;
    };
    textRunEditor?: {
        paragraphLayouts: ParagraphLayoutInfo[];
        paragraphWidth: number | null;
        getEffectiveParagraphColumn: () => {
            left: number;
            width: number;
            right: number;
            isExplicit: boolean;
        };
        getUsedLineHeight: () => number;
        setParagraphColumn: (
            width: number | null,
            originX: number,
            options?: { skipShape?: boolean; silent?: boolean }
        ) => void;
        setParagraphWidth: (
            width: number | null,
            options?: {
                originX?: number;
                skipShape?: boolean;
                silent?: boolean;
            }
        ) => void;
        call: (event: string) => void;
    } | null;
    getTextModeVerticalMetricsBand?: () => {
        lowest: number;
        highest: number;
    };
    getCanvasContentFrame(): {
        left: number;
        top: number;
        right: number;
        bottom: number;
        width: number;
        height: number;
    };
    onResize(): void;
    render(): void;
}

export interface PreviewPanelInstance {
    level: 1 | 2;
    root: HTMLDivElement;
    canvas: HTMLCanvasElement;
    viewport: ViewportManager;
    pointSizeInput: HTMLInputElement;
    addButton: HTMLButtonElement | null;
    closeButton: HTMLButtonElement;
    divider: HTMLDivElement;
    textHovered: boolean;
    hoveredHandle: {
        paragraphIndex: number;
        side: ParagraphWidthHandleSide;
    } | null;
    dragHandle: {
        paragraphIndex: number;
        side: ParagraphWidthHandleSide;
        startClientX: number;
        startLeft: number;
        startWidth: number;
        moved: boolean;
    } | null;
    expandedBand: ViewportFrame | null;
    cachedCssSize: { width: number; height: number } | null;
    cachedRootRect: {
        left: number;
        top: number;
        width: number;
        height: number;
    } | null;
    resizeObserver: ResizeObserver | null;
}

export type PreviewSplitState =
    | { kind: 'single' }
    | {
          kind: 'split-2';
          panel1: PreviewPanelInstance;
          ratio0: number;
          ratio1: number;
      }
    | {
          kind: 'split-3';
          panel1: PreviewPanelInstance;
          panel2: PreviewPanelInstance;
          ratio0: number;
          ratio1: number;
          ratio2: number;
      };

const DEFAULT_SPLIT_2_RATIOS: readonly [number, number] = [0.62, 0.38];
const DEFAULT_SPLIT_3_RATIOS: readonly [number, number, number] = [
    0.48, 0.29, 0.23
];
const MIN_SPLIT_RATIO = 0.14;
const MIN_DEFAULT_PREVIEW_PT = 8;
/** Allows small reading sizes (e.g. 6–12 pt) even on 2048-UPM fonts. */
const MIN_PREVIEW_VIEWPORT_SCALE = 0.001;
const WHEEL_PERSIST_DEBOUNCE_MS = 200;

function normalizeRatios<T extends readonly number[]>(
    values: T,
    fallback: T
): number[] {
    let sum = 0;
    for (const value of values) sum += value;
    return sum > 0 ? values.map((v) => v / sum) : [...fallback];
}

function pointSizeToScale(
    pointSize: number,
    upm: number | undefined = window.currentFontModel?.upm,
    unitScale: number = getScreenUnitScale()
): number {
    return clamp(
        pointSizeToViewportScale(pointSize, upm, unitScale),
        MIN_PREVIEW_VIEWPORT_SCALE,
        MAX_VIEWPORT_SCALE
    );
}

/** Persists open preview split panel ratios and point sizes across reloads. */
export const PREVIEW_SPLIT_STORAGE_KEY = 'editorPreviewSplitState';

export interface SavedPreviewSplitState {
    ratios: [number, number] | [number, number, number];
    pointSizes: [number] | [number, number];
}

function isPositiveFinite(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function parseSavedPreviewSplitState(
    raw: string | null
): SavedPreviewSplitState | null {
    if (!raw) return null;
    try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return null;
        const record = parsed as Record<string, unknown>;
        const ratios = record.ratios;
        const pointSizes = record.pointSizes;
        if (!Array.isArray(ratios) || !Array.isArray(pointSizes)) return null;

        if (
            ratios.length === 2 &&
            pointSizes.length === 1 &&
            ratios.every(isPositiveFinite) &&
            pointSizes.every(isPositiveFinite)
        ) {
            const sum = ratios[0] + ratios[1];
            return {
                ratios: [ratios[0] / sum, ratios[1] / sum],
                pointSizes: [pointSizes[0]]
            };
        }

        if (
            ratios.length === 3 &&
            pointSizes.length === 2 &&
            ratios.every(isPositiveFinite) &&
            pointSizes.every(isPositiveFinite)
        ) {
            const sum = ratios[0] + ratios[1] + ratios[2];
            return {
                ratios: [ratios[0] / sum, ratios[1] / sum, ratios[2] / sum],
                pointSizes: [pointSizes[0], pointSizes[1]]
            };
        }

        return null;
    } catch {
        return null;
    }
}

export function loadSavedPreviewSplitState(): SavedPreviewSplitState | null {
    try {
        return parseSavedPreviewSplitState(
            localStorage.getItem(PREVIEW_SPLIT_STORAGE_KEY)
        );
    } catch {
        return null;
    }
}

export function savePreviewSplitState(
    saved: SavedPreviewSplitState | null
): void {
    try {
        if (!saved) {
            localStorage.removeItem(PREVIEW_SPLIT_STORAGE_KEY);
            return;
        }
        localStorage.setItem(PREVIEW_SPLIT_STORAGE_KEY, JSON.stringify(saved));
    } catch {
        // Ignore localStorage access failures.
    }
}

function clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value));
}

export function computeDefaultPreviewPointSize(
    parentPointSize: number
): number {
    if (!Number.isFinite(parentPointSize) || parentPointSize <= 0) {
        return 24;
    }
    const maxChild = Math.max(MIN_DEFAULT_PREVIEW_PT, parentPointSize * 0.7);
    const raw = clamp(parentPointSize / 3, MIN_DEFAULT_PREVIEW_PT, maxChild);
    return Math.round(raw * 10) / 10;
}

export function computeFontCenterFromFrame(
    viewport: { scale: number; panX: number; panY: number },
    frame: ViewportFrame
): Point {
    const centerScreenX = frame.left + frame.width / 2;
    const centerScreenY = frame.top + frame.height / 2;
    return {
        x: (centerScreenX - viewport.panX) / viewport.scale,
        y: -(centerScreenY - viewport.panY) / viewport.scale
    };
}

export function computeFontBoundsFromFrame(
    viewport: { scale: number; panX: number; panY: number },
    frame: ViewportFrame
): Rect {
    const minX = (frame.left - viewport.panX) / viewport.scale;
    const maxX = (frame.left + frame.width - viewport.panX) / viewport.scale;
    const maxY = -(frame.top - viewport.panY) / viewport.scale;
    const minY = -(frame.top + frame.height - viewport.panY) / viewport.scale;
    return { minX, minY, maxX, maxY };
}

export function computeCenteredPan(
    scale: number,
    width: number,
    height: number,
    centerX: number,
    centerY: number
): { panX: number; panY: number } {
    return {
        panX: width / 2 - scale * centerX,
        panY: height / 2 + scale * centerY
    };
}

export function computeParentPanDelta(
    dragDx: number,
    dragDy: number,
    sourceScale: number,
    parentScale: number
): { dx: number; dy: number } {
    if (
        !Number.isFinite(sourceScale) ||
        sourceScale <= 0 ||
        !Number.isFinite(parentScale) ||
        parentScale <= 0
    ) {
        return { dx: 0, dy: 0 };
    }
    const ratio = parentScale / sourceScale;
    return {
        dx: dragDx * ratio,
        dy: dragDy * ratio
    };
}

export function projectFontBoundsToScreen(
    bounds: Rect,
    viewport: { scale: number; panX: number; panY: number }
): ViewportFrame {
    const left = viewport.scale * bounds.minX + viewport.panX;
    const right = viewport.scale * bounds.maxX + viewport.panX;
    const top = -viewport.scale * bounds.maxY + viewport.panY;
    const bottom = -viewport.scale * bounds.minY + viewport.panY;
    return {
        left,
        top,
        width: Math.max(0, right - left),
        height: Math.max(0, bottom - top)
    };
}

/**
 * Compute size-responsive styling for a passive preview panel’s upper-viewport
 * representation box: smaller projected frames get a noticeably darker outline
 * (more prominent than fill) and shorter dashes so they read as zoomed out
 * compared to a large frame.
 */
export function computeViewportFrameStyle(frameRect: {
    width: number;
    height: number;
}): {
    fillAlpha: number;
    strokeAlpha: number;
    dashOnPx: number;
    dashOffPx: number;
} {
    const minSide = Math.max(0, Math.min(frameRect.width, frameRect.height));
    const smallness = clamp((320 - minSide) / (320 - 36), 0, 1);
    return {
        fillAlpha: 0.05 + 0.03 * smallness,
        strokeAlpha: 0.28 + 0.24 * smallness,
        dashOnPx: 7 - 4 * smallness,
        dashOffPx: 4.5 - 2.5 * smallness
    };
}

export class PreviewSplitController {
    private readonly host: PreviewSplitHost;
    private state: PreviewSplitState = { kind: 'single' };
    private lastResolvedUpm: number | null = null;
    private persistWheelTimer: ReturnType<typeof setTimeout> | null = null;
    private containerResizeObserver: ResizeObserver | null = null;
    private cachedStageRect: {
        left: number;
        top: number;
        width: number;
        height: number;
    } | null = null;
    private readonly handleUnitScaleChanged = (): void => {
        this.syncPointSizeInputs();
    };
    private readonly handleFontModelSync = (): void => {
        this.resyncScalesForCurrentFontUpm();
    };

    constructor(host: PreviewSplitHost) {
        this.host = host;
        window.addEventListener(
            SCREEN_UNIT_SCALE_CHANGED_EVENT,
            this.handleUnitScaleChanged
        );
        window.addEventListener('fontModelSync', this.handleFontModelSync);
        if (typeof ResizeObserver !== 'undefined' && host.container) {
            this.containerResizeObserver = new ResizeObserver(() => {
                this.invalidateCachedLayoutRects();
            });
            this.containerResizeObserver.observe(host.container);
        }
    }

    private invalidateCachedLayoutRects(): void {
        this.cachedStageRect = null;
        if (this.state.kind !== 'single') {
            this.state.panel1.cachedCssSize = null;
            this.state.panel1.cachedRootRect = null;
        }
        if (this.state.kind === 'split-3') {
            this.state.panel2.cachedCssSize = null;
            this.state.panel2.cachedRootRect = null;
        }
    }

    restore(): void {
        const saved = loadSavedPreviewSplitState();
        if (!saved) {
            textLayoutControls.syncPreviewSplitButton();
            return;
        }
        this.applyState(saved, { persistLocalStorage: false, notify: false });
    }

    /** Export the current preview split levels, flex ratios, and point sizes. */
    exportState(): SavedPreviewSplitState | null {
        if (this.state.kind === 'single') {
            return null;
        }
        const upm = window.currentFontModel?.upm;
        const unitScale = getScreenUnitScale();
        const pt1 =
            Math.round(
                viewportScaleToPointSize(
                    this.state.panel1.viewport.scale,
                    upm,
                    unitScale
                ) * 10
            ) / 10;
        if (this.state.kind === 'split-2') {
            const [r0, r1] = normalizeRatios(
                [this.state.ratio0, this.state.ratio1],
                DEFAULT_SPLIT_2_RATIOS
            );
            return { ratios: [r0, r1], pointSizes: [pt1] };
        }
        const pt2 =
            Math.round(
                viewportScaleToPointSize(
                    this.state.panel2.viewport.scale,
                    upm,
                    unitScale
                ) * 10
            ) / 10;
        const [r0, r1, r2] = normalizeRatios(
            [this.state.ratio0, this.state.ratio1, this.state.ratio2],
            DEFAULT_SPLIT_3_RATIOS
        );
        return { ratios: [r0, r1, r2], pointSizes: [pt1, pt2] };
    }

    private disposePanel(panel: PreviewPanelInstance): void {
        this.endExpandedPreviewPan();
        panel.resizeObserver?.disconnect();
        panel.resizeObserver = null;
        panel.cachedCssSize = null;
        panel.cachedRootRect = null;
        panel.canvas.width = 0;
        panel.canvas.height = 0;
        panel.divider.remove();
        panel.root.remove();
    }

    /** Replace the open preview split panels with `saved` (or single panel if null). */
    applyState(
        saved: SavedPreviewSplitState | null,
        options?: { persistLocalStorage?: boolean; notify?: boolean }
    ): void {
        if (this.state.kind === 'split-3') {
            this.disposePanel(this.state.panel2);
        }
        if (this.state.kind !== 'single') {
            this.disposePanel(this.state.panel1);
        }
        this.state = { kind: 'single' };

        if (saved) {
            const upm = window.currentFontModel?.upm;
            const unitScale = getScreenUnitScale();
            this.lastResolvedUpm =
                typeof upm === 'number' && Number.isFinite(upm) && upm > 0
                    ? upm
                    : null;

            const panel1 = this.createPreviewPanel(
                1,
                pointSizeToScale(saved.pointSizes[0], upm, unitScale)
            );
            this.host.container.append(panel1.divider, panel1.root);

            if (saved.ratios.length === 3 && saved.pointSizes.length === 2) {
                const panel2 = this.createPreviewPanel(
                    2,
                    pointSizeToScale(saved.pointSizes[1], upm, unitScale)
                );
                this.host.container.append(panel2.divider, panel2.root);
                if (panel1.addButton) {
                    panel1.addButton.hidden = true;
                }
                this.state = {
                    kind: 'split-3',
                    panel1,
                    panel2,
                    ratio0: saved.ratios[0],
                    ratio1: saved.ratios[1],
                    ratio2: saved.ratios[2]
                };
            } else {
                this.state = {
                    kind: 'split-2',
                    panel1,
                    ratio0: saved.ratios[0],
                    ratio1: saved.ratios[1]
                };
            }
        }

        this.applyFlexLayout();
        this.syncPointSizeInputs();
        if (options?.persistLocalStorage !== false) {
            savePreviewSplitState(saved);
        }
        textLayoutControls.syncPreviewSplitButton();
        this.host.onResize();
        this.host.render();
        if (options?.notify) {
            this.notifyChanged();
        }
    }

    private notifyChanged(): void {
        if (typeof window !== 'undefined' && window.dispatchEvent) {
            window.dispatchEvent(new CustomEvent('previewSplitChanged'));
        }
    }

    getState(): PreviewSplitState {
        return this.state;
    }

    panelCount(): 1 | 2 | 3 {
        if (this.state.kind === 'split-3') return 3;
        if (this.state.kind === 'split-2') return 2;
        return 1;
    }

    addPanel(): boolean {
        if (this.state.kind === 'split-3') return false;
        const upm = window.currentFontModel?.upm;
        const unitScale = getScreenUnitScale();
        const parentScale =
            this.state.kind === 'single'
                ? (this.host.viewportManager?.scale ?? 0.5)
                : this.state.panel1.viewport.scale;
        const childPt = computeDefaultPreviewPointSize(
            viewportScaleToPointSize(parentScale, upm, unitScale)
        );
        const childScale = pointSizeToScale(childPt, upm, unitScale);

        if (this.state.kind === 'single') {
            const panel1 = this.createPreviewPanel(1, childScale);
            this.host.container.append(panel1.divider, panel1.root);
            this.state = {
                kind: 'split-2',
                panel1,
                ratio0: DEFAULT_SPLIT_2_RATIOS[0],
                ratio1: DEFAULT_SPLIT_2_RATIOS[1]
            };
        } else {
            const panel2 = this.createPreviewPanel(2, childScale);
            this.host.container.append(panel2.divider, panel2.root);
            this.state = {
                kind: 'split-3',
                panel1: this.state.panel1,
                panel2,
                ratio0: DEFAULT_SPLIT_3_RATIOS[0],
                ratio1: DEFAULT_SPLIT_3_RATIOS[1],
                ratio2: DEFAULT_SPLIT_3_RATIOS[2]
            };
            if (this.state.panel1.addButton) {
                this.state.panel1.addButton.hidden = true;
            }
        }
        this.applyFlexLayout();
        this.syncPointSizeInputs();
        this.persistState();
        textLayoutControls.syncPreviewSplitButton();
        this.host.onResize();
        this.host.render();
        return true;
    }

    closePanel(level: 1 | 2): boolean {
        if (this.state.kind === 'single') {
            return false;
        }

        if (this.state.kind === 'split-2') {
            if (level !== 1) return false;
            this.disposePanel(this.state.panel1);
            this.state = { kind: 'single' };
        } else {
            const { panel1, panel2, ratio0, ratio1, ratio2 } = this.state;
            if (level === 1) {
                // Promote panel2's scale into panel1 so the remaining preview keeps its point size.
                panel1.viewport.scale = panel2.viewport.scale;
            }
            this.disposePanel(panel2);
            const [r0, r1] = normalizeRatios(
                [ratio0, level === 1 ? ratio2 : ratio1],
                DEFAULT_SPLIT_2_RATIOS
            );
            this.state = { kind: 'split-2', panel1, ratio0: r0, ratio1: r1 };
            if (panel1.addButton) {
                panel1.addButton.hidden = false;
            }
            this.syncPointSizeInputs();
        }
        this.applyFlexLayout();
        this.persistState();
        textLayoutControls.syncPreviewSplitButton();
        this.host.onResize();
        this.host.render();
        return true;
    }

    setPanelPointSize(level: 1 | 2, pointSize: number): void {
        const panel = this.getPanel(level);
        if (!panel || !Number.isFinite(pointSize) || pointSize <= 0) {
            return;
        }
        panel.viewport.scale = pointSizeToScale(pointSize);
        this.syncPointSizeInput(panel);
        this.persistState();
        this.host.render();
    }

    getPanelPointSize(level: 1 | 2): number | null {
        const panel = this.getPanel(level);
        if (!panel) return null;
        return viewportScaleToPointSize(
            panel.viewport.scale,
            window.currentFontModel?.upm,
            getScreenUnitScale()
        );
    }

    private expandedPanDrag: {
        panel: PreviewPanelInstance;
        lastX: number;
        lastY: number;
    } | null = null;
    private readonly boundExpandedPanMove = (e: MouseEvent): void => {
        const drag = this.expandedPanDrag;
        if (!drag) return;
        const dx = e.clientX - drag.lastX;
        const dy = e.clientY - drag.lastY;
        drag.lastX = e.clientX;
        drag.lastY = e.clientY;
        this.panPrimaryFromPreview(drag.panel, dx, dy);
    };
    private readonly boundExpandedPanUp = (): void => {
        this.endExpandedPreviewPan();
    };

    /**
     * True when Medium or Full Space preview is active and split panels should
     * paint across the expanded full-window stage canvas following the upper field.
     */
    isExpandedSpacePreviewActive(): boolean {
        if (this.state.kind === 'single') return false;
        const inPreview =
            this.host.previewChromeOpacity < 1 ||
            this.host.outlineEditor?.isPreviewMode === true;
        return inPreview && getPreviewArea() !== 'small';
    }

    hitTestExpandedPreviewPanel(
        canvasLocalY: number
    ): PreviewPanelInstance | null {
        if (!this.isExpandedSpacePreviewActive()) return null;
        if (this.state.kind === 'split-3') {
            const b2 = this.state.panel2.expandedBand;
            if (
                b2 &&
                canvasLocalY >= b2.top &&
                canvasLocalY <= b2.top + b2.height
            ) {
                return this.state.panel2;
            }
        }
        if (this.state.kind !== 'single') {
            const b1 = this.state.panel1.expandedBand;
            if (
                b1 &&
                canvasLocalY >= b1.top &&
                canvasLocalY <= b1.top + b1.height
            ) {
                return this.state.panel1;
            }
        }
        return null;
    }

    handleExpandedPreviewMouseDown(
        e: MouseEvent,
        canvasLocalY: number
    ): boolean {
        const panel = this.hitTestExpandedPreviewPanel(canvasLocalY);
        if (!panel) return false;
        this.endExpandedPreviewPan();
        this.expandedPanDrag = {
            panel,
            lastX: e.clientX,
            lastY: e.clientY
        };
        document.addEventListener('mousemove', this.boundExpandedPanMove);
        document.addEventListener('mouseup', this.boundExpandedPanUp);
        if (this.host.canvas) {
            this.host.canvas.style.cursor = 'grabbing';
        }
        return true;
    }

    private endExpandedPreviewPan(): void {
        if (!this.expandedPanDrag) return;
        this.expandedPanDrag = null;
        document.removeEventListener('mousemove', this.boundExpandedPanMove);
        document.removeEventListener('mouseup', this.boundExpandedPanUp);
        if (this.host.canvas) {
            this.host.canvas.style.cursor = this.host.outlineEditor
                ?.spaceKeyPressed
                ? 'grab'
                : 'default';
        }
    }

    private handlePanelWheel(
        panel: PreviewPanelInstance,
        e: WheelEvent,
        rect: DOMRect
    ): void {
        const prevScale = panel.viewport.scale;
        const prevPanX = panel.viewport.panX;
        const prevPanY = panel.viewport.panY;

        panel.viewport.handleWheel(e, rect, () => {});

        if (panel.viewport.scale !== prevScale) {
            // Concentric zoom around the shared center: Level 0 stays still.
            this.syncPointSizeInput(panel);
            this.schedulePersistState();
            this.host.render();
            return;
        }
        const dx = panel.viewport.panX - prevPanX;
        const dy = panel.viewport.panY - prevPanY;
        if (dx !== 0 || dy !== 0) {
            this.panPrimaryFromPreview(panel, dx, dy);
        }
    }

    handleExpandedPreviewWheel(e: WheelEvent, canvasLocalY: number): boolean {
        const panel = this.hitTestExpandedPreviewPanel(canvasLocalY);
        if (!panel || !this.host.canvas) return false;
        this.handlePanelWheel(
            panel,
            e,
            this.host.canvas.getBoundingClientRect()
        );
        return true;
    }

    private computePanelParagraphHandles(
        panel: PreviewPanelInstance,
        width: number,
        height: number
    ): VisibleParagraphWidthHandle[] {
        const textRun = this.host.textRunEditor;
        if (!textRun || !(width > 0) || !(height > 0)) return [];
        const column = textRun.getEffectiveParagraphColumn();
        if (!(column.width > 0)) return [];
        const band = this.host.getTextModeVerticalMetricsBand?.() ?? {
            lowest: -250,
            highest: 800
        };
        return computeVisibleParagraphWidthHandles({
            paragraphs: textRun.paragraphLayouts,
            columnLeft: column.left,
            columnRight: column.right,
            usedLineHeight: textRun.getUsedLineHeight(),
            highestMetricY: band.highest,
            lowestMetricY: band.lowest,
            viewport: panel.viewport,
            contentFrame: {
                left: 0,
                top: 0,
                width,
                height
            },
            isExplicitWidth: column.isExplicit
        });
    }

    private isSpacePreviewActive(): boolean {
        return (
            this.host.outlineEditor?.isPreviewMode === true ||
            this.host.previewChromeOpacity <= 0
        );
    }

    private renderExpandedBand(
        panel: PreviewPanelInstance,
        band: ViewportFrame,
        centerX: number,
        centerY: number,
        sharedCenter: Point,
        stageCanvas: HTMLCanvasElement,
        stageW: number,
        stageH: number,
        renderer: NonNullable<PreviewSplitHost['renderer']>
    ): void {
        panel.expandedBand = band;
        panel.viewport.panX = centerX - panel.viewport.scale * sharedCenter.x;
        panel.viewport.panY = centerY + panel.viewport.scale * sharedCenter.y;
        renderer.renderPassivePreview(stageCanvas, panel.viewport, null, {
            clipRect: band,
            cssWidth: stageW,
            cssHeight: stageH,
            showViewportFrame: false,
            drawTopDividerLine: true
        });
    }

    private renderExpandedSpacePreview(sharedCenter: Point): void {
        if (this.state.kind === 'single') return;
        const stageCanvas = this.host.canvas;
        const renderer = this.host.renderer;
        if (!stageCanvas || !renderer) return;

        if (!this.cachedStageRect) {
            const stageRect = stageCanvas.getBoundingClientRect();
            const width =
                (stageRect.width > 0
                    ? stageRect.width
                    : stageCanvas.clientWidth) || 0;
            const height =
                (stageRect.height > 0
                    ? stageRect.height
                    : stageCanvas.clientHeight) || 0;
            if (width <= 0 || height <= 0) return;
            this.cachedStageRect = {
                left: stageRect.width > 0 ? stageRect.left : 0,
                top: stageRect.height > 0 ? stageRect.top : 0,
                width,
                height
            };
        }
        const {
            left: stageLeft,
            top: stageTop,
            width: stageW,
            height: stageH
        } = this.cachedStageRect;

        const measurePanel = (
            panel: PreviewPanelInstance,
            minTop: number,
            fallbackTop: number
        ) => {
            let r = panel.cachedRootRect;
            if (!r) {
                const domRect = panel.root.getBoundingClientRect();
                if (domRect.width > 0 && domRect.height > 0) {
                    r = {
                        left: domRect.left,
                        top: domRect.top,
                        width: domRect.width,
                        height: domRect.height
                    };
                    panel.cachedRootRect = r;
                }
            }
            const top = r ? Math.max(minTop, r.top - stageTop) : fallbackTop;
            return {
                top,
                centerX: r ? r.left - stageLeft + r.width / 2 : stageW / 2,
                centerY: r
                    ? r.top - stageTop + r.height / 2
                    : top + (stageH - top) / 2
            };
        };

        const panel1 = this.state.panel1;
        const m1 = measurePanel(panel1, 0, stageH * this.state.ratio0);

        if (this.state.kind === 'split-3') {
            const panel2 = this.state.panel2;
            const m2 = measurePanel(
                panel2,
                m1.top,
                stageH * (this.state.ratio0 + this.state.ratio1)
            );
            this.renderExpandedBand(
                panel1,
                {
                    left: 0,
                    top: m1.top,
                    width: stageW,
                    height: Math.max(0, m2.top - m1.top)
                },
                m1.centerX,
                m1.centerY,
                sharedCenter,
                stageCanvas,
                stageW,
                stageH,
                renderer
            );
            this.renderExpandedBand(
                panel2,
                {
                    left: 0,
                    top: m2.top,
                    width: stageW,
                    height: Math.max(0, stageH - m2.top)
                },
                m2.centerX,
                m2.centerY,
                sharedCenter,
                stageCanvas,
                stageW,
                stageH,
                renderer
            );
            return;
        }

        this.renderExpandedBand(
            panel1,
            {
                left: 0,
                top: m1.top,
                width: stageW,
                height: Math.max(0, stageH - m1.top)
            },
            m1.centerX,
            m1.centerY,
            sharedCenter,
            stageCanvas,
            stageW,
            stageH,
            renderer
        );
    }

    private renderPassivePanel(
        panel: PreviewPanelInstance,
        sharedCenter: Point,
        upperBounds: Rect | null,
        isSpacePreview: boolean,
        renderer: NonNullable<PreviewSplitHost['renderer']>
    ): { width: number; height: number } {
        panel.expandedBand = null;
        const size = this.syncPreviewCanvasBackingStore(panel);
        const pan = computeCenteredPan(
            panel.viewport.scale,
            size.width,
            size.height,
            sharedCenter.x,
            sharedCenter.y
        );
        panel.viewport.panX = pan.panX;
        panel.viewport.panY = pan.panY;
        const handles =
            !isSpacePreview && (panel.textHovered || panel.dragHandle !== null)
                ? this.computePanelParagraphHandles(
                      panel,
                      size.width,
                      size.height
                  )
                : undefined;
        renderer.renderPassivePreview(
            panel.canvas,
            panel.viewport,
            isSpacePreview ? null : upperBounds,
            {
                cssWidth: size.width,
                cssHeight: size.height,
                showViewportFrame: !isSpacePreview,
                paragraphHandles: handles,
                hoveredParagraphHandle: panel.hoveredHandle,
                draggedParagraphHandle: panel.dragHandle
            }
        );
        return size;
    }

    render(): void {
        if (this.state.kind === 'single') {
            return;
        }
        const primaryViewport = this.host.viewportManager;
        const renderer = this.host.renderer;
        if (!primaryViewport || !renderer) {
            return;
        }

        const primaryFrame = this.host.getCanvasContentFrame();
        if (primaryFrame.width <= 0 || primaryFrame.height <= 0) {
            return;
        }

        const sharedCenter = computeFontCenterFromFrame(
            primaryViewport,
            primaryFrame
        );

        if (this.isExpandedSpacePreviewActive()) {
            this.renderExpandedSpacePreview(sharedCenter);
            return;
        }

        const isSpacePreview = this.isSpacePreviewActive();
        const level0Bounds = computeFontBoundsFromFrame(
            primaryViewport,
            primaryFrame
        );

        const size1 = this.renderPassivePanel(
            this.state.panel1,
            sharedCenter,
            level0Bounds,
            isSpacePreview,
            renderer
        );

        if (this.state.kind === 'split-3') {
            const panel1Bounds = computeFontBoundsFromFrame(
                this.state.panel1.viewport,
                { left: 0, top: 0, width: size1.width, height: size1.height }
            );
            this.renderPassivePanel(
                this.state.panel2,
                sharedCenter,
                panel1Bounds,
                isSpacePreview,
                renderer
            );
        }
    }

    destroy(): void {
        if (this.persistWheelTimer !== null) {
            clearTimeout(this.persistWheelTimer);
            this.persistWheelTimer = null;
        }
        this.containerResizeObserver?.disconnect();
        this.containerResizeObserver = null;
        this.cachedStageRect = null;
        this.endExpandedPreviewPan();
        window.removeEventListener(
            SCREEN_UNIT_SCALE_CHANGED_EVENT,
            this.handleUnitScaleChanged
        );
        window.removeEventListener('fontModelSync', this.handleFontModelSync);
        if (this.state.kind === 'split-3') {
            this.disposePanel(this.state.panel2);
        }
        if (this.state.kind !== 'single') {
            this.disposePanel(this.state.panel1);
        }
        this.state = { kind: 'single' };
        if (this.host.primarySlot) {
            this.host.primarySlot.style.flex = '';
        }
    }

    private persistState(): void {
        if (this.persistWheelTimer !== null) {
            clearTimeout(this.persistWheelTimer);
            this.persistWheelTimer = null;
        }
        savePreviewSplitState(this.exportState());
        this.notifyChanged();
    }

    private schedulePersistState(): void {
        if (this.persistWheelTimer !== null) {
            clearTimeout(this.persistWheelTimer);
        }
        this.persistWheelTimer = setTimeout(() => {
            this.persistWheelTimer = null;
            this.persistState();
        }, WHEEL_PERSIST_DEBOUNCE_MS);
    }

    private resyncScalesForCurrentFontUpm(): void {
        if (this.state.kind === 'single') return;
        const upm = window.currentFontModel?.upm;
        if (typeof upm !== 'number' || !Number.isFinite(upm) || upm <= 0) {
            return;
        }
        if (this.lastResolvedUpm === upm) {
            return;
        }
        this.lastResolvedUpm = upm;
        const saved = loadSavedPreviewSplitState();
        if (!saved) {
            this.syncPointSizeInputs();
            return;
        }
        const unitScale = getScreenUnitScale();
        this.state.panel1.viewport.scale = pointSizeToScale(
            saved.pointSizes[0],
            upm,
            unitScale
        );
        if (this.state.kind === 'split-3' && saved.pointSizes.length === 2) {
            this.state.panel2.viewport.scale = pointSizeToScale(
                saved.pointSizes[1],
                upm,
                unitScale
            );
        }
        this.syncPointSizeInputs();
        this.host.render();
    }

    private getPanel(level: 1 | 2): PreviewPanelInstance | null {
        if (this.state.kind === 'single') return null;
        if (level === 1) return this.state.panel1;
        return this.state.kind === 'split-3' ? this.state.panel2 : null;
    }

    private syncPointSizeInputs(): void {
        if (this.state.kind === 'single') return;
        this.syncPointSizeInput(this.state.panel1);
        if (this.state.kind === 'split-3') {
            this.syncPointSizeInput(this.state.panel2);
        }
    }

    private syncPointSizeInput(panel: PreviewPanelInstance): void {
        if (document.activeElement === panel.pointSizeInput) {
            return;
        }
        const pt = viewportScaleToPointSize(
            panel.viewport.scale,
            window.currentFontModel?.upm,
            getScreenUnitScale()
        );
        const next = formatPointSize(pt);
        if (panel.pointSizeInput.value !== next) {
            panel.pointSizeInput.value = next;
        }
    }

    private applyFlexLayout(): void {
        this.invalidateCachedLayoutRects();
        const primarySlot = this.host.primarySlot;
        if (this.state.kind === 'single') {
            if (primarySlot) {
                primarySlot.style.flex = '';
            }
            return;
        }
        if (this.state.kind === 'split-2') {
            const [r0, r1] = normalizeRatios(
                [this.state.ratio0, this.state.ratio1],
                DEFAULT_SPLIT_2_RATIOS
            );
            if (primarySlot) primarySlot.style.flex = `${r0} 1 0%`;
            this.state.panel1.root.style.flex = `${r1} 1 0%`;
            return;
        }
        const [r0, r1, r2] = normalizeRatios(
            [this.state.ratio0, this.state.ratio1, this.state.ratio2],
            DEFAULT_SPLIT_3_RATIOS
        );
        if (primarySlot) primarySlot.style.flex = `${r0} 1 0%`;
        this.state.panel1.root.style.flex = `${r1} 1 0%`;
        this.state.panel2.root.style.flex = `${r2} 1 0%`;
    }

    private syncPreviewCanvasBackingStore(panel: PreviewPanelInstance): {
        width: number;
        height: number;
    } {
        const { canvas } = panel;
        const dpr = window.devicePixelRatio || 1;
        let size = panel.cachedCssSize;
        if (!size || size.width <= 0 || size.height <= 0) {
            const rect = canvas.getBoundingClientRect();
            const width =
                (rect.width > 0 ? rect.width : canvas.clientWidth) || 0;
            const height =
                (rect.height > 0 ? rect.height : canvas.clientHeight) || 0;
            size = { width, height };
            if (width > 0 && height > 0) {
                panel.cachedCssSize = size;
            }
        }
        const targetW = Math.max(1, Math.round(size.width * dpr));
        const targetH = Math.max(1, Math.round(size.height * dpr));
        if (canvas.width !== targetW || canvas.height !== targetH) {
            canvas.width = targetW;
            canvas.height = targetH;
        }
        return size;
    }

    private panPrimaryFromPreview(
        panel: PreviewPanelInstance,
        dragDx: number,
        dragDy: number
    ): void {
        const primary = this.host.viewportManager;
        if (!primary) return;
        const { dx, dy } = computeParentPanDelta(
            dragDx,
            dragDy,
            panel.viewport.scale,
            primary.scale
        );
        if (dx === 0 && dy === 0) return;
        primary.pan(dx, dy);
        this.host.render();
    }

    private createPreviewPanel(
        level: 1 | 2,
        initialScale: number
    ): PreviewPanelInstance {
        const divider = document.createElement('div');
        divider.className =
            'divider horizontal-divider glyph-preview-split-divider';
        divider.dataset.previewSplitDivider = String(level);

        const root = document.createElement('div');
        root.className = 'glyph-preview-split-panel';
        root.dataset.previewSplitLevel = String(level);

        const canvas = document.createElement('canvas');
        canvas.className = 'glyph-preview-split-canvas';
        root.appendChild(canvas);

        const viewport = new ViewportManager(initialScale, 0, 0, {
            emitGlobalEvent: false,
            minScale: MIN_PREVIEW_VIEWPORT_SCALE
        });

        const addButton =
            level === 1
                ? createPointSizeActionButton({
                      id: 'glyph-preview-split-add-btn-1',
                      icon: 'add',
                      label: 'Add preview panel',
                      onClick: () => {
                          this.addPanel();
                      }
                  })
                : null;
        const closeButton = createPointSizeActionButton({
            id: `glyph-preview-split-close-btn-${level}`,
            icon: 'close',
            label: 'Close preview panel',
            onClick: () => {
                this.closePanel(level);
            }
        });

        const initialPt = viewportScaleToPointSize(
            initialScale,
            window.currentFontModel?.upm,
            getScreenUnitScale()
        );
        const inputId = `glyph-preview-point-size-input-${level}`;
        const extras: HTMLElement[] = addButton
            ? [addButton, closeButton]
            : [closeButton];
        const pointSizeSpec = createNumericLayoutField({
            id: inputId,
            label: `Preview ${level} point size`,
            icon: 'format_size',
            value: formatPointSize(initialPt),
            suffix: 'pt',
            inputClassName: 'text-layout-point-size-input',
            extra: extras,
            getValue: () => this.getPanelPointSize(level) ?? 12,
            commit: (input) => {
                const parsed = parsePointSize(input.value);
                if (parsed === null) {
                    const live = this.getPanel(level);
                    if (live) this.syncPointSizeInput(live);
                    return;
                }
                this.setPanelPointSize(level, parsed);
                const next = this.getPanelPointSize(level);
                input.value = formatPointSize(next ?? parsed);
            },
            applyValue: (value, input) => {
                if (!Number.isFinite(value) || value <= 0) return;
                this.setPanelPointSize(level, value);
                const next = this.getPanelPointSize(level);
                input.value = formatPointSize(next ?? value);
            }
        });
        root.appendChild(pointSizeSpec.field);

        const panel: PreviewPanelInstance = {
            level,
            root,
            canvas,
            viewport,
            pointSizeInput: pointSizeSpec.input,
            addButton,
            closeButton,
            divider,
            textHovered: false,
            hoveredHandle: null,
            dragHandle: null,
            expandedBand: null,
            cachedCssSize: null,
            cachedRootRect: null,
            resizeObserver: null
        };
        if (typeof ResizeObserver !== 'undefined') {
            const ro = new ResizeObserver(() => {
                panel.cachedCssSize = null;
                panel.cachedRootRect = null;
                this.cachedStageRect = null;
            });
            ro.observe(root);
            panel.resizeObserver = ro;
        }

        this.bindCanvasInteraction(panel);
        this.bindDividerInteraction(divider, level);
        return panel;
    }

    private updatePanelHoverState(
        panel: PreviewPanelInstance,
        mouseX: number,
        mouseY: number,
        measuredSize?: { width: number; height: number }
    ): boolean {
        if (
            this.isSpacePreviewActive() ||
            this.host.outlineEditor?.spaceKeyPressed
        ) {
            const changed = panel.textHovered || panel.hoveredHandle !== null;
            panel.textHovered = false;
            panel.hoveredHandle = null;
            panel.canvas.classList.remove('col-resize');
            return changed;
        }
        let width: number;
        let height: number;
        if (measuredSize && measuredSize.width > 0 && measuredSize.height > 0) {
            width = measuredSize.width;
            height = measuredSize.height;
        } else if (
            panel.cachedCssSize &&
            panel.cachedCssSize.width > 0 &&
            panel.cachedCssSize.height > 0
        ) {
            width = panel.cachedCssSize.width;
            height = panel.cachedCssSize.height;
        } else {
            const rect = panel.canvas.getBoundingClientRect();
            width =
                (rect.width > 0 ? rect.width : panel.canvas.clientWidth) || 0;
            height =
                (rect.height > 0 ? rect.height : panel.canvas.clientHeight) ||
                0;
        }
        const textRun = this.host.textRunEditor;
        if (!textRun || !(width > 0) || !(height > 0)) {
            const changed = panel.textHovered || panel.hoveredHandle !== null;
            panel.textHovered = false;
            panel.hoveredHandle = null;
            panel.canvas.classList.remove('col-resize');
            return changed;
        }
        const handles = this.computePanelParagraphHandles(panel, width, height);
        const hitHandle = hitTestParagraphWidthHandles(handles, mouseX, mouseY);
        const column = textRun.getEffectiveParagraphColumn();
        const band = this.host.getTextModeVerticalMetricsBand?.() ?? {
            lowest: -250,
            highest: 800
        };
        const overText =
            hitHandle !== null ||
            isPointerOverParagraphText({
                paragraphs: textRun.paragraphLayouts,
                columnLeft: column.left,
                columnRight: column.right,
                usedLineHeight: textRun.getUsedLineHeight(),
                highestMetricY: band.highest,
                lowestMetricY: band.lowest,
                viewport: panel.viewport,
                mouseX,
                mouseY,
                handles
            });
        const nextHandle =
            overText && hitHandle
                ? {
                      paragraphIndex: hitHandle.paragraphIndex,
                      side: hitHandle.side
                  }
                : null;
        const changed =
            panel.textHovered !== overText ||
            panel.hoveredHandle?.paragraphIndex !==
                nextHandle?.paragraphIndex ||
            panel.hoveredHandle?.side !== nextHandle?.side;
        panel.textHovered = overText;
        panel.hoveredHandle = nextHandle;
        panel.canvas.classList.toggle('col-resize', nextHandle !== null);
        return changed;
    }

    private bindCanvasInteraction(panel: PreviewPanelInstance): void {
        const { canvas } = panel;
        let draggingPan = false;
        let lastX = 0;
        let lastY = 0;

        canvas.addEventListener('pointerdown', (e: PointerEvent) => {
            if (e.button !== 0 && e.button !== 1) return;
            e.preventDefault();

            const rect = canvas.getBoundingClientRect();
            const localX = e.clientX - rect.left;
            const localY = e.clientY - rect.top;

            // Allow grabbing a paragraph column handle on primary button when
            // not in Space-panning / Space-preview mode.
            if (
                e.button === 0 &&
                !this.isSpacePreviewActive() &&
                !this.host.outlineEditor?.spaceKeyPressed
            ) {
                this.updatePanelHoverState(panel, localX, localY);
                const textRun = this.host.textRunEditor;
                if (panel.hoveredHandle && textRun) {
                    const column = textRun.getEffectiveParagraphColumn();
                    if (column.width > 0) {
                        panel.dragHandle = {
                            paragraphIndex: panel.hoveredHandle.paragraphIndex,
                            side: panel.hoveredHandle.side,
                            startClientX: e.clientX,
                            startLeft: column.left,
                            startWidth: column.width,
                            moved: false
                        };
                        canvas.setPointerCapture?.(e.pointerId);
                        canvas.classList.add('col-resize');
                        this.host.render();
                        return;
                    }
                }
            }

            draggingPan = true;
            lastX = e.clientX;
            lastY = e.clientY;
            canvas.setPointerCapture?.(e.pointerId);
            canvas.classList.add('panning');
        });

        canvas.addEventListener('pointermove', (e: PointerEvent) => {
            if (panel.dragHandle) {
                const drag = panel.dragHandle;
                const textRun = this.host.textRunEditor;
                if (!textRun || !(panel.viewport.scale > 0)) return;
                if (
                    !drag.moved &&
                    Math.abs(e.clientX - drag.startClientX) < 1
                ) {
                    return;
                }
                drag.moved = true;
                const deltaFontX =
                    (e.clientX - drag.startClientX) / panel.viewport.scale;
                const next = computeDraggedParagraphColumn({
                    side: drag.side,
                    startLeft: drag.startLeft,
                    startWidth: drag.startWidth,
                    deltaFontX,
                    upm: window.currentFontModel?.upm
                });
                textRun.setParagraphColumn(next.width, next.left, {
                    silent: true
                });
                return;
            }

            if (draggingPan) {
                const dx = e.clientX - lastX;
                const dy = e.clientY - lastY;
                lastX = e.clientX;
                lastY = e.clientY;
                this.panPrimaryFromPreview(panel, dx, dy);
                return;
            }

            const rect = canvas.getBoundingClientRect();
            const localX = e.clientX - rect.left;
            const localY = e.clientY - rect.top;
            const width =
                (rect.width > 0 ? rect.width : canvas.clientWidth) || 0;
            const height =
                (rect.height > 0 ? rect.height : canvas.clientHeight) || 0;
            if (
                this.updatePanelHoverState(panel, localX, localY, {
                    width,
                    height
                })
            ) {
                this.host.render();
            }
        });

        const endDrag = (e: PointerEvent) => {
            if (panel.dragHandle) {
                const didMove = panel.dragHandle.moved;
                panel.dragHandle = null;
                try {
                    canvas.releasePointerCapture?.(e.pointerId);
                } catch {
                    // Ignore if pointer capture already released.
                }
                if (didMove) {
                    this.host.textRunEditor?.call('layoutchanged');
                }
                const rect = canvas.getBoundingClientRect();
                this.updatePanelHoverState(
                    panel,
                    e.clientX - rect.left,
                    e.clientY - rect.top
                );
                this.host.render();
                return;
            }
            if (!draggingPan) return;
            draggingPan = false;
            canvas.classList.remove('panning');
            try {
                canvas.releasePointerCapture?.(e.pointerId);
            } catch {
                // Ignore if pointer capture already released.
            }
            const rect = canvas.getBoundingClientRect();
            if (
                this.updatePanelHoverState(
                    panel,
                    e.clientX - rect.left,
                    e.clientY - rect.top
                )
            ) {
                this.host.render();
            }
        };
        canvas.addEventListener('pointerup', endDrag);
        canvas.addEventListener('pointercancel', endDrag);

        canvas.addEventListener('pointerleave', () => {
            if (panel.dragHandle || draggingPan) return;
            const changed = panel.textHovered || panel.hoveredHandle !== null;
            panel.textHovered = false;
            panel.hoveredHandle = null;
            canvas.classList.remove('col-resize');
            if (changed) {
                this.host.render();
            }
        });

        canvas.addEventListener(
            'wheel',
            (e: WheelEvent) => {
                e.preventDefault();
                this.handlePanelWheel(panel, e, canvas.getBoundingClientRect());
            },
            { passive: false }
        );

        // Double-click on a paragraph width handle resets to unconstrained width;
        // passive preview never enters outline edit mode.
        canvas.addEventListener('dblclick', (e: MouseEvent) => {
            e.preventDefault();
            e.stopPropagation();
            if (
                this.isSpacePreviewActive() ||
                this.host.outlineEditor?.spaceKeyPressed
            ) {
                return;
            }
            const rect = canvas.getBoundingClientRect();
            this.updatePanelHoverState(
                panel,
                e.clientX - rect.left,
                e.clientY - rect.top
            );
            const textRun = this.host.textRunEditor;
            if (
                panel.hoveredHandle &&
                textRun &&
                textRun.paragraphWidth !== null
            ) {
                textRun.setParagraphWidth(null);
                this.host.render();
            }
        });
    }

    private bindDividerInteraction(
        divider: HTMLDivElement,
        level: 1 | 2
    ): void {
        divider.addEventListener('pointerdown', (e: PointerEvent) => {
            if (e.button !== 0) return;
            e.preventDefault();
            divider.classList.add('dragging');
            divider.setPointerCapture(e.pointerId);

            const startY = e.clientY;
            const totalHeight = Math.max(
                1,
                this.host.container.getBoundingClientRect().height
            );

            let startUpper = 0;
            let startLower = 0;
            if (this.state.kind === 'split-2' && level === 1) {
                startUpper = this.state.ratio0;
                startLower = this.state.ratio1;
            } else if (this.state.kind === 'split-3' && level === 1) {
                startUpper = this.state.ratio0;
                startLower = this.state.ratio1;
            } else if (this.state.kind === 'split-3' && level === 2) {
                startUpper = this.state.ratio1;
                startLower = this.state.ratio2;
            } else {
                divider.classList.remove('dragging');
                return;
            }

            const pairSum = startUpper + startLower;
            const minBound = Math.min(MIN_SPLIT_RATIO, pairSum / 2);

            const onMove = (ev: PointerEvent) => {
                const deltaRatio = (ev.clientY - startY) / totalHeight;
                const nextUpper = clamp(
                    startUpper + deltaRatio,
                    minBound,
                    pairSum - minBound
                );
                const nextLower = pairSum - nextUpper;
                if (this.state.kind === 'split-2' && level === 1) {
                    this.state.ratio0 = nextUpper;
                    this.state.ratio1 = nextLower;
                } else if (this.state.kind === 'split-3' && level === 1) {
                    this.state.ratio0 = nextUpper;
                    this.state.ratio1 = nextLower;
                } else if (this.state.kind === 'split-3' && level === 2) {
                    this.state.ratio1 = nextUpper;
                    this.state.ratio2 = nextLower;
                }
                this.applyFlexLayout();
                this.host.onResize();
                this.host.render();
            };

            const onUp = (ev: PointerEvent) => {
                divider.classList.remove('dragging');
                try {
                    divider.releasePointerCapture(ev.pointerId);
                } catch {
                    // Ignore if pointer capture already released.
                }
                divider.removeEventListener('pointermove', onMove);
                divider.removeEventListener('pointerup', onUp);
                divider.removeEventListener('pointercancel', onUp);
                this.persistState();
            };

            divider.addEventListener('pointermove', onMove);
            divider.addEventListener('pointerup', onUp);
            divider.addEventListener('pointercancel', onUp);
        });
    }
}
