// Glyph Canvas Editor
// Handles canvas-based glyph editing with pan/zoom and text rendering

import { showNotice } from './font-windows/dialogs';
import { runBridgeTransaction } from './bridge-transaction';
import {
    getActivePropertyPanelInputState,
    restoreActivePropertyPanelInput
} from './ui/property-panel-input';
import { createEl as createCanvasEl } from './ui/dom';
import { reportRefusedEdit } from './glyph-canvas/edit-refusal-notice';
import { ContextualPositioningController } from './glyph-canvas/contextual-positioning';
import {
    createAddContextButton,
    refreshCreationMenu
} from './glyph-canvas/positioning-panel';
import {
    getHighestVisibleVerticalMetricValue,
    getLowestVisibleVerticalMetricValue,
    resolveVerticalMetricsForScript
} from './glyph-canvas/vertical-metrics';
import { AxesManager } from './glyph-canvas/variations';
import { FeaturesManager } from './glyph-canvas/features';
import { TextRunEditor } from './glyph-canvas/textrun';
import { userTextBufferHasBeenWritten } from './glyph-canvas/text-buffer-session';
import { lineBaselineY } from './glyph-canvas/text-run-layout';
import {
    computeDraggedParagraphColumn,
    computeVisibleParagraphWidthHandles,
    hitTestParagraphWidthHandles,
    type ParagraphWidthHandleSide,
    type VisibleParagraphWidthHandle
} from './glyph-canvas/paragraph-width-handles';
import { textLayoutControls } from './glyph-canvas/text-layout-controls';
import { EditorTabsController } from './glyph-canvas/editor-tabs';
import { PreviewSplitController } from './glyph-canvas/preview-split';
import {
    MAX_VIEWPORT_SCALE,
    MIN_VIEWPORT_SCALE
} from './glyph-canvas/point-size';
import {
    applyFontPointScreenLock,
    ViewportManager,
    viewportFrameBottom,
    viewportFrameCenterX,
    viewportFrameCenterY,
    viewportFrameRight,
    type ViewportFrame
} from './glyph-canvas/viewport';
import { GlyphCanvasRenderer } from './glyph-canvas/renderer';
import {
    FeatureChangeAnimator,
    snapshotShapedRun
} from './glyph-canvas/feature-change-animator';
import { MeasurementTool } from './glyph-canvas/measurement-tool';
import { StackPreviewAnimator } from './glyph-canvas/stack-preview-animator';
import { get_glyph_name } from './opentype-table-reader';
import { adoptTransferredUint8Array } from './font-compilation';
import fontManager from './font-manager';
import { cloneJsonValue } from './model-helpers';
import {
    OutlineEditor,
    isOutlineEditorInteractiveEditActive,
    notifyGuidePositionCommitted,
    type CanvasEdit
} from './glyph-canvas/outline-editor';
import {
    keepMapped,
    mapDrawingIndices,
    mapItemIndices
} from './glyph-canvas/canvas-selection-remap';
import { transformBoundsWithAffine } from './glyph-path-geometry';
import { applyDrawingOffsetToWorkingCopy } from './x-translation-utils';
import { shortcutKeyToStickyEditTool } from './glyph-canvas/edit-tools';
import {
    isPointerCommandModifier,
    platformUsesCommandKey
} from './keyboard-shortcut-display';
import {
    buildEditViewKerningGroupSide,
    collectKerningGroupMemberships,
    commitKerningGroupMembershipEdit,
    formatKerningGroupKindLabel,
    formatKerningOperandLabel,
    formatTextModeKerningSideTitle,
    renderKerningGroupWidget,
    type KerningGroupChip
} from './glyph-canvas/kerning-group-widget';
import { openKerningGroupPopover } from './glyph-canvas/kerning-group-popover';
import { inspectGlyphKerningGroupStatus } from './skills/managed-kerning-groups';
import { Logger } from './logger';
import { isViewFocused } from './undo-redo-context';
import { editorHealth } from './editor-health-monitor';
import APP_SETTINGS, { isProduction } from './settings';
import { attachTopRowSidebarInterpolation } from './top-row-sidebar-interpolation';
import {
    isStartupStateReady,
    reapplyStartupCursorIfNeeded
} from './state-restore';
import { designspaceToUserspace, userspaceToDesignspace } from './locations';
import type { DesignspaceLocation, UserspaceLocation } from './locations';
import {
    Anchor,
    Component,
    DecomposedAffineTransform,
    FeatureVariationGlyph,
    Glyph,
    Guide,
    Drawing,
    Station,
    isAssociatedFreeDrawing,
    withSuppressedModelRecording
} from './babelfont-model';
import { updateUrlState, encodeLocation } from './url-state';
import { isSyncEnabled } from './state-sync';
import {
    timelineMark,
    timelineSpanEnd,
    timelineSpanStart
} from './perf-timeline';
import { SavedVariationState } from './saved-variation-state';
import { ArrowAdjustableTextInput } from './arrow-adjustable-text-input';
import { InFlightPacer } from './in-flight-pacer';
import { LatestSamplePump } from './latest-sample-pump';
import { DrawingDataNormalizer } from './drawing-data-normalizer';
import {
    buildOrderedKerningPairs,
    collectOperandKerningGroupMemberships,
    kerningGroupListSide,
    getKerningPairValue,
    getOrderedKerningPairKey,
    setKerningPairValueOnStation,
    toStoredKerningValue,
    type KerningContainer
} from './kerning-utils';
import { listOverviewGlyphRecords } from './filesystem-plugins/cloud-glyph-catalog';
import { getPreviewArea } from './window-ui-state';
import {
    applyPasteGlyphsDocument,
    buildGlyphsClipboardDocument,
    buildFontraAxisNameByKey,
    collectClipboardPayloads,
    describePasteResult,
    isTaggedStructuredClipboard,
    parseClipboardPayloads,
    classifyClipboardPayloads,
    readClipboardPayloadsAsync,
    mergeClipboardPayloads,
    serializeFontMastersForClipboard,
    serializeGlyphForClipboard,
    serializePathForClipboard,
    summarizeClipboardDocument,
    writeClipboardDocumentAsync,
    writeClipboardDocumentToDataTransfer,
    type ClipboardPasteKind,
    type ParsedClipboard,
    type PasteGlyphsDocument
} from './clipboard';
import { attachCursorContextMenu } from './tippy-utils';
import { syncModelSidebearingEditToCanvas } from './sidebearing-utils';
import { trackOpenFont } from './edit-target';
import { getUndoRedoContext } from './undo-redo-context';
import { mountModalOverlay } from './ui/confirm-dialog';
import { getCommittedChangeRefreshPromise } from './change-bridge-init';
import { recordLiveTextDiagnostic } from './live-text-diagnostics';
import { QA_CORPUS_READY_EVENT } from './auto-qa/auto-qa-corpus';
import { glyphQaLabels } from './auto-qa/auto-qa-matcher';
import {
    destroyAutoQaTippy,
    renderAutoQaWidget
} from './auto-qa/auto-qa-widget';
import { PATH_FILL_OPACITY_CHANGED_EVENT } from './path-fill-opacity-pref';
import {
    PATH_BOOLEAN_OPERATIONS,
    shouldShowPathBooleanButtons
} from './path-boolean';
import { getRustDocBackend, getRustDocHandle } from './rust-doc-store';

let console: Logger = new Logger('GlyphCanvas');
let latestOpenSessionId: string | null = null;

function syncLatestOpenSessionId(event: Event): void {
    const detail = (event as CustomEvent).detail;
    latestOpenSessionId = detail?.openSessionId || null;
    window.glyphCanvas?.cancelLiveKerningPreview?.();
}

function syncLatestOpenSessionIdFromLifecycle(event: Event): void {
    const detail = (event as CustomEvent).detail;
    if (detail?.phase !== 'fontLoaded') return;
    latestOpenSessionId = detail?.openSessionId || null;
    window.glyphCanvas?.cancelLiveKerningPreview?.();
}

function isPlainNumericInputValue(value: string): boolean {
    return /^[+-]?\d+(?:\.\d+)?$/.test(value.trim());
}

function isNativeEditableClipboardTarget(target: EventTarget | null): boolean {
    const element = target as HTMLElement | null;
    return !!(
        element &&
        (element.tagName === 'INPUT' ||
            element.tagName === 'TEXTAREA' ||
            element.isContentEditable)
    );
}

// Text the user selected in panels or sidebars. Copy must give them that
// text even while the editor or overview view is focused.
function hasNativeTextSelection(): boolean {
    const selection = window.getSelection();
    return (
        !!selection &&
        !selection.isCollapsed &&
        selection.toString().trim() !== ''
    );
}

function abbreviateGlyphNameMiddle(
    glyphName: string,
    maximumLength: number = 20
): string {
    if (glyphName.length <= maximumLength) return glyphName;
    const visibleLength = maximumLength - 3;
    const prefixLength = Math.ceil(visibleLength / 2);
    const suffixLength = visibleLength - prefixLength;
    return `${glyphName.slice(0, prefixLength)}...${glyphName.slice(-suffixLength)}`;
}

function getSharedNumericValue(
    values: number[],
    epsilon = 0.000001
): number | null {
    if (values.length === 0) return null;
    const first = values[0];
    return values.every((value) => Math.abs(value - first) <= epsilon)
        ? first
        : null;
}

type ActivePropertyInputState = {
    fieldKey: string;
    selectionStart: number | null;
    selectionEnd: number | null;
};

/** Proof that the selection was brought in step before it is used. */
type SelectionEdit = {
    begun: CanvasEdit | 'edit-under-way';
    /**
     * Indices in the model of the items that were selected when the edit
     * began. Ask after the last await: a remote edit may move them meanwhile.
     */
    anchors: () => number[];
    components: () => number[];
};
/** A guide in the live model, with the drawing and station it belongs to. */
type FoundGuide = {
    guide: Guide;
    index: number;
    drawing: Drawing;
    station: Station | null;
};
type AnchorPositionField = 'x' | 'y';

type GuidePositionField = 'x' | 'y' | 'angle';

type ComponentTransformField =
    | 'translateX'
    | 'translateY'
    | 'rotation'
    | 'scaleX'
    | 'scaleY'
    | 'skewX'
    | 'skewY';

type ComponentCheckboxState = boolean | 'mixed';

type NormalizedDecomposedTransform = {
    translation: [number, number];
    scale: [number, number];
    rotation: number;
    skew: [number, number];
    order: 'Glyphs' | 'RestOfTheWorld';
};

type DrawingListContextTarget = {
    glyphName: string;
    stationId: string;
    layerId: string | null;
    userspaceLocation: UserspaceLocation | null;
    designLocation: DesignspaceLocation | null;
    isStationBound: boolean;
};

type FeatureVariationAxisRule = {
    min?: number;
    max?: number;
};

type KerningSide = 'first' | 'second';

type TextModeKerningStatus =
    'ready' | 'off-station' | 'bidi-boundary' | 'no-pair';

type TextRunClusterInfo = {
    glyphIndex: number;
    glyphCount: number;
    start: number;
    end: number;
    x: number;
    y?: number;
    width: number;
    lineIndex?: number;
    isRTL: boolean;
    isNewline?: boolean;
};

type TextModeKerningOperand = {
    side: KerningSide;
    kind: 'glyph' | 'group';
    name: string;
    key: string;
    label: string;
    removable: boolean;
    participates: boolean;
    compatible: boolean;
    active: boolean;
};

type TextModeKerningSelection = {
    firstKey: string | null;
    secondKey: string | null;
};

type TextModeKerningContext = {
    status: TextModeKerningStatus;
    message: string;
    isRTL: boolean;
    station: Station | null;
    metrics: Record<string, number> | null;
    firstGlyphName: string | null;
    secondGlyphName: string | null;
    firstCluster: TextRunClusterInfo | null;
    secondCluster: TextRunClusterInfo | null;
    firstOptions: TextModeKerningOperand[];
    secondOptions: TextModeKerningOperand[];
    selectedFirstKey: string | null;
    selectedSecondKey: string | null;
    selectedFirstLabel: string | null;
    selectedSecondLabel: string | null;
    selectedValue: number | null;
    hasSelectedValue: boolean;
};

type TextModeKerningOverlay = {
    minX: number;
    maxX: number;
    topY: number;
    bottomY: number;
    value: number;
};

type TextModeKerningPair = {
    firstKey: string;
    secondKey: string;
    pairKey: string;
};

type TextModeKerningOverlayCacheEntry = {
    adjacencyKey: string;
    firstKeys: string[];
    secondKeys: string[];
    secondCluster: TextRunClusterInfo;
    isRTL: boolean;
    resolvedFirstKey: string | null;
    resolvedSecondKey: string | null;
    value: number | null;
    overlay: TextModeKerningOverlay | null;
};

type TextModeKerningOverlayCache = {
    layoutVersion: number;
    stationId: string;
    overlays: TextModeKerningOverlay[];
    entries: TextModeKerningOverlayCacheEntry[];
    entriesByAdjacencyKey: Map<string, TextModeKerningOverlayCacheEntry>;
    candidatePairToAdjacencyKeys: Map<string, Set<string>>;
};

/** Screen px around the kerning handle that grab it. */
const TEXT_MODE_KERNING_HANDLE_HIT_RADIUS = 10;
/** A kerning write whose compile never lands frees the next one after this. */
const TEXT_MODE_KERNING_WRITE_MAX_WAIT_MS = 300;

/**
 * The editing window follows the pointer as closely as it can: after
 * handling a move it rests for half as long as that took, which still
 * leaves a third of the main thread to compile results and linked windows.
 */
const POINTER_PUMP_OPTIONS = { restRatio: 0.5 };

/** One paced kerning write: the value and the pair it belongs to. */
interface TextModeKerningWrite {
    value: number;
    context: TextModeKerningContext;
    focusCanvas: boolean;
}

type LiveKerningPreviewSession = {
    writeKey: string;
    context: TextModeKerningContext;
    station: Station;
    firstKey: string;
    secondKey: string;
    isRTL: boolean;
    isDrag: boolean;
    focusCanvas: boolean;
    targetValue: number;
    inFlightValue: number;
    shapedValue: number;
    lastPropertyPanelUpdateAt: number;
};

export type LiveKerningPreviewState =
    | { kind: 'idle' }
    | {
          kind: 'awaiting-commit';
          session: LiveKerningPreviewSession;
          commitTimer: number | null;
      }
    | {
          kind: 'compiling';
          session: LiveKerningPreviewSession;
          dirty: boolean;
          commitTimer: number | null;
          fallbackTimer: number;
      };

export type PropertiesUiUpdateState =
    | { kind: 'idle'; generation: number }
    | {
          kind: 'updating';
          generation: number;
          pending: { skipAutoSelectMatchingDrawing: boolean } | null;
      };

function buildTextModeKerningOperandKeys(
    fontModel: Parameters<typeof collectOperandKerningGroupMemberships>[0],
    firstGlyphName: string,
    secondGlyphName: string,
    isRTL: boolean
): {
    firstGroupNames: string[];
    secondGroupNames: string[];
    firstKeys: string[];
    secondKeys: string[];
} {
    const firstGroupNames = collectOperandKerningGroupMemberships(
        fontModel,
        firstGlyphName,
        'first',
        isRTL
    );
    const secondGroupNames = collectOperandKerningGroupMemberships(
        fontModel,
        secondGlyphName,
        'second',
        isRTL
    );
    return {
        firstGroupNames,
        secondGroupNames,
        firstKeys: [
            firstGlyphName,
            ...firstGroupNames.map((name) => `@${name}`)
        ],
        secondKeys: [
            secondGlyphName,
            ...secondGroupNames.map((name) => `@${name}`)
        ]
    };
}

function getTextModeKerningPairKey(
    firstKey: string,
    secondKey: string
): string {
    return getOrderedKerningPairKey(firstKey, secondKey);
}

function getTextModeKerningAdjacencyKey(
    firstCluster: TextRunClusterInfo,
    secondCluster: TextRunClusterInfo
): string {
    return [
        firstCluster.start,
        firstCluster.end,
        secondCluster.start,
        secondCluster.end,
        firstCluster.isRTL ? 'rtl' : 'ltr'
    ].join('\u0000');
}

function buildOrderedTextModeKerningPairs(
    firstKeys: string[],
    secondKeys: string[]
): TextModeKerningPair[] {
    return buildOrderedKerningPairs(firstKeys, secondKeys);
}

function compareLocationMaps(
    left: Record<string, any> | null | undefined,
    right: Record<string, any> | null | undefined,
    axesOrder: string[]
): number {
    for (const tag of axesOrder) {
        const leftValue = Number(left?.[tag] ?? 0);
        const rightValue = Number(right?.[tag] ?? 0);
        const diff = leftValue - rightValue;
        if (Math.abs(diff) > 0.000001) return diff;
    }
    const extraLeftTags = Object.keys(left || {}).filter(
        (tag) => !axesOrder.includes(tag)
    );
    const extraRightTags = Object.keys(right || {}).filter(
        (tag) => !axesOrder.includes(tag)
    );
    const allExtraTags = Array.from(
        new Set([...extraLeftTags, ...extraRightTags])
    ).sort();
    for (const tag of allExtraTags) {
        const leftValue = Number(left?.[tag] ?? 0);
        const rightValue = Number(right?.[tag] ?? 0);
        const diff = leftValue - rightValue;
        if (Math.abs(diff) > 0.000001) return diff;
    }
    return 0;
}

/**
 * Font-space Y band for text caret placement, drag selection, and the I-beam
 * cursor. Extends generously past the drawn caret (1000 … -300) so clicks and
 * drags still hit above/below the word.
 */
const TEXT_INTERACTION_Y_MAX = 1400;
const TEXT_INTERACTION_Y_MIN = -700;
/** Drawn text caret in font space (renderer `drawCursor`). */
const TEXT_CARET_FONT_Y_TOP = 1000;
const TEXT_CARET_FONT_Y_BOTTOM = -300;
const TEXT_CARET_FONT_Y_CENTER =
    (TEXT_CARET_FONT_Y_TOP + TEXT_CARET_FONT_Y_BOTTOM) / 2;
const CURSOR_VIEW_MARGIN = 30;
const BACKSPACE_PRECEDING_GLYPH_COUNT = 2;
const BACKSPACE_SAFE_VIEWPORT_FRACTION = 1 / 5;
const TEXT_INPUT_TYPES = new Set([
    'text',
    'password',
    'email',
    'search',
    'tel',
    'url',
    'number'
]);

type ViewportSnapshot = {
    scale: number;
    panX: number;
    panY: number;
    viewportWidth?: number;
    viewportHeight?: number;
    contentAnchorFontX?: number;
    contentAnchorFontY?: number;
    contentAnchorScreenFractionX?: number;
    contentAnchorScreenFractionY?: number;
};

class GlyphCanvas {
    static COLLAPSED_EDITOR_VIEWPORT_FREEZE_WIDTH = 96;
    private listenerAbortController = new AbortController();
    container: HTMLElement;
    primarySlot: HTMLElement | null = null;
    canvasHost: HTMLElement | null = null;
    canvasStage: HTMLElement | null = null;
    canvas: HTMLCanvasElement | null = null;
    previewSplit: PreviewSplitController | null = null;
    editorTabs: EditorTabsController | null = null;
    contextualPositioning: ContextualPositioningController | null = null;
    previewChromeOpacity: number = 1;
    previewViewportGuide: ViewportFrame | null = null;
    ctx: CanvasRenderingContext2D | null = null;
    outlineEditor: OutlineEditor = new OutlineEditor(this);
    axesManager: AxesManager | null = null;
    featuresManager: FeaturesManager | null = null;
    textRunEditor: TextRunEditor | null = null;
    renderer: GlyphCanvasRenderer | null = null;
    featureChangeAnimator: FeatureChangeAnimator | null = null;
    initialScale: number = 0.2;
    viewportManager: ViewportManager | null = null;
    currentFont: any = null;
    fontBlob: Blob | null = null;
    fontBytes: Uint8Array | null = null;
    sourceGlyphNames: { [gid: number]: string } = {};
    isFocused: boolean = false;
    initialFontLoaded: boolean = false;
    // Open session the last `canvasInitialReady` was sent for. Each open waits
    // for its own signal, so a later open in this window needs one too.
    initialReadyOpenSessionId: string | null = null;
    private fontReplacementEpoch: number = 0;
    blurTimeoutId: any = null; // Delay blur to prevent cursor flicker when clicking sidebar
    mouseX: number = 0;
    mouseY: number = 0;
    glyphBounds: any[] = [];
    fontData: any = null;
    isSliderActive: boolean = false;
    glyphSelectionSequence: number = 0;
    textChangeLastSubsetKey: string = '';
    textChangeCompileGeneration: number = 0;
    textInputFullCompileTimer: any = null; // Deferred full compilation after typing stops
    resizeObserver: ResizeObserver | null = null;
    private propertyPanelClassObserver: MutationObserver | null = null;
    // Track previous container dimensions for resize handling
    lastContainerWidth: number = 0;
    lastContainerHeight: number = 0;
    lastCutoutLeft: number = 0;
    lastCutoutTop: number = 0;
    lastContentFrame: ViewportFrame | null = null;
    lastStableViewportSnapshot: ViewportSnapshot | null = null;
    collapsedViewportSnapshot: ViewportSnapshot | null = null;
    suppressNextViewportResizeAdjustment: boolean = false;
    /**
     * While > 0, keyboard-driven view layout changes keep the text cursor
     * (text mode) or active glyph bbox center (edit mode) on the same
     * screen point instead of re-centering on the canvas midpoint.
     */
    keyboardViewportResizePreservationCount: number = 0;
    private snapshotCurrentViewport(): ViewportSnapshot | null {
        if (!this.viewportManager) return null;
        const contentFrame = this.getCanvasContentFrameAsViewport();
        const viewportWidth =
            contentFrame.width ||
            this.container.clientWidth ||
            this.lastContainerWidth ||
            0;
        const viewportHeight =
            contentFrame.height ||
            this.container.clientHeight ||
            this.lastContainerHeight ||
            0;
        const snapshot: ViewportSnapshot = {
            scale: this.viewportManager.scale,
            panX: this.viewportManager.panX,
            panY: this.viewportManager.panY,
            viewportWidth,
            viewportHeight
        };
        const anchor = this.getResizeViewportAnchorFontPosition(contentFrame);
        if (anchor && viewportWidth > 0 && viewportHeight > 0) {
            const screen = this.viewportManager.fontToScreenCoordinates(
                anchor.x,
                anchor.y
            );
            snapshot.contentAnchorFontX = anchor.x;
            snapshot.contentAnchorFontY = anchor.y;
            snapshot.contentAnchorScreenFractionX =
                (screen.x - contentFrame.left) / viewportWidth;
            snapshot.contentAnchorScreenFractionY =
                (screen.y - contentFrame.top) / viewportHeight;
        }
        return snapshot;
    }
    beginKeyboardViewportResizePreservation(): void {
        this.keyboardViewportResizePreservationCount += 1;
    }
    endKeyboardViewportResizePreservation(): void {
        this.keyboardViewportResizePreservationCount = Math.max(
            0,
            this.keyboardViewportResizePreservationCount - 1
        );
    }
    isKeyboardViewportResizePreservationActive(): boolean {
        return this.keyboardViewportResizePreservationCount > 0;
    }
    /**
     * Content lock point: edit-mode glyph bbox center, otherwise the
     * drawn text caret's vertical center.
     */
    getKeyboardResizeContentAnchorFontPosition(): {
        x: number;
        y: number;
    } | null {
        if (this.outlineEditor?.active) {
            const bboxCenter =
                this.outlineEditor.getBoundingBoxCenterFontPosition();
            if (bboxCenter) return bboxCenter;
        }
        if (this.textRunEditor) {
            return {
                x:
                    this.featureChangeAnimator?.getInterpolatedAnchorFontX() ??
                    this.textRunEditor.cursorX,
                y: TEXT_CARET_FONT_Y_CENTER
            };
        }
        return null;
    }
    /**
     * Resize lock: preferred focus point when it is inside the inset,
     * otherwise a visible point in the text run (edit mode).
     */
    getResizeViewportAnchorFontPosition(
        frame: ViewportFrame
    ): { x: number; y: number } | null {
        const preferred = this.getKeyboardResizeContentAnchorFontPosition();
        if (preferred && this.isFontPointInContentFrame(preferred, frame))
            return preferred;
        if (this.outlineEditor?.active) {
            const visible = this.findVisibleTextRunAnchorFontPosition(
                frame,
                preferred
            );
            if (visible) return visible;
        }
        return preferred;
    }
    private isFontPointInContentFrame(
        fontPosition: { x: number; y: number },
        frame: ViewportFrame
    ): boolean {
        if (!this.viewportManager || frame.width <= 0 || frame.height <= 0)
            return false;
        const screen = this.viewportManager.fontToScreenCoordinates(
            fontPosition.x,
            fontPosition.y
        );
        return (
            screen.x >= frame.left &&
            screen.x <= frame.left + frame.width &&
            screen.y >= frame.top &&
            screen.y <= frame.top + frame.height
        );
    }
    private findVisibleTextRunAnchorFontPosition(
        frame: ViewportFrame,
        preferred: { x: number; y: number } | null
    ): { x: number; y: number } | null {
        const shapedGlyphs = this.textRunEditor?.shapedGlyphs;
        if (!shapedGlyphs || shapedGlyphs.length === 0 || !this.viewportManager)
            return null;
        let best: { x: number; y: number } | null = null;
        let bestDistance = Infinity;
        const frameCenterX = frame.left + frame.width / 2;
        const frameCenterY = frame.top + frame.height / 2;
        for (let index = 0; index < shapedGlyphs.length; index++) {
            const bounds = this.glyphBounds[index];
            const position = this.textRunEditor!._getGlyphPosition(index);
            const fontX = bounds
                ? bounds.x + (bounds.x1 + bounds.x2) / 2
                : position.xPosition + position.xOffset;
            const fontY = bounds
                ? bounds.y + (bounds.y1 + bounds.y2) / 2
                : position.yOffset || 0;
            const fontPosition = { x: fontX, y: fontY };
            if (!this.isFontPointInContentFrame(fontPosition, frame)) continue;
            const screen = this.viewportManager.fontToScreenCoordinates(
                fontX,
                fontY
            );
            const distance = preferred
                ? Math.hypot(fontX - preferred.x, fontY - preferred.y)
                : Math.hypot(screen.x - frameCenterX, screen.y - frameCenterY);
            if (distance < bestDistance) {
                bestDistance = distance;
                best = fontPosition;
            }
        }
        return best;
    }
    private applyContentInsetRelativeLock(
        oldFrame: ViewportFrame,
        newFrame: ViewportFrame,
        fontPosition: { x: number; y: number },
        preZoomScreen?: { x: number; y: number }
    ): void {
        if (
            !this.viewportManager ||
            oldFrame.width <= 0 ||
            oldFrame.height <= 0 ||
            newFrame.width <= 0 ||
            newFrame.height <= 0
        )
            return;
        const screen =
            preZoomScreen ||
            this.viewportManager.fontToScreenCoordinates(
                fontPosition.x,
                fontPosition.y
            );
        const fractionX = (screen.x - oldFrame.left) / oldFrame.width;
        const fractionY = (screen.y - oldFrame.top) / oldFrame.height;
        applyFontPointScreenLock(
            this.viewportManager,
            {
                x: newFrame.left + fractionX * newFrame.width,
                y: newFrame.top + fractionY * newFrame.height
            },
            fontPosition.x,
            fontPosition.y,
            { lockY: true }
        );
    }
    private contentFramesMatch(
        left: ViewportFrame | null,
        right: ViewportFrame
    ): boolean {
        if (!left) return false;
        return (
            left.left === right.left &&
            left.top === right.top &&
            left.width === right.width &&
            left.height === right.height
        );
    }
    /**
     * Edit-mode idle lock: origin (LTR 0,0 / RTL xAdvance,0) unless this
     * packet is a sidebearing edit on the active glyph (bbox center) or a
     * keyed LSB outline/component realignment (advance right edge).
     */
    getIdleViewLockFontPosition(options?: {
        bboxCenter?: boolean;
        rightEdge?: boolean;
    }): {
        x: number;
        y: number;
    } | null {
        if (this.outlineEditor?.active) {
            if (options?.bboxCenter) {
                const bboxCenter =
                    this.outlineEditor.getBoundingBoxCenterFontPosition();
                if (bboxCenter) return bboxCenter;
            } else if (options?.rightEdge) {
                const rightEdge =
                    this.outlineEditor.getEditModeAdvanceRightLockFontPosition();
                if (rightEdge) return rightEdge;
            }
            const origin =
                this.outlineEditor.getEditModeOriginLockFontPosition();
            if (origin) return origin;
        }
        if (this.textRunEditor) return { x: this.textRunEditor.cursorX, y: 0 };
        return null;
    }
    /**
     * True while this canvas owns a live gesture lock (drag or sidebearing
     * burst). Idle committed packets must not capture a viewer lock then.
     */
    shouldSkipIdleViewLock(): boolean {
        return !!(
            this.outlineEditor?.draggingSomething ||
            this.outlineEditor?.isLiveSidebearingInteractionActive?.() ||
            this.isLiveTextModeKerningGestureActive()
        );
    }
    /**
     * True while this window drags the kerning handle or has a kerning
     * write waiting for its compile (a held key, quick taps). The idle
     * viewer lock holds every paint until the next reshape; ticks of a
     * gesture follow each other faster than that, so the lock would be
     * taken again before the canvas ever painted and the text would stand
     * still until the gesture ends. The kerning-only compile keeps the pan
     * steady on its own when no lock is pending.
     */
    isLiveTextModeKerningGestureActive(): boolean {
        return (
            this.textModeKerningHandleDrag !== null ||
            this.textModeKerningWrites.busy
        );
    }
    /**
     * Capture this window's idle viewer lock before a committed packet
     * mutates the canvas (local, remote, undo, or redo). Edit mode locks
     * the active glyph origin, its bbox center for a sidebearing edit on
     * that glyph, or its advance right edge for keyed LSB realignment;
     * text-mode kerning locks the pair's reference glyph; other text-mode
     * packets lock the caret.
     */
    captureIdleViewLock(options?: {
        kerningPair?: boolean;
        bboxCenter?: boolean;
        rightEdge?: boolean;
    }): boolean {
        this.clearIdleViewLock();
        if (this.shouldSkipIdleViewLock() || !this.viewportManager)
            return false;
        if (options?.kerningPair && !this.outlineEditor?.active) {
            this.captureTextModeKerningPanAnchor();
            if (this.textModeKerningPanAnchor) {
                this.pendingIdleViewLock = 'kerning-pair';
                this.idleViewLockScreen = {
                    x: this.textModeKerningPanAnchor.screenX,
                    y: 0
                };
                return true;
            }
        }
        const useBboxCenter =
            !!options?.bboxCenter && !!this.outlineEditor?.active;
        const useRightEdge =
            !useBboxCenter &&
            !!options?.rightEdge &&
            !!this.outlineEditor?.active;
        const fontPosition = this.getIdleViewLockFontPosition({
            bboxCenter: useBboxCenter,
            rightEdge: useRightEdge
        });
        if (!fontPosition) return false;
        this.idleViewLockScreen = this.viewportManager.fontToScreenCoordinates(
            fontPosition.x,
            fontPosition.y
        );
        this.pendingIdleViewLock = 'content';
        this.idleViewLockUsesBbox = useBboxCenter;
        this.idleViewLockUsesRightEdge = useRightEdge;
        return true;
    }
    /**
     * Re-apply a captured idle viewer lock after model sync or reshape.
     */
    reapplyIdleViewLock(): boolean {
        if (!this.pendingIdleViewLock || !this.viewportManager) return false;
        if (this.pendingIdleViewLock === 'kerning-pair') {
            this.applyTextModeKerningPanAdjustment();
            return this.textModeKerningPanAnchor !== null;
        }
        const fontPosition = this.getIdleViewLockFontPosition({
            bboxCenter: this.idleViewLockUsesBbox,
            rightEdge: this.idleViewLockUsesRightEdge
        });
        if (!fontPosition || !this.idleViewLockScreen) return false;
        applyFontPointScreenLock(
            this.viewportManager,
            this.idleViewLockScreen,
            fontPosition.x,
            fontPosition.y,
            { lockY: !!this.outlineEditor?.active }
        );
        return true;
    }
    /**
     * Re-apply and drop an idle viewer lock after reshape. Also clears the
     * local kerning compile flag so a later full compile cannot pan twice.
     */
    consumeIdleViewLockAfterReshape(): boolean {
        if (!this.hasPendingIdleViewLock()) return false;
        this.reapplyIdleViewLock();
        this.clearIdleViewLock();
        this.pendingTextModeKerningCursorAnchor = false;
        return true;
    }
    hasPendingIdleViewLock(): boolean {
        return this.pendingIdleViewLock !== null;
    }
    /**
     * True while a critical apply owns the next paint, or an idle lock is
     * waiting for reshape consume. Stray paints in that window show the
     * pre-lock pan (LSB undo flash).
     */
    shouldDeferCanvasPaint(): boolean {
        return this.renderSuppressed || this.hasPendingIdleViewLock();
    }
    /**
     * Drop a consumed or abandoned idle viewer lock.
     */
    clearIdleViewLock(): void {
        this.pendingIdleViewLock = null;
        this.idleViewLockScreen = null;
        this.idleViewLockUsesBbox = false;
        this.idleViewLockUsesRightEdge = false;
    }
    /**
     * Editing compiles hold an idle viewer lock until reshape. A failed
     * compile never emits `editingFontCompiled`, so drop that lock and paint
     * again instead of leaving the canvas frozen.
     */
    releaseDeferredPaintAfterFailedCompile(): void {
        const hadIdleLock = this.hasPendingIdleViewLock();
        const wasSuppressed = this.renderSuppressed;
        const hadPendingCommittedRepaint = this.hasPendingCommittedRepaint;
        if (!hadIdleLock && !wasSuppressed && !hadPendingCommittedRepaint)
            return;
        this.hasPendingCommittedRepaint = false;
        this.renderSuppressed = false;
        this.clearIdleViewLock();
        this.outlineEditor?.clearPendingSidebearingBboxCenterAnchor?.();
        this.render();
    }
    markPendingCommittedRepaint(): void {
        this.hasPendingCommittedRepaint = true;
    }
    /**
     * Fail-safe for keyboard (and collapse restore) resizes: place the
     * caret / glyph bbox center at a target screen point, clamped inside
     * the current canvas so content cannot stay invisible after reopen.
     */
    ensureKeyboardResizeContentAnchorVisible(
        options: {
            screenFractionX?: number;
            screenFractionY?: number;
        } = {}
    ): boolean {
        if (!this.viewportManager || !this.canvas) return false;
        const frame = this.getCanvasContentFrame();
        const width = frame.width;
        const height = frame.height;
        if (
            width <= GlyphCanvas.COLLAPSED_EDITOR_VIEWPORT_FREEZE_WIDTH ||
            height <= 0
        )
            return false;
        const anchor = this.getKeyboardResizeContentAnchorFontPosition();
        if (!anchor) return false;
        const marginX = Math.min(CURSOR_VIEW_MARGIN, Math.max(8, width / 4));
        const marginY = Math.min(CURSOR_VIEW_MARGIN, Math.max(8, height / 4));
        const currentScreen = this.viewportManager.fontToScreenCoordinates(
            anchor.x,
            anchor.y
        );
        let targetScreenX =
            typeof options.screenFractionX === 'number'
                ? frame.left + options.screenFractionX * width
                : currentScreen.x;
        let targetScreenY =
            typeof options.screenFractionY === 'number'
                ? frame.top + options.screenFractionY * height
                : currentScreen.y;
        targetScreenX = Math.min(
            Math.max(targetScreenX, frame.left + marginX),
            Math.max(frame.left + marginX, frame.left + width - marginX)
        );
        targetScreenY = Math.min(
            Math.max(targetScreenY, frame.top + marginY),
            Math.max(frame.top + marginY, frame.top + height - marginY)
        );
        const alreadyVisible =
            currentScreen.x >= frame.left + marginX &&
            currentScreen.x <= frame.left + width - marginX &&
            currentScreen.y >= frame.top + marginY &&
            currentScreen.y <= frame.top + height - marginY &&
            typeof options.screenFractionX !== 'number' &&
            typeof options.screenFractionY !== 'number';
        if (alreadyVisible) return false;
        applyFontPointScreenLock(
            this.viewportManager,
            { x: targetScreenX, y: targetScreenY },
            anchor.x,
            anchor.y,
            { lockY: true }
        );
        return true;
    }
    freezeViewportForCollapse(
        referenceWidth?: number,
        referenceHeight?: number,
        options?: { force?: boolean }
    ): void {
        if (!this.viewportManager) return;
        // Keep the first freeze for this collapse cycle. Resizer and onResize
        // both call this while the panel is still shrinking; overwriting would
        // replace the pre-collapse scale/pan with a mid-collapse fitted view.
        if (this.collapsedViewportSnapshot && !options?.force) return;
        const width =
            referenceWidth ||
            this.container.clientWidth ||
            this.lastContainerWidth ||
            0;
        const height =
            referenceHeight ||
            this.container.clientHeight ||
            this.lastContainerHeight ||
            0;
        const snapshot = this.snapshotCurrentViewport();
        if (!snapshot) return;
        // Prefer the pre-collapse size so relative caret placement survives
        // reopen into a smaller first-stage panel.
        if (width > 0 && height > 0) {
            snapshot.viewportWidth = width;
            snapshot.viewportHeight = height;
            const anchor = this.getResizeViewportAnchorFontPosition(
                this.getCanvasContentFrameAsViewport()
            );
            if (anchor) {
                const screen = this.viewportManager.fontToScreenCoordinates(
                    anchor.x,
                    anchor.y
                );
                const contentFrame = this.getCanvasContentFrameAsViewport();
                snapshot.contentAnchorFontX = anchor.x;
                snapshot.contentAnchorFontY = anchor.y;
                snapshot.contentAnchorScreenFractionX =
                    contentFrame.width > 0
                        ? (screen.x - contentFrame.left) / contentFrame.width
                        : 0.5;
                snapshot.contentAnchorScreenFractionY =
                    contentFrame.height > 0
                        ? (screen.y - contentFrame.top) / contentFrame.height
                        : 0.5;
            }
        }
        this.collapsedViewportSnapshot = snapshot;
        this.lastStableViewportSnapshot = { ...snapshot };
    }
    private restoreViewportSnapshot(
        snapshot: ViewportSnapshot,
        options: {
            requireFontAnchor?: boolean;
            ensureVisible?: boolean;
            preserveFallbackSnapshot?: boolean;
        } = {}
    ): void {
        if (!this.viewportManager) return;
        const ensureVisible = options.ensureVisible ?? true;
        this.viewportManager.scale = snapshot.scale;
        const hasRelativeAnchor =
            ensureVisible &&
            typeof snapshot.contentAnchorScreenFractionX === 'number' &&
            (!options.requireFontAnchor ||
                typeof snapshot.contentAnchorFontX === 'number');
        if (hasRelativeAnchor) {
            // Place the caret/bbox at the same relative canvas position it
            // had before collapse, clamped into the current (possibly smaller)
            // panel so the first keyboard reopen cannot leave it invisible.
            this.ensureKeyboardResizeContentAnchorVisible({
                screenFractionX: snapshot.contentAnchorScreenFractionX,
                screenFractionY: snapshot.contentAnchorScreenFractionY ?? 0.5
            });
        } else {
            this.viewportManager.panX = snapshot.panX;
            this.viewportManager.panY = snapshot.panY;
            if (ensureVisible) this.ensureKeyboardResizeContentAnchorVisible();
        }
        const current = this.snapshotCurrentViewport();
        this.lastStableViewportSnapshot = options.preserveFallbackSnapshot
            ? {
                  scale: this.viewportManager.scale,
                  panX: this.viewportManager.panX,
                  panY: this.viewportManager.panY,
                  ...(current || {})
              }
            : current;
        this.render();
    }
    restoreViewportAfterCollapse(): void {
        if (!this.viewportManager) return;
        const snapshot =
            this.collapsedViewportSnapshot || this.lastStableViewportSnapshot;
        if (!snapshot) return;
        this.collapsedViewportSnapshot = null;
        this.suppressNextViewportResizeAdjustment = true;
        this.restoreViewportSnapshot(snapshot, {
            requireFontAnchor: true,
            preserveFallbackSnapshot: true
        });
    }
    propertiesSection: HTMLElement | null = null;
    propertyPanel: HTMLElement | null = null;
    leftSidebar: HTMLElement | null = null;
    rightSidebar: HTMLElement | null = null;
    axesSection: HTMLElement | null = null;
    glyphStackLabel: HTMLElement | null = null;
    restoreCanvasFocusAfterPropertyCommit: boolean = false;
    textModeKerningSelection: TextModeKerningSelection = {
        firstKey: null,
        secondKey: null
    };
    textModeKerningSelectionPinned: boolean = false;
    textModeKerningSelectionScopeKey: string | null = null;
    textModeKerningDraftPairKey: string | null = null;
    textModeKerningDraftScopeKey: string | null = null;
    textModeKerningDraftValue: string | null = null;
    textModeKerningOverlayCache: TextModeKerningOverlayCache | null = null;
    /** The pointer is over the kerning handle on the text caret. */
    textModeKerningHandleHovered = false;
    /** The pointer is over a paragraph column width handle. */
    paragraphWidthHandleHovered: {
        paragraphIndex: number;
        side: ParagraphWidthHandleSide;
    } | null = null;
    /** Active drag of a paragraph column width handle (left or right side). */
    paragraphWidthHandleDrag: {
        paragraphIndex: number;
        side: ParagraphWidthHandleSide;
        startClientX: number;
        startLeft: number;
        startWidth: number;
        moved: boolean;
    } | null = null;
    /** A drag of the kerning handle: value = start value ± pointer travel. */
    textModeKerningHandleDrag: {
        startClientX: number;
        startValue: number;
        isRTL: boolean;
        context: TextModeKerningContext;
        writeKey: string;
        /** The value under the pointer; the handle and label show it. */
        target: number;
        /** The value last written to the font. */
        written: number;
        /** The value the shaped text shows (the last compiled write). */
        shaped: number;
    } | null = null;
    private _liveKerningPreview: LiveKerningPreviewState = { kind: 'idle' };
    /**
     * Kerning writes wait for the compile of the previous one, so a held
     * key or a drag renders every step instead of queueing commits.
     */
    private readonly textModeKerningWrites =
        new InFlightPacer<TextModeKerningWrite>(
            (write) => this.applyTextModeKerningWrite(write),
            {
                // Every write is a commit that linked windows apply and
                // compile, so writes keep their pace. A kerning compile
                // takes about as long, so this window loses nothing.
                minGapMs: APP_SETTINGS.LINKED_LIVE_PACE_MS,
                maxWaitMs: TEXT_MODE_KERNING_WRITE_MAX_WAIT_MS
            }
        );
    private textModeKerningCompileListenerArmed = false;
    private textModeKerningCompileListener: (() => void) | null = null;
    /** Canvas pointer moves: drag handling, then hover detection. */
    private readonly pointerMoves = new LatestSamplePump<MouseEvent>(
        (event) => {
            this.onMouseMove(event);
            this.outlineEditor.processScheduledSidebearingDragFrame();
            this.onMouseMoveHover(event);
        },
        POINTER_PUMP_OPTIONS
    );
    /** Pointer moves of a kerning handle drag (a document listener). */
    private readonly kerningHandleMoves = new LatestSamplePump<MouseEvent>(
        (event) => this.moveTextModeKerningHandle(event),
        POINTER_PUMP_OPTIONS
    );
    zoomAnimation: {
        active: boolean;
        currentFrame: number;
        totalFrames: number;
        startScale: number;
        endScale: number;
        centerX: number;
        centerY: number;
        fontX: number;
        fontY: number;
        lockFontPoint: boolean;
    } = {
        active: false,
        currentFrame: 0,
        totalFrames: 0,
        startScale: 0,
        endScale: 0,
        centerX: 0,
        centerY: 0,
        fontX: 0,
        fontY: 0,
        lockFontPoint: false
    };
    private cmdZeroStage1Target: {
        scale: number;
        panX: number;
        panY: number;
    } | null = null;
    private cmdZeroStage1Pending: boolean = false;
    // Internal state properties not in constructor
    measurementKeyPressed: boolean = false;
    isDraggingCanvas: boolean = false;
    isSelectingText: boolean = false;
    lastMouseX: number = 0;
    lastMouseY: number = 0;
    mouseCanvasX: number = 0;
    mouseCanvasY: number = 0;
    cursorVisible: boolean = true;
    private mouseUpFinalization: Promise<void> | null = null;
    private _isPointerDown: boolean = false;
    private _pointerDownGeneration: number = 0;
    // After Cmd+Tab / app switch, browsers often synthesize a Meta keydown (sometimes
    // without a matching keyup). Ignore Cmd/Ctrl activation until a fresh press.
    private commandKeyRequiresFreshPress: boolean = false;
    private altKeyRequiresFreshPress: boolean = false;
    private commandKeyActivationSuppressedUntil: number = 0;
    private altKeyActivationSuppressedUntil: number = 0;
    // Track real browser-window activation. Cmd+Tab often skips reliable blur
    // delivery; document.hasFocus() is the authoritative signal.
    private browserWindowActive: boolean = true;
    private modifierFocusWatchRaf: number | null = null;
    // Measurement tool
    measurementTool!: MeasurementTool; // Initialized in constructor
    // Stack preview animator for component visualization
    stackPreviewAnimator!: StackPreviewAnimator; // Initialized in constructor
    // Auto-pan anchor for text mode (cursor position during axis animation)
    textModeAutoPanAnchorScreen: { x: number; y: number } | null = null;
    /** Kerning reshape: keep firstCluster's visual X (x+dx) screen-stationary. */
    textModeKerningPanAnchor: {
        screenX: number;
        clusterStart: number;
    } | null = null;
    textModeEscapeState: SavedVariationState = new SavedVariationState();
    // Re-apply kerning pan after the compile reshape that follows a kerning write
    pendingTextModeKerningCursorAnchor: boolean = false;
    /**
     * Idle committed-packet viewer lock: keep this canvas's focus point
     * screen-stationary across model sync and reshape.
     */
    private pendingIdleViewLock: 'content' | 'kerning-pair' | null = null;
    private idleViewLockScreen: { x: number; y: number } | null = null;
    private idleViewLockUsesBbox = false;
    private idleViewLockUsesRightEdge = false;
    // Flag to suppress rendering during critical operations (e.g., drawing data swap)
    renderSuppressed: boolean = false;
    hasDeferredRenderRequest: boolean = false;
    private hasPendingCommittedRepaint: boolean = false;
    renderGeneration: number = 0;
    pendingCanvasBackingStoreSync: boolean = false;
    // Generation-fenced state machine for updatePropertiesUI / edit-mode resync
    private _propertiesUiState: PropertiesUiUpdateState = {
        kind: 'idle',
        generation: 0
    };
    private getPropertiesUiState(): PropertiesUiUpdateState {
        if (!this._propertiesUiState) {
            this._propertiesUiState = { kind: 'idle', generation: 0 };
        }
        return this._propertiesUiState;
    }
    get isUpdatingPropertiesUI(): boolean {
        return this.getPropertiesUiState().kind === 'updating';
    }
    private cutInFlight = false;
    private clipboardPasteKind: ClipboardPasteKind = 'empty';
    private handleDrawingFingerprintChanged = (event: Event): void => {
        if (!this.outlineEditor.active) return;
        const detail = (event as CustomEvent).detail;
        const currentGlyphName =
            this.outlineEditor.getDrawingLinkGlyphName() ||
            this.getCurrentGlyphName();
        if (detail?.glyphName && detail.glyphName !== currentGlyphName) return;
        if (isOutlineEditorInteractiveEditActive(this.outlineEditor)) {
            console.log(
                '[DRAG-DEBUG] Skipping updatePropertiesUI from drawingFingerprintChanged during interactive edit'
            );
            return;
        }
        void this.updatePropertiesUI({ skipAutoSelectMatchingDrawing: true });
    };
    /**
     * Copy selected overview glyphs as Counterpunch JSON (whole-glyph payload)
     * plus SVG of paths from each glyph's first foreground drawing.
     */
    private writePreparedOverviewGlyphsToClipboard(
        prepared: NonNullable<
            ReturnType<GlyphCanvas['prepareOverviewGlyphsClipboardWrite']>
        >,
        event?: ClipboardEvent | null
    ): boolean {
        if (event) {
            if (!event.clipboardData) return false;
            event.preventDefault();
            event.stopPropagation();
            writeClipboardDocumentToDataTransfer(
                event.clipboardData,
                prepared.document,
                prepared.svgPaths,
                prepared.fontraOptions
            );
        }
        return true;
    }
    private finalizeOverviewGlyphsClipboardWrite(
        prepared: NonNullable<
            ReturnType<GlyphCanvas['prepareOverviewGlyphsClipboardWrite']>
        >
    ): void {
        console.log(summarizeClipboardDocument(prepared.document));
        this.rememberClipboardPasteKind('glyphs');
    }
    private copySelectedOverviewGlyphsToClipboard(
        event?: ClipboardEvent | null
    ): boolean {
        const prepared = this.prepareOverviewGlyphsClipboardWrite();
        if (
            !prepared ||
            !this.writePreparedOverviewGlyphsToClipboard(prepared, event)
        )
            return false;
        void writeClipboardDocumentAsync(
            prepared.document,
            prepared.svgPaths,
            prepared.fontraOptions
        );
        this.finalizeOverviewGlyphsClipboardWrite(prepared);
        return true;
    }
    rememberClipboardPasteKind(kind: ClipboardPasteKind): void {
        this.clipboardPasteKind = kind;
    }
    async refreshClipboardPasteKind(): Promise<void> {
        const payloads = await readClipboardPayloadsAsync();
        if (payloads.length === 0) return;
        this.rememberClipboardPasteKind(classifyClipboardPayloads(payloads));
    }
    canCopyFocusedClipboardSelection(): boolean {
        return this.canCutFocusedClipboardSelection();
    }
    canCutFocusedClipboardSelection(): boolean {
        const overviewFocused = isViewFocused('view-overview');
        const editorFocused = isViewFocused('view-editor');
        if (overviewFocused) {
            return (
                (window.glyphOverviewInstance?.getSelectedGlyphNames?.()
                    .length || 0) > 0
            );
        }
        if (!editorFocused) return false;
        if (this.outlineEditor.active)
            return this.outlineEditor.hasCopyableSelection();
        return !!this.textRunEditor?.hasSelection?.();
    }
    canPasteFocusedClipboard(): boolean {
        if (!fontManager.currentFont) return false;
        const kind = this.clipboardPasteKind;
        if (kind === 'glyphs') return isViewFocused('view-overview');
        if (kind === 'selection')
            return isViewFocused('view-editor') && this.outlineEditor.active;
        if (kind === 'text')
            return isViewFocused('view-editor') && !this.outlineEditor.active;
        return false;
    }
    copyFocusedClipboardSelection(): boolean {
        const overviewFocused = isViewFocused('view-overview');
        const editorFocused = isViewFocused('view-editor');
        if (overviewFocused)
            return this.copySelectedOverviewGlyphsToClipboard();
        if (editorFocused && this.outlineEditor.active)
            return this.outlineEditor.copySelectionToClipboard();
        if (
            editorFocused &&
            !this.outlineEditor.active &&
            this.textRunEditor?.hasSelection?.()
        ) {
            void this.textRunEditor.copySelection();
            return true;
        }
        return false;
    }
    async pasteFocusedClipboard(): Promise<void> {
        await this.refreshClipboardPasteKind();
        if (!this.canPasteFocusedClipboard()) return;
        const overviewFocused = isViewFocused('view-overview');
        const editorFocused = isViewFocused('view-editor');
        if (editorFocused && !this.outlineEditor.active && this.textRunEditor) {
            await this.textRunEditor.paste();
            return;
        }
        if (!overviewFocused && !(editorFocused && this.outlineEditor.active))
            return;
        const payloads = await readClipboardPayloadsAsync();
        const parsed = parseClipboardPayloads(payloads);
        if (!parsed) return;
        this.applyParsedClipboardPaste(parsed, null);
    }
    async cutFocusedClipboardSelection(
        event?: ClipboardEvent | null
    ): Promise<boolean> {
        if (this.cutInFlight) return false;
        this.cutInFlight = true;
        try {
            const overviewFocused = isViewFocused('view-overview');
            const editorFocused = isViewFocused('view-editor');
            if (overviewFocused)
                return await this.cutSelectedOverviewGlyphs(event);
            if (editorFocused && this.outlineEditor.active)
                return await this.outlineEditor.cutSelectionToClipboard(event);
            if (
                editorFocused &&
                !this.outlineEditor.active &&
                this.textRunEditor?.hasSelection?.()
            ) {
                event?.preventDefault();
                event?.stopPropagation();
                await this.textRunEditor.cutSelection();
                return true;
            }
            return false;
        } finally {
            this.cutInFlight = false;
        }
    }
    private prepareOverviewGlyphsClipboardWrite(): {
        document: NonNullable<ReturnType<typeof buildGlyphsClipboardDocument>>;
        svgPaths: ReturnType<typeof serializePathForClipboard>[];
        fontraOptions: {
            glyphCodePoints: Record<string, number[]>;
            axisNameByKey: Record<string, string>;
        };
        selectedNames: string[];
    } | null {
        const overview = window.glyphOverviewInstance;
        const selectedNames = overview?.getSelectedGlyphNames?.() || [];
        if (selectedNames.length === 0) return null;
        const fontModel = fontManager.currentFont?.fontModel;
        if (!fontModel?.findGlyph) return null;
        const glyphs = [];
        const svgPaths = [];
        for (const name of selectedNames) {
            const glyph = fontModel.findGlyph(name);
            if (!glyph) continue;
            glyphs.push(serializeGlyphForClipboard(glyph));
            const drawing = (glyph.drawings || []).find(
                (candidate: Drawing) => !candidate.is_background
            );
            if (!drawing) continue;
            for (const shape of drawing.shapes || []) {
                if (shape.isPath?.())
                    svgPaths.push(serializePathForClipboard(shape.asPath()));
            }
        }
        const document = buildGlyphsClipboardDocument(
            glyphs,
            serializeFontMastersForClipboard(fontModel)
        );
        if (!document) return null;
        const glyphCodePoints: Record<string, number[]> = {};
        for (const glyph of glyphs) {
            const modelGlyph = fontModel.findGlyph(glyph.name);
            if (
                modelGlyph &&
                Array.isArray(modelGlyph.codepoints) &&
                modelGlyph.codepoints.length > 0
            )
                glyphCodePoints[glyph.name] = [...modelGlyph.codepoints];
        }
        return {
            document,
            svgPaths,
            fontraOptions: {
                glyphCodePoints,
                axisNameByKey: buildFontraAxisNameByKey(fontModel.axes || [])
            },
            selectedNames
        };
    }
    /**
     * Copy selected overview glyphs, then delete them without the confirm
     * dialog (paste restores the glyphs).
     */
    private async cutSelectedOverviewGlyphs(
        event?: ClipboardEvent | null
    ): Promise<boolean> {
        const fontBefore = window.currentFontModel;
        const prepared = this.prepareOverviewGlyphsClipboardWrite();
        if (
            !prepared ||
            !this.writePreparedOverviewGlyphsToClipboard(prepared, event)
        )
            return false;
        const asyncWrite = writeClipboardDocumentAsync(
            prepared.document,
            prepared.svgPaths,
            prepared.fontraOptions
        );
        if (!event && !(await asyncWrite)) {
            window.alert?.('Unable to write the clipboard.');
            return false;
        }
        if (window.currentFontModel !== fontBefore) return false;
        this.finalizeOverviewGlyphsClipboardWrite(prepared);
        if (!fontBefore?.deleteGlyphs) return false;
        try {
            fontBefore.deleteGlyphs(
                prepared.document.glyphs.map((g) => g.name)
            );
        } catch (error) {
            console.error('Failed to delete cut glyphs', error);
            reportRefusedEdit(error);
            return false;
        }
        return true;
    }
    /**
     * Route a parsed clipboard document using view `.focused` gating.
     * `event` is set for the sync path (still need preventDefault); null when
     * the paste event was already claimed for an async ClipboardItem read.
     */
    private applyParsedClipboardPaste(
        parsed: ParsedClipboard,
        event: ClipboardEvent | null
    ): void {
        this.rememberClipboardPasteKind(parsed.kind);
        if (!this.canPasteFocusedClipboard()) {
            this.claimEvent(event);
            return;
        }
        if (parsed.kind === 'glyphs') {
            this.claimEvent(event);
            this.pasteWholeGlyphsDocument(parsed.document);
            return;
        }
        this.outlineEditor.pasteFromParsedClipboard(parsed, event);
    }
    /**
     * Paste whole-glyph clipboard data as always-new glyphs in the overview.
     * Build under recording suppression (insert after namesake), then record
     * each glyph once (full snapshot). `recordAdd` also syncs `glyphOrder`
     * from the model so Yjs / overview keep that insert position — same path
     * as duplicateGlyph / addGlyph.
     */
    private pasteWholeGlyphsDocument(document: PasteGlyphsDocument): void {
        const fontModel = fontManager.currentFont?.fontModel;
        if (!fontModel) {
            window.alert?.('No font open.');
            return;
        }
        const bridge = window.patchSyncEngine;
        const overview = window.glyphOverviewInstance;
        const selectAndRevealCreatedGlyphs = (names: string[]) => {
            if (typeof overview?.selectAndRevealGlyphNames === 'function')
                overview.selectAndRevealGlyphNames(names);
            else overview?.queueSelectGlyphsByNames?.(names);
        };
        let selectionQueuedForBridgeRefresh = false;
        const rawGlyphs = fontManager.currentFont?.babelfontData?.glyphs;
        const beforeGlyphData = Array.isArray(rawGlyphs)
            ? new Set(rawGlyphs)
            : null;
        const rollbackAddedGlyphs = (): void => {
            if (!beforeGlyphData || !Array.isArray(rawGlyphs)) return;
            let removed = false;
            for (let i = rawGlyphs.length - 1; i >= 0; i--) {
                if (!beforeGlyphData.has(rawGlyphs[i])) {
                    rawGlyphs.splice(i, 1);
                    removed = true;
                }
            }
            if (removed) fontModel.invalidateReverseComponentIndex?.();
        };
        let result;
        try {
            result = runBridgeTransaction(
                bridge,
                'Paste glyphs',
                null,
                {
                    compileChangeSource: 'keyboard-outline',
                    compileEditType: null
                },
                () => {
                    const pasteResult = withSuppressedModelRecording(() =>
                        applyPasteGlyphsDocument(document, {
                            font: fontModel,
                            glyphExists: (name) =>
                                typeof fontModel._hasKnownGlyphName ===
                                'function'
                                    ? fontModel._hasKnownGlyphName(name)
                                    : !!fontModel.findGlyph?.(name)
                        })
                    );
                    if (pasteResult.error) rollbackAddedGlyphs();
                    else {
                        let recordedGlyph = false;
                        for (const name of pasteResult.createdGlyphNames) {
                            const glyph = fontModel.findGlyph?.(name);
                            if (
                                glyph &&
                                typeof bridge?.recordAdd === 'function'
                            ) {
                                bridge.recordAdd(
                                    ['glyphs', name],
                                    glyph.toJSON()
                                );
                                recordedGlyph = true;
                            }
                        }
                        // The bridge emits the authoritative identity refresh when the
                        // transaction ends. Queue selection before that refresh rather
                        // than racing it with a second local overview sync.
                        if (
                            recordedGlyph &&
                            pasteResult.createdGlyphNames.length > 0
                        ) {
                            selectAndRevealCreatedGlyphs(
                                pasteResult.createdGlyphNames
                            );
                            selectionQueuedForBridgeRefresh = true;
                        }
                    }
                    return pasteResult;
                }
            );
        } catch (error) {
            rollbackAddedGlyphs();
            selectionQueuedForBridgeRefresh = false;
            reportRefusedEdit(error);
            return;
        }
        if (result.error) {
            console.warn(result.error);
            window.alert?.(result.error);
            return;
        }
        if (result.warnings?.length) window.alert?.(result.warnings.join('\n'));
        if (result.createdGlyphNames.length > 0) {
            // Update immediately for local feedback. The queued reveal token
            // also survives the bridge's later authoritative refresh.
            const glyphData = listOverviewGlyphRecords({
                fontJson: fontManager.currentFont?.babelfontData as
                    Record<string, unknown> | null | undefined,
                hydratedGlyphs: fontModel.glyphs
            }).map((glyph) => ({
                id: glyph.id,
                name: glyph.name,
                codepoints: glyph.codepoints
            }));
            if (typeof overview?.syncGlyphs === 'function') {
                void overview.syncGlyphs(glyphData).then(() => {
                    if (!selectionQueuedForBridgeRefresh)
                        selectAndRevealCreatedGlyphs(result.createdGlyphNames);
                });
            } else if (!selectionQueuedForBridgeRefresh)
                selectAndRevealCreatedGlyphs(result.createdGlyphNames);
            if (selectionQueuedForBridgeRefresh) {
                // The bridge refresh runs after its transaction settles. Reveal
                // again only when that authoritative refresh is complete, so
                // its scroll restoration cannot undo the paste reveal.
                void getCommittedChangeRefreshPromise().then(() => {
                    selectAndRevealCreatedGlyphs(result.createdGlyphNames);
                });
            }
        }
        console.log(describePasteResult(result));
    }
    private scheduleSparseTextCompileIfNeeded(): void {
        if (!fontManager?.isHydrationSparse?.() || !fontManager.isReady?.())
            return;
        const text = this.textRunEditor?.textBuffer || '';
        if (!text || !fontManager.needsEditingCompileForText?.(text)) return;
        this.textChangeLastSubsetKey = '';
        this.onTextChange();
    }
    private _fontModelSyncRafId: number | null = null;
    _lastCompiledAxesSignature: Array<
        [string, unknown, unknown, unknown, boolean]
    > | null = null;
    _lastCompiledSubsetKey: string | null = null;
    _lastCompiledTopologyVersion: number | null = null;
    private _lastPropertyPanelSignature: string | null = null;
    _suppressCursorMovedPropertyPanelUpdate = false;
    private handleQaCorpusReady = (): void => {
        this._lastPropertyPanelSignature = null;
        this.updatePropertyPanel();
    };
    private handlePathFillOpacityChanged = (): void => {
        this.render();
    };
    private handlePreviewSplitChanged = (): void => {
        if (isStartupStateReady()) {
            this.editorTabs?.onUserTabContentOrLayoutChanged();
        }
    };
    private handleGlyphCanvasViewportChanged = (): void => {
        if (isStartupStateReady()) {
            this.editorTabs?.onUserViewportChanged();
        }
    };
    private handleFontModelSync = (): void => {
        this.invalidateTextModeKerningOverlayCache();
        this.scheduleSparseTextCompileIfNeeded();
        this.clearTextModeKerningDraft();
        if (this.outlineEditor.active || !this.propertyPanel) return;
        if (typeof requestAnimationFrame !== 'function') {
            this.updatePropertyPanel();
            this.render();
            return;
        }
        if (this._fontModelSyncRafId !== null) return;
        this._fontModelSyncRafId = requestAnimationFrame(() => {
            this._fontModelSyncRafId = null;
            if (this.outlineEditor.active || !this.propertyPanel) return;
            this.updatePropertyPanel();
            this.render();
        });
    };
    constructor(containerId: string) {
        this.container = document.getElementById(containerId)!;
        if (!this.container) {
            console.error(`Container ${containerId} not found`);
            return;
        }
        // Initialize measurement tool
        this.measurementTool = new MeasurementTool(this);
        // Initialize stack preview animator
        this.stackPreviewAnimator = new StackPreviewAnimator(this);
        this.axesManager = new AxesManager();
        this.featuresManager = new FeaturesManager();
        this.textRunEditor = new TextRunEditor(
            this.featuresManager,
            this.axesManager
        );
        this.featureChangeAnimator = new FeatureChangeAnimator(() => {
            if (this.renderer) this.render();
        });
        this.init();
    }
    init(): void {
        this.container.replaceChildren();
        this.primarySlot = createCanvasEl('div', 'glyph-canvas-primary-slot');
        this.container.appendChild(this.primarySlot);
        this.canvasHost = createCanvasEl('div', 'glyph-canvas-viewport');
        this.primarySlot.appendChild(this.canvasHost);
        // Create canvas element
        this.canvas = document.createElement('canvas');
        this.canvas.style.width = '100%';
        this.canvas.style.height = '100%';
        this.canvas.style.display = 'block';
        this.canvas.style.cursor = 'default';
        this.canvas.style.outline = 'none'; // Remove focus outline
        this.canvas.tabIndex = 0; // Make canvas focusable
        this.canvas.dataset.hasContextMenu = 'true';
        this.mountCanvasElement();
        this.propertyPanel = createCanvasEl('div', 'glyph-property-panel');
        this.primarySlot.appendChild(this.propertyPanel);
        this.previewSplit = new PreviewSplitController(this);
        this.editorTabs = new EditorTabsController(this);
        this.contextualPositioning = new ContextualPositioningController(this);
        this.outlineEditor.canvas = this.canvas;
        this.syncCanvasBackingStore();
        const cutout = this.getCanvasCutoutFrame();
        this.lastContainerWidth = cutout.width;
        this.lastContainerHeight = cutout.height;
        this.lastCutoutLeft = cutout.left;
        this.lastCutoutTop = cutout.top;
        this.lastContentFrame = this.getCanvasContentFrameAsViewport();
        // Set initial scale and position with deterministic values
        // Using fixed values instead of getBoundingClientRect() for consistency
        this.viewportManager = new ViewportManager(
            this.initialScale,
            100 + cutout.left, // Fixed horizontal pan, offset into the chrome cutout
            250 + cutout.top // Fixed vertical pan
        );
        this.renderer = new GlyphCanvasRenderer(
            this.canvas,
            this,
            this.viewportManager,
            this.textRunEditor!
        );
        // Set up event listeners
        this.setupEventListeners();
        window.addEventListener(
            QA_CORPUS_READY_EVENT,
            this.handleQaCorpusReady
        );
        window.addEventListener(
            PATH_FILL_OPACITY_CHANGED_EVENT,
            this.handlePathFillOpacityChanged
        );
        window.addEventListener(
            'previewSplitChanged',
            this.handlePreviewSplitChanged
        );
        window.addEventListener(
            'glyphCanvasViewportChanged',
            this.handleGlyphCanvasViewportChanged
        );
        // Initial render
        this.previewSplit?.restore();
        this.render();
        this.textRunEditor!.init();
    }
    /**
     * Match the canvas bitmap to the host CSS size × device pixel ratio.
     * Assigning `canvas.width` clears the buffer, so skip when the size is
     * unchanged, and postpone reallocation while paint is deferred.
     */
    syncCanvasBackingStore(): boolean {
        if (!this.canvas) return false;
        const dpr = window.devicePixelRatio || 1;
        const measurementTarget =
            this.canvasStage || this.canvasHost || this.container;
        const nextWidth = measurementTarget.clientWidth * dpr;
        const nextHeight = measurementTarget.clientHeight * dpr;
        const sizeUnchanged =
            this.canvas.width === (nextWidth | 0) &&
            this.canvas.height === (nextHeight | 0);
        this.canvas.style.width = '100%';
        this.canvas.style.height = '100%';
        if (sizeUnchanged) {
            this.pendingCanvasBackingStoreSync = false;
            return false;
        }
        if (this.shouldDeferCanvasPaint()) {
            this.pendingCanvasBackingStoreSync = true;
            return false;
        }
        this.canvas.width = nextWidth;
        this.canvas.height = nextHeight;
        this.ctx = this.canvas.getContext('2d');
        this.ctx!.scale(dpr, dpr);
        this.pendingCanvasBackingStoreSync = false;
        return true;
    }
    /**
     * Hoist the bitmap behind app chrome when the full editor shell is present.
     * Jest fixtures only have a test container, so the canvas stays in-host.
     */
    private usesFullWindowCanvas(): boolean {
        return !!(
            document.querySelector('.toolbar') &&
            document.querySelector('.container')
        );
    }
    private mountCanvasElement(): void {
        if (!this.canvas || !this.canvasHost) return;
        if (!this.usesFullWindowCanvas()) {
            this.canvasHost.appendChild(this.canvas);
            document.body.classList.remove('has-full-window-glyph-canvas');
            return;
        }
        let stage = document.getElementById('glyph-canvas-stage');
        if (!stage) {
            stage = document.createElement('div');
            stage.id = 'glyph-canvas-stage';
            document.body.insertBefore(stage, document.body.firstChild);
        }
        this.canvasStage = stage;
        stage.appendChild(this.canvas);
        document.body.classList.add('has-full-window-glyph-canvas');
    }
    /**
     * Editor hole in canvas CSS pixels: the current chrome cutout, including
     * the overlay property panel.
     */
    getCanvasCutoutFrame(premeasuredCanvasRect?: DOMRect): ViewportFrame {
        const canvasRect =
            premeasuredCanvasRect ?? this.canvas?.getBoundingClientRect();
        const holeEl = this.primarySlot || this.container;
        const holeRect = holeEl?.getBoundingClientRect();
        const host = this.canvasHost || this.container;
        const canvasWidth =
            (canvasRect && canvasRect.width > 0 ? canvasRect.width : 0) ||
            host?.clientWidth ||
            this.container?.clientWidth ||
            0;
        const canvasHeight =
            (canvasRect && canvasRect.height > 0 ? canvasRect.height : 0) ||
            host?.clientHeight ||
            this.container?.clientHeight ||
            0;
        const holeValid = !!(
            holeRect &&
            holeRect.width > 0 &&
            holeRect.height > 0
        );
        if (!canvasRect || canvasWidth <= 0 || canvasHeight <= 0) {
            return {
                left: 0,
                top: 0,
                width: canvasWidth,
                height: canvasHeight
            };
        }
        if (!holeValid) {
            // Width-collapsed chrome hides `.view-content`, so the hole is
            // 0×0. Keep the last camera instead of 0 (freeze + stretched
            // bitmap) or the whole window (paint over Overview).
            const widthCollapsed = !!(
                this.container?.closest?.('.collapsed-width') ||
                document
                    .getElementById('view-editor')
                    ?.classList.contains('collapsed-width')
            );
            if (
                widthCollapsed &&
                this.lastContainerWidth > 0 &&
                this.lastContainerHeight > 0
            ) {
                return {
                    left: this.lastCutoutLeft,
                    top: this.lastCutoutTop,
                    width: this.lastContainerWidth,
                    height: this.lastContainerHeight
                };
            }
            return {
                left: 0,
                top: 0,
                width: canvasWidth,
                height: canvasHeight
            };
        }
        return {
            left: holeRect.left - canvasRect.left,
            top: holeRect.top - canvasRect.top,
            width: holeRect.width,
            height: holeRect.height
        };
    }
    /**
     * Screen-fixed dotted rectangle for Space preview, in canvas CSS pixels.
     * Small uses the editor view box minus the overlay property panel;
     * Medium and Full use the canvas drawing slot (cutout minus that panel).
     */
    getPreviewViewportGuide(): ViewportFrame {
        if (getPreviewArea() !== 'small')
            return this.getCanvasContentFrameAsViewport();
        const canvasRect = this.canvas?.getBoundingClientRect();
        const viewRect = document
            .getElementById('view-editor')
            ?.getBoundingClientRect();
        if (
            !canvasRect ||
            canvasRect.width <= 0 ||
            canvasRect.height <= 0 ||
            !viewRect ||
            viewRect.width <= 0 ||
            viewRect.height <= 0
        )
            return this.getCanvasContentFrameAsViewport();
        const panelInset = this.getPropertyPanelBottomInset(viewRect.height);
        return {
            left: viewRect.left - canvasRect.left,
            top: viewRect.top - canvasRect.top,
            width: viewRect.width,
            height: Math.max(0, viewRect.height - panelInset)
        };
    }
    private getCanvasContentFrameAsViewport(): ViewportFrame {
        const frame = this.getCanvasContentFrame();
        return {
            left: frame.left,
            top: frame.top,
            width: frame.width,
            height: frame.height
        };
    }
    private getPropertyPanelBottomInset(maxHeight: number): number {
        const panel = this.propertyPanel;
        const panelHidden = !panel || panel.classList.contains('hidden');
        if (panelHidden) return 0;
        return Math.min(
            Math.max(0, panel.getBoundingClientRect().height),
            Math.max(0, maxHeight)
        );
    }
    /**
     * Usable camera box in canvas CSS pixels: the chrome cutout minus the
     * overlay property panel at the bottom. Hidden panels contribute no
     * bottom inset. Pointer mapping still uses the full canvas
     * `getBoundingClientRect()`.
     */
    getCanvasContentFrame(): {
        left: number;
        top: number;
        right: number;
        bottom: number;
        width: number;
        height: number;
    } {
        const canvasRect = this.canvas?.getBoundingClientRect();
        const cutout = this.getCanvasCutoutFrame(canvasRect);
        const bottomInset = this.getPropertyPanelBottomInset(cutout.height);
        const canvasWidth =
            (canvasRect && canvasRect.width > 0 ? canvasRect.width : 0) ||
            cutout.left + cutout.width;
        const canvasHeight =
            (canvasRect && canvasRect.height > 0 ? canvasRect.height : 0) ||
            cutout.top + cutout.height;
        const width = Math.max(0, cutout.width);
        const height = Math.max(0, cutout.height - bottomInset);
        return {
            left: cutout.left,
            top: cutout.top,
            right: Math.max(0, canvasWidth - cutout.left - width),
            bottom: Math.max(0, canvasHeight - cutout.top - height),
            width,
            height
        };
    }
    setPreviewMode(active: boolean): void {
        const wasActive = this.outlineEditor.isPreviewMode;
        this.outlineEditor.isPreviewMode = active;
        if (active && !wasActive) {
            this.previewViewportGuide = this.getPreviewViewportGuide();
            this.applyPreviewChrome(0);
        } else if (!active && wasActive) this.applyPreviewChrome(1);
        else this.render();
    }
    private applyPreviewChrome(opacity: number): void {
        this.previewChromeOpacity = opacity;
        if (opacity === 1) this.previewViewportGuide = null;
        this.applyPreviewChromeOpacity();
        this.render();
    }
    private applyPreviewChromeOpacity(): void {
        document.documentElement.style.setProperty(
            '--preview-chrome-opacity',
            String(this.previewChromeOpacity)
        );
        this.applyPreviewChromeClasses();
    }
    private applyPreviewChromeClasses(): void {
        const keepPreviewVisuals =
            this.outlineEditor.isPreviewMode || this.previewChromeOpacity < 1;
        const area = getPreviewArea();
        const fadeChrome = keepPreviewVisuals && area !== 'small';
        document.body.classList.toggle('preview-mode-chrome', fadeChrome);
        document.body.classList.remove(
            'preview-area-small',
            'preview-area-medium',
            'preview-area-full'
        );
        if (fadeChrome) document.body.classList.add(`preview-area-${area}`);
    }
    getPreviewFillAlpha(): number {
        return Math.max(0, Math.min(1, 1 - this.previewChromeOpacity));
    }
    restoreCanvasKeyboardFocus(): void {
        if (!isViewFocused('view-editor') || !this.canvas) return;
        this.canvas.focus({ preventScroll: true });
    }
    private handlePreviewAreaChanged = (): void => {
        if (this.outlineEditor.isPreviewMode || this.previewChromeOpacity < 1)
            this.previewViewportGuide = this.getPreviewViewportGuide();
        this.applyPreviewChromeClasses();
        this.render();
    };
    setupEventListeners(): void {
        window.addEventListener(
            'drawingFingerprintChanged',
            this.handleDrawingFingerprintChanged
        );
        window.addEventListener('fontModelSync', this.handleFontModelSync);
        window.addEventListener(
            'editorPreviewAreaChanged',
            this.handlePreviewAreaChanged
        );
        // Mouse events for panning
        // Pointer moves go through the pump: a drag must not keep the main
        // thread busy with input alone, or compile results and linked
        // windows wait until the pointer stops. Every other pointer event
        // first handles a move that is still waiting.
        this.canvas!.addEventListener('mousedown', (e) => {
            // A text selection left in a panel would otherwise win the
            // next copy over the outline selection.
            window.getSelection()?.removeAllRanges();
            this.pointerMoves.flush();
            this._isPointerDown = true;
            const pointerDownGeneration = ++this._pointerDownGeneration;
            const mouseDownPromise = this.onMouseDown(e);
            // PM-46: Seed the drag baseline without snap/slide/render side
            // effects, both synchronously (when onSingleClick starts the drag
            // before awaiting) and once onMouseDown resolves if still pressed.
            this.outlineEditor.seedDragBaseline(e);
            void mouseDownPromise.then(() => {
                if (
                    this._isPointerDown &&
                    this._pointerDownGeneration === pointerDownGeneration
                )
                    this.outlineEditor.seedDragBaseline(e);
            });
        });
        this.canvas!.addEventListener('mousemove', (e) =>
            this.pointerMoves.push(e)
        );
        this.canvas!.addEventListener('mouseup', (e) => {
            this._isPointerDown = false;
            this.pointerMoves.flush();
            void this.onMouseUp(e);
        });
        this.canvas!.addEventListener('mouseleave', (e) => {
            this._isPointerDown = false;
            this.pointerMoves.flush();
            this.onMouseLeave(e);
        });
        this.canvas!.addEventListener('contextmenu', (e) => {
            this.updateMouseCanvasPositionAndHitTest(e);
            this.outlineEditor.onContextMenu(e);
        });
        // Wheel event for zooming
        this.canvas!.addEventListener('wheel', (e) => this.onWheel(e), {
            passive: false
        });
        // Keyboard events for cursor and text input
        this.canvas!.addEventListener('keydown', (e) => {
            this.syncBrowserWindowActiveState();
            if (!this.shouldHandleEditorCanvasKeyEvent(e)) return;
            console.log(
                'keydown:',
                e.key,
                e.code,
                'metaKey:',
                e.metaKey,
                'spaceKeyPressed:',
                this.outlineEditor.spaceKeyPressed
            );
            // Cmd/Ctrl/Alt+Tab is an OS app switch — drop command drawing immediately
            // so guides are not left armed while the window is backgrounded.
            if (this.isOsAppSwitcherTabEvent(e)) {
                this.clearModifierDrawingForWindowDeactivation();
                return;
            }
            // Track Tab for the measurement tool and keep focus on the canvas
            if (e.key === 'Tab' && !e.defaultPrevented) {
                e.preventDefault();
                if (!this.measurementKeyPressed) {
                    this.measurementKeyPressed = true;
                    this.measurementTool.handleMeasurementKeyPress();
                    this.render();
                }
            }
            this.onKeyDown(e);
            this.noteModifierPointerOrKeyEvent(e);
            if (e.key === 'Shift') {
                this.outlineEditor.setShiftKeyPressed(true);
            }
            if (e.key === 'Alt') {
                // Duplicate non-repeat Alt while already down = missed keyup /
                // synthetic re-entry after Cmd+Tab. Do not keep drawing aids on.
                if (this.outlineEditor.altKeyPressed && !e.repeat)
                    this.clearModifierDrawingForWindowDeactivation();
                else if (this.shouldIgnoreAltKeyActivation())
                    this.altKeyRequiresFreshPress = false;
                else this.outlineEditor.setAltKeyPressed(true);
            }
            if (this.isCommandDrawingModifierKey(e)) {
                // Live probe showed Cmd+Tab loses Meta keyup and later delivers a
                // fresh (!repeat) Meta keydown while cmdKeyPressed is still true.
                // hasFocus/blur never flip, so focus watchers cannot clear this —
                // treat duplicate non-repeat modifier keydowns as stale and clear.
                if (this.outlineEditor.cmdKeyPressed && !e.repeat)
                    this.clearModifierDrawingForWindowDeactivation();
                else if (this.shouldIgnoreCommandKeyActivation())
                    this.commandKeyRequiresFreshPress = false;
                else {
                    this.outlineEditor.setCommandKeyPressed(true);
                    this.updateCursorStyle();
                    this.render();
                }
            }
        });
        this.canvas!.addEventListener('keyup', (e) => {
            if (!this.shouldHandleEditorCanvasKeyEvent(e)) return;
            console.log(
                'keyup:',
                e.key,
                e.code,
                'metaKey:',
                e.metaKey,
                'spaceKeyPressed:',
                this.outlineEditor.spaceKeyPressed
            );
            // Track Tab release (plain Tab only — not OS app switching)
            if (
                e.key === 'Tab' &&
                !e.defaultPrevented &&
                !this.isOsAppSwitcherTabEvent(e)
            ) {
                e.preventDefault();
                this.measurementKeyPressed = false;
                this.measurementTool.handleMeasurementKeyRelease();
                this.updateCursorStyle(); // Update cursor immediately
                this.render();
            }
            // Track Space key release
            if (e.code === 'Space') {
                console.log(
                    '  -> Releasing Space key, active:',
                    this.outlineEditor.active
                );
                if (this.outlineEditor.active) {
                    // In edit mode, handle space as preview mode toggle
                    this.outlineEditor.onSpaceKeyReleased();
                } else {
                    // In text mode, handle space with delay logic
                    console.log('  -> Calling textRunEditor.handleKeyUp');
                    this.textRunEditor!.handleKeyUp(e);
                }
            }
            if (e.key === 'Shift') {
                this.outlineEditor.setShiftKeyPressed(false);
            }
            if (e.key === 'Alt') {
                this.altKeyRequiresFreshPress = false;
                this.outlineEditor.setAltKeyPressed(false);
            }
            if (this.isCommandDrawingModifierKey(e)) {
                this.commandKeyRequiresFreshPress = false;
                this.outlineEditor.setCommandKeyPressed(false);
                this.updateCursorStyle();
                this.render();
            }
            this.noteModifierPointerOrKeyEvent(e);
            this.outlineEditor.onKeyUp(e);
        });
        // Reset command-drawing modifiers whenever the browser window deactivates
        // or reactivates. Cmd+Tab does not deliver a Tab key event to the page, and
        // window blur/visibility alone are unreliable on macOS — sync from hasFocus().
        const { signal } = this.listenerAbortController;
        const syncBrowserWindowActiveState = () => {
            this.syncBrowserWindowActiveState();
        };
        window.addEventListener('blur', syncBrowserWindowActiveState, {
            signal
        });
        window.addEventListener('focus', syncBrowserWindowActiveState, {
            signal
        });
        document.addEventListener(
            'visibilitychange',
            syncBrowserWindowActiveState,
            { signal }
        );
        window.addEventListener('pagehide', syncBrowserWindowActiveState, {
            signal
        });
        window.addEventListener('pageshow', syncBrowserWindowActiveState, {
            signal
        });
        document.addEventListener('freeze', syncBrowserWindowActiveState, {
            signal
        });
        document.addEventListener('resume', syncBrowserWindowActiveState, {
            signal
        });
        this.browserWindowActive = this.isBrowserWindowActive();
        // Also reset when canvas loses focus
        this.canvas!.addEventListener('blur', () => {
            this.measurementKeyPressed = false;
            this.isDraggingCanvas = false;
            this.outlineEditor.cancelQueuedKeyboardPreviewMoves();
            this.outlineEditor.setCommandKeyPressed(false);
            // Space keyup does not arrive after focus leaves the canvas.
            if (this.outlineEditor.spaceKeyPressed) {
                this.outlineEditor.onSpaceKeyReleased();
                this.outlineEditor.spaceKeyPressed = false;
            }
        });
        const addActiveCanvasDocumentListener = <
            K extends keyof DocumentEventMap
        >(
            type: K,
            handler: (e: DocumentEventMap[K]) => void
        ) => {
            document.addEventListener(
                type,
                (e) => {
                    if (
                        window.glyphCanvas !== this ||
                        isNativeEditableClipboardTarget(e.target)
                    )
                        return;
                    handler(e);
                },
                { capture: true, signal }
            );
        };
        // Outline shortcuts stay available while another editor control has focus.
        addActiveCanvasDocumentListener('keydown', (e) => {
            if (
                !isViewFocused('view-editor') ||
                document.activeElement === this.canvas ||
                !this.shouldForwardUnfocusedEditorShortcut(e)
            )
                return;
            this.claimEvent(e);
            this.onKeyDown(e);
        });
        // Outline / overview paste: use `.focused` for view routing. Drawing paste
        // additionally requires active glyph editing; outlineEditor.active alone
        // is not a view target because a glyph tab can stay active in overview.
        // Chromium web custom formats (Fontra) need async clipboard.read().
        addActiveCanvasDocumentListener('paste', (e) => {
            const syncPayloads = collectClipboardPayloads(e.clipboardData);
            const syncParsed = parseClipboardPayloads(syncPayloads);
            if (syncParsed) this.rememberClipboardPasteKind(syncParsed.kind);
            if (isTaggedStructuredClipboard(syncParsed)) {
                if (!this.canPasteFocusedClipboard()) {
                    if (
                        isViewFocused('view-overview') ||
                        isViewFocused('view-editor')
                    )
                        this.claimEvent(e);
                    return;
                }
                this.applyParsedClipboardPaste(syncParsed!, e);
                return;
            }
            if (
                !isViewFocused('view-overview') &&
                !isViewFocused('view-editor')
            )
                return;
            // Claim before await so default insertion cannot race Fontra.
            this.claimEvent(e);
            void (async () => {
                const asyncPayloads = await readClipboardPayloadsAsync();
                const merged = mergeClipboardPayloads(
                    asyncPayloads,
                    syncPayloads
                );
                this.rememberClipboardPasteKind(
                    classifyClipboardPayloads(merged)
                );
                if (!this.canPasteFocusedClipboard()) return;
                const parsed = parseClipboardPayloads(merged);
                if (!parsed) return;
                this.applyParsedClipboardPaste(parsed, null);
            })();
        });
        // Outline / overview copy: route by `.focused`, not outlineEditor.active.
        addActiveCanvasDocumentListener('copy', (e) => {
            if (hasNativeTextSelection()) return;
            if (isViewFocused('view-overview')) {
                this.copySelectedOverviewGlyphsToClipboard(e);
                return;
            }
            if (isViewFocused('view-editor'))
                this.outlineEditor.copyToClipboardEvent(e);
        });
        // Cut often has no DOM selection, so Chromium may not fire a `cut`
        // event. Handle Cmd/Ctrl+X on keydown, and still listen for `cut`.
        addActiveCanvasDocumentListener('cut', (e) => {
            void this.cutFocusedClipboardSelection(e);
        });
        addActiveCanvasDocumentListener('keydown', (e) => {
            const cmdKey = e.metaKey || e.ctrlKey;
            if (
                !cmdKey ||
                e.altKey ||
                e.shiftKey ||
                e.key.toLowerCase() !== 'x' ||
                !this.canCutFocusedClipboardSelection()
            )
                return;
            this.claimEvent(e);
            void this.cutFocusedClipboardSelection();
        });
        // Capture Tab at the document level while the editor view is focused so
        // browser focus traversal cannot move to other HTML elements first.
        document.addEventListener(
            'keydown',
            (e) => {
                if (window.glyphCanvas !== this) return;
                // Cmd/Ctrl/Alt+Tab belongs to the OS app switcher — never claim it
                // for the measurement tool, and drop any armed command drawing.
                if (this.isOsAppSwitcherTabEvent(e)) {
                    this.clearModifierDrawingForWindowDeactivation();
                    return;
                }
                if (!this.shouldHandleMeasurementTabGlobally(e)) return;
                this.claimEvent(e);
                this.focusCanvasForMeasurementTab();
                if (!this.measurementKeyPressed) {
                    this.measurementKeyPressed = true;
                    this.measurementTool.handleMeasurementKeyPress();
                    this.updateCursorStyle();
                    this.render();
                }
            },
            { capture: true, signal }
        );
        document.addEventListener(
            'keyup',
            (e) => {
                if (window.glyphCanvas !== this) return;
                if (e.key !== 'Tab' || !this.measurementKeyPressed) return;
                const isEditorFocused = isViewFocused('view-editor');
                const activeElement =
                    document.activeElement as HTMLElement | null;
                const isCanvasActive = activeElement === this.canvas;
                if (!isCanvasActive && !isEditorFocused) return;
                this.claimEvent(e);
                this.focusCanvasForMeasurementTab();
                this.measurementKeyPressed = false;
                this.measurementTool.handleMeasurementKeyRelease();
                this.updateCursorStyle();
                this.render();
            },
            { capture: true, signal }
        );
        // Global Escape key handler (works even when sliders have focus)
        // Only active when editor view is focused
        // Note: Settings panel escape is handled in theme-switcher.js with capture phase
        document.addEventListener(
            'keydown',
            (e) => {
                // Block all input during stack preview animation
                if (this.stackPreviewAnimator.isInputBlocked()) {
                    e.preventDefault();
                    e.stopPropagation();
                    return;
                }
                if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey) {
                    // Check if stack preview is active first
                    if (
                        this.stackPreviewAnimator.isActive &&
                        !this.stackPreviewAnimator.isAnimating
                    ) {
                        e.preventDefault();
                        e.stopPropagation();
                        this.stackPreviewAnimator.reverseAnimation();
                        return;
                    }
                    if (!this.outlineEditor.active) {
                        this.handleTextModeEscapeKey(e);
                        return;
                    }
                    this.outlineEditor.onEscapeKey(e);
                }
            },
            { signal }
        );
        // Intercept browser Find while the canvas owns keyboard focus.
        document.addEventListener(
            'keydown',
            (e) => {
                if (
                    !(e.metaKey || e.ctrlKey) ||
                    e.shiftKey ||
                    e.altKey ||
                    e.key.toLowerCase() !== 'f' ||
                    document.activeElement !== this.canvas
                )
                    return;
                this.claimEvent(e);
                window.findGlyphDialog.open({
                    selectionMode: 'multiple',
                    confirmLabel: 'Insert',
                    searchMemoryKey: 'find-glyphs',
                    onConfirm: (glyphNames) => {
                        const tokenText = glyphNames
                            .map((glyphName) => `/${glyphName}`)
                            .join(' ');
                        this.textRunEditor?.insertText(`${tokenText} `);
                    },
                    onClose: () => this.focusCanvasNextTick()
                });
            },
            { capture: true, signal }
        );
        // Cmd+Alt+S handler with capture phase to activate stack preview
        document.addEventListener(
            'keydown',
            (e) => {
                // Use code instead of key because Alt+S produces '‚' on macOS
                if ((e.metaKey || e.ctrlKey) && e.altKey && e.code === 'KeyS') {
                    console.log('[GlyphCanvas] Cmd+Alt+S detected', {
                        key: e.key,
                        code: e.code,
                        metaKey: e.metaKey,
                        ctrlKey: e.ctrlKey,
                        altKey: e.altKey,
                        outlineEditorActive: this.outlineEditor.active,
                        stackPreviewActive: this.stackPreviewAnimator.isActive,
                        stackPreviewAnimating:
                            this.stackPreviewAnimator.isAnimating
                    });
                    // Check if editing view is active and in editing mode
                    const isEditorFocused = isViewFocused('view-editor');
                    console.log('[GlyphCanvas] Editor focus check:', {
                        isEditorFocused,
                        outlineEditorActive: this.outlineEditor.active
                    });
                    if (isEditorFocused && this.outlineEditor.active) {
                        e.preventDefault();
                        e.stopPropagation();
                        if (
                            !this.stackPreviewAnimator.isActive &&
                            !this.stackPreviewAnimator.isAnimating
                        ) {
                            console.log(
                                '[GlyphCanvas] Starting stack preview mode'
                            );
                            this.stackPreviewAnimator.startAnimation();
                        } else if (
                            this.stackPreviewAnimator.isActive &&
                            !this.stackPreviewAnimator.isAnimating
                        ) {
                            console.log(
                                '[GlyphCanvas] Closing stack preview mode'
                            );
                            this.stackPreviewAnimator.reverseAnimation();
                        } else {
                            console.log(
                                '[GlyphCanvas] Stack preview already active or animating'
                            );
                        }
                    } else {
                        console.log(
                            '[GlyphCanvas] Not starting stack preview - editor not focused or not active'
                        );
                    }
                }
            },
            { signal }
        );
        document.addEventListener(
            'keydown',
            (e) => {
                if ((e.metaKey || e.ctrlKey) && e.altKey && e.code === 'KeyL') {
                    const editorView = document.querySelector('#view-editor');
                    const isEditorFocused =
                        !!editorView &&
                        editorView.classList.contains('focused');
                    if (!isEditorFocused || !this.outlineEditor.active) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const summaryLinkButton =
                        this.propertiesSection?.querySelector(
                            '.editor-drawing-link-summary-toggle'
                        ) as HTMLButtonElement | null;
                    summaryLinkButton?.click();
                }
            },
            { capture: true, signal }
        );
        document.addEventListener(
            'keydown',
            (e) => {
                if ((e.metaKey || e.ctrlKey) && e.altKey && e.code === 'KeyG') {
                    if (!isViewFocused('view-editor')) return;
                    e.preventDefault();
                    e.stopPropagation();
                    this.outlineEditor.toggleGuidelinesVisible();
                }
            },
            { signal }
        );
        // Focus/blur for cursor blinking
        this.canvas!.addEventListener('focus', () => this.onFocus());
        this.canvas!.addEventListener('blur', () => this.onBlur());
        // Window resize
        window.addEventListener('resize', () => this.onResize(), { signal });
        // Viewport resize (window and splitters) plus overlay chrome (property
        // panel). The panel does not change the host box, so observe it too.
        this.resizeObserver = new ResizeObserver(() => this.onResize());
        this.resizeObserver.observe(this.canvasHost || this.container);
        if (this.propertyPanel) {
            this.resizeObserver.observe(this.propertyPanel);
            this.propertyPanelClassObserver = new MutationObserver(() =>
                this.onResize()
            );
            this.propertyPanelClassObserver.observe(this.propertyPanel, {
                attributes: true,
                attributeFilter: ['class']
            });
        }
        // Sidebar click handlers to restore canvas focus in editor mode
        this.setupSidebarFocusHandlers();
        this.setupAxesManagerEventHandlers();
        this.featuresManager!.on('change', async () => {
            console.log(
                '[GlyphCanvas]',
                'Features changed, re-running Stage 2 shaping'
            );
            // Re-run Stage 2 only (apply new feature settings to existing glyphs).
            // Layout closure ensures all substituted glyphs are already in the editing font,
            // so no compile is needed for feature toggles.
            console.log(
                '[GlyphCanvas]',
                'Re-running Stage 2 with updated features (no font recompilation needed)'
            );
            const textRun = this.textRunEditor!;
            const fromSelectedIndex = textRun.selectedGlyphIndex;
            const fromSnapshot = snapshotShapedRun(
                textRun.shapedGlyphs,
                textRun.glyphNameBuffer
            );
            const fromAnchor = this.getViewportAnchorFontPosition();
            const fromAnchorScreen = this.viewportManager
                ? this.viewportManager.fontToScreenCoordinates(
                      fromAnchor.x,
                      fromAnchor.y
                  )
                : null;
            if (!this.outlineEditor.active)
                this.textModeAutoPanAnchorScreen = fromAnchorScreen;
            this.textRunEditor!.shapeStage2WithBiDiRuns();
            // Build cluster map and update cursor position
            this.textRunEditor!.buildClusterMap();
            this.textRunEditor!.updateCursorVisualPosition();
            if (this.outlineEditor.active) {
                if (textRun.selectedGlyphIndex >= textRun.shapedGlyphs.length) {
                    textRun.selectedGlyphIndex = Math.max(
                        0,
                        textRun.shapedGlyphs.length - 1
                    );
                }
                await this.syncEditModeGlyphAfterTextMutation();
            }
            const toAnchor = this.getViewportAnchorFontPosition();
            const started = this.featureChangeAnimator?.begin(
                fromSnapshot,
                snapshotShapedRun(
                    textRun.shapedGlyphs,
                    textRun.glyphNameBuffer
                ),
                {
                    fromSelectedIndex,
                    toSelectedIndex: textRun.selectedGlyphIndex,
                    editMode:
                        this.outlineEditor.active &&
                        !this.outlineEditor.isPreviewMode,
                    viewportAnchor:
                        fromAnchorScreen && this.viewportManager
                            ? {
                                  screenX: fromAnchorScreen.x,
                                  screenY: fromAnchorScreen.y,
                                  fromFontX: fromAnchor.x,
                                  fromFontY: fromAnchor.y,
                                  toFontX: toAnchor.x,
                                  toFontY: toAnchor.y,
                                  lockY: this.outlineEditor.active
                              }
                            : null
                }
            );
            if (!this.outlineEditor.active && !started) {
                this.applyTextModeAutoPanAdjustment();
                this.textModeAutoPanAnchorScreen = null;
            } else if (!this.outlineEditor.active && started)
                this.textModeAutoPanAnchorScreen = null;
            this.render();
        });
        this.setupTextEditorEventHandlers();
    }
    setupSidebarFocusHandlers(): void {
        // Add event listeners to both sidebars to restore canvas focus when clicked in editor mode
        const leftSidebar = document.getElementById('glyph-properties-sidebar');
        const rightSidebar = document.getElementById('glyph-editor-sidebar');
        const restoreFocus = (e: MouseEvent) => {
            // Don't restore focus if clicking on text input fields
            const target = e.target as HTMLElement;
            if (target && this.isTextInputElement(target)) return;
            // Always restore focus to canvas when clicking sidebar
            setTimeout(() => this.canvas!.focus(), 0);
        };
        if (leftSidebar)
            leftSidebar.addEventListener('mousedown', restoreFocus);
        if (rightSidebar)
            rightSidebar.addEventListener('mousedown', restoreFocus);
    }
    isTextInputElement(element: HTMLElement): boolean {
        if (!element) return false;
        const tagName = element.tagName?.toLowerCase();
        if (tagName === 'textarea' || tagName === 'select') return true;
        if (tagName !== 'input') return false;
        const type = (element as HTMLInputElement).type?.toLowerCase();
        return !type || TEXT_INPUT_TYPES.has(type);
    }
    /**
     * Command drawing must never stay armed across browser-window deactivation
     * (Cmd+Tab, etc.). Tab itself is not delivered to the page by macOS, so we
     * key off document.hasFocus() / visibility and poll while modifiers are down.
     */
    private isBrowserWindowActive(): boolean {
        return document.visibilityState === 'visible' && document.hasFocus();
    }
    syncBrowserWindowActiveState(): void {
        const active = this.isBrowserWindowActive();
        if (active === this.browserWindowActive) {
            // Event delivery can be flaky: re-assert clear while inactive.
            if (!active) this.clearModifierDrawingForWindowDeactivation();
            return;
        }
        this.browserWindowActive = active;
        if (!active) {
            this.clearModifierDrawingForWindowDeactivation();
            this.isDraggingCanvas = false;
            this.outlineEditor.onBlur();
            if (this.canvas) {
                this.canvas.style.cursor = this.outlineEditor.active
                    ? 'default'
                    : 'text';
            }
            return;
        }
        this.resetModifiersAfterWindowActivation();
    }
    private isOsAppSwitcherTabEvent(e: KeyboardEvent): boolean {
        return e.key === 'Tab' && (e.metaKey || e.ctrlKey || e.altKey);
    }
    private clearModifierDrawingForWindowDeactivation(): void {
        const wasCommandPressed = this.outlineEditor.cmdKeyPressed;
        const wasAltPressed = this.outlineEditor.altKeyPressed;
        const wasMeasuring = this.measurementKeyPressed;
        this.stopModifierFocusWatch();
        this.outlineEditor.setCommandKeyPressed(false);
        this.outlineEditor.setAltKeyPressed(false);
        this.outlineEditor.setShiftKeyPressed(false);
        this.armModifierKeyFocusSuppression();
        if (wasMeasuring) {
            this.measurementKeyPressed = false;
            this.measurementTool.handleMeasurementKeyRelease();
        }
        if (wasCommandPressed || wasAltPressed || wasMeasuring) {
            this.updateCursorStyle();
            this.render();
        }
    }
    private armModifierKeyFocusSuppression(): void {
        this.commandKeyRequiresFreshPress = true;
        this.altKeyRequiresFreshPress = true;
        // Cover delayed synthetic Meta events after focus returns.
        const suppressUntil = performance.now() + 1000;
        this.commandKeyActivationSuppressedUntil = suppressUntil;
        this.altKeyActivationSuppressedUntil = suppressUntil;
    }
    private resetModifiersAfterWindowActivation(): void {
        this.clearModifierDrawingForWindowDeactivation();
        // Beat synthetic Meta keydowns that race after the focus/visibility event.
        for (const delayMs of [0, 50, 100, 250, 500]) {
            window.setTimeout(() => {
                if (!this.isBrowserWindowActive()) return;
                this.outlineEditor.setCommandKeyPressed(false);
                this.outlineEditor.setAltKeyPressed(false);
            }, delayMs);
        }
    }
    /** macOS Control is the context-menu modifier, not command drawing. */
    private isCommandDrawingModifierKey(e: KeyboardEvent): boolean {
        if (e.key === 'Meta') return true;
        return e.key === 'Control' && !platformUsesCommandKey();
    }
    private shouldForwardUnfocusedEditorShortcut(e: KeyboardEvent): boolean {
        const command = e.metaKey || e.ctrlKey;
        if (
            command &&
            (e.key === '=' || e.key === '+' || e.key === '-' || e.key === '0')
        )
            return true;
        if (!this.outlineEditor.active) return false;
        if (command && e.code === 'KeyB') return true;
        if (command && e.key.toLowerCase() === 'a' && !e.shiftKey && !e.altKey)
            return true;
        if (
            !command &&
            !e.altKey &&
            !e.repeat &&
            shortcutKeyToStickyEditTool(e.key)
        )
            return true;
        if (
            e.key === 'ArrowLeft' ||
            e.key === 'ArrowRight' ||
            e.key === 'ArrowUp' ||
            e.key === 'ArrowDown' ||
            e.key === 'Delete' ||
            e.key === 'Backspace'
        )
            return true;
        return false;
    }
    private shouldIgnoreCommandKeyActivation(): boolean {
        return (
            !this.isBrowserWindowActive() ||
            this.commandKeyRequiresFreshPress ||
            performance.now() < this.commandKeyActivationSuppressedUntil
        );
    }
    private shouldIgnoreAltKeyActivation(): boolean {
        return (
            !this.isBrowserWindowActive() ||
            this.altKeyRequiresFreshPress ||
            performance.now() < this.altKeyActivationSuppressedUntil
        );
    }
    private noteModifierPointerOrKeyEvent(
        e: Pick<KeyboardEvent | MouseEvent, 'metaKey' | 'ctrlKey' | 'altKey'>
    ): void {
        // Authoritative sync from event modifier flags. After Cmd+Tab, keyup is
        // often lost while hasFocus/blur never change — mouse/key events still
        // report the real metaKey/ctrlKey/altKey state.
        if (this.outlineEditor.cmdKeyPressed && !isPointerCommandModifier(e)) {
            this.outlineEditor.setCommandKeyPressed(false);
            this.armModifierKeyFocusSuppression();
        }
        if (this.outlineEditor.altKeyPressed && !e.altKey) {
            this.outlineEditor.setAltKeyPressed(false);
            this.altKeyRequiresFreshPress = true;
            this.altKeyActivationSuppressedUntil = performance.now() + 1000;
        }
        // Do not drop the fresh-press latch during the post-focus suppress window;
        // early mousemove events would otherwise re-arm Cmd drawing too soon.
        if (performance.now() < this.commandKeyActivationSuppressedUntil)
            return;
        if (!isPointerCommandModifier(e))
            this.commandKeyRequiresFreshPress = false;
        if (
            performance.now() >= this.altKeyActivationSuppressedUntil &&
            !e.altKey
        )
            this.altKeyRequiresFreshPress = false;
    }
    /** Poll hasFocus() while Cmd/Alt drawing is armed — blur events are unreliable. */
    startModifierFocusWatch(): void {
        if (this.modifierFocusWatchRaf != null) return;
        const tick = () => {
            this.modifierFocusWatchRaf = null;
            if (
                !this.outlineEditor.cmdKeyPressed &&
                !this.outlineEditor.altKeyPressed
            )
                return;
            if (!this.isBrowserWindowActive()) {
                this.syncBrowserWindowActiveState();
                return;
            }
            this.modifierFocusWatchRaf = window.requestAnimationFrame(tick);
        };
        this.modifierFocusWatchRaf = window.requestAnimationFrame(tick);
    }
    stopModifierFocusWatch(): void {
        if (this.modifierFocusWatchRaf == null) return;
        window.cancelAnimationFrame(this.modifierFocusWatchRaf);
        this.modifierFocusWatchRaf = null;
    }
    private shouldHandleMeasurementTabGlobally(event: KeyboardEvent): boolean {
        if (event.key !== 'Tab') return false;
        // Leave Cmd/Ctrl/Alt+Tab to the OS app switcher.
        if (this.isOsAppSwitcherTabEvent(event)) return false;
        const target = event.target as HTMLElement | null;
        if (target && this.isTextInputElement(target)) return false;
        const isEditorFocused = isViewFocused('view-editor');
        const activeElement = document.activeElement as HTMLElement | null;
        const isCanvasActive = activeElement === this.canvas;
        return isCanvasActive || isEditorFocused;
    }
    private focusCanvasForMeasurementTab(): void {
        if (!this.canvas || document.activeElement === this.canvas) return;
        this.canvas.focus({ preventScroll: true });
    }
    private focusCanvasForTextModeKerning(): void {
        if (this.outlineEditor.active) return;
        this.focusCanvasForMeasurementTab();
    }
    shouldBlockTextEditingDuringLoopAnimation(e: KeyboardEvent): boolean {
        if (!this.axesManager?.isLoopAnimating || this.outlineEditor.active)
            return false;
        if (e.metaKey || e.ctrlKey) return false;
        if (e.key === 'Backspace' || e.key === 'Delete') return true;
        if (e.code === 'Space') return true;
        return e.key.length === 1;
    }
    setupAxesManagerEventHandlers(): void {
        this.axesManager!.on('sliderMouseDown', async () => {
            // Ensure a full compile (with features/kerning) exists before
            // axis changes, since HarfBuzz shaping during slider animation
            // depends on GPOS/kerning tables being present in the font.
            await fontManager.ensureFullEditingCompile();
            this.outlineEditor.onSliderMouseDown();
            // Also capture text mode cursor position for auto-panning
            if (!this.outlineEditor.active && this.textRunEditor) {
                const selectedStationId = this.textRunEditor.selectedStationId;
                if (
                    this.axesManager &&
                    this.textModeEscapeState.save(
                        selectedStationId,
                        this.axesManager.variationSettings
                    )
                ) {
                    console.log(
                        '[GlyphCanvas] Saved previous text mode state for Escape:',
                        {
                            stationId: selectedStationId,
                            settings: this.axesManager.variationSettings
                        }
                    );
                }
                this.textRunEditor.selectedStationId = null;
                this.updateStationSelection();
                this.captureTextModeAutoPanAnchor();
            }
        });
        this.axesManager!.on('sliderMouseUp', async () => {
            console.log('[GlyphCanvas] sliderMouseUp event triggered');
            if (this.outlineEditor.active) {
                console.log(
                    '[GlyphCanvas] Calling outlineEditor.onSliderMouseUp()'
                );
                await this.outlineEditor.onSliderMouseUp();
            } else {
                await this.finalizeTextModeSliderInteraction();
                // In text editing mode, restore focus to canvas
                // Clear auto-pan anchor if animation is already complete
                if (!this.axesManager!.isAnimating)
                    this.textModeAutoPanAnchorScreen = null;
                setTimeout(() => this.canvas!.focus(), 0);
            }
        });
        this.axesManager!.on('textFieldAnimationComplete', async () => {
            // Skip drawing selection during loop animation (play button)
            if (this.axesManager!.isLoopAnimating) return;
            // Handle drawing selection after text field change animation completes
            if (this.outlineEditor.active) {
                await this.outlineEditor.autoSelectMatchingDrawing();
                this.outlineEditor.isInterpolating = false;
                this.render();
            }
        });
        this.axesManager!.on('animationInProgress', () => {
            // In text mode, reshape with HarfBuzz and apply auto-pan together (skip render in shapeText)
            if (!this.outlineEditor.active) {
                this.textRunEditor!.shapeText(true); // Skip render - we'll render after auto-pan
                this.applyTextModeAutoPanAdjustment();
                this.render(); // Single render after both HarfBuzz and auto-pan are updated
            } else {
                // The worker response updates both the active outline and
                // HarfBuzz together at one immutable interpolation location.
                this.outlineEditor.animationInProgress();
            }
        });
        this.axesManager!.on('animationComplete', async () => {
            try {
                console.log('[GlyphCanvas] animationComplete event triggered', {
                    isInterpolating: this.outlineEditor.isInterpolating,
                    isDrawingSwitchAnimating:
                        this.outlineEditor.isDrawingSwitchAnimating,
                    isSliderActive: this.axesManager!.isSliderActive
                });
            } catch (e) {
                console.error(
                    '[GlyphCanvas] ERROR in animationComplete initial logging:',
                    e
                );
            }
            // If we were animating a drawing switch, restore the target drawing data
            if (this.outlineEditor.isDrawingSwitchAnimating) {
                console.log(
                    '[GlyphCanvas] Animation complete - calling restoreTargetDrawingDataAfterAnimating()'
                );
                this.outlineEditor.restoreTargetDrawingDataAfterAnimating();
                this.outlineEditor.isDrawingSwitchAnimating = false;
                console.log(
                    '[GlyphCanvas] Drawing switch animation restoration complete'
                );
                // NOTE: autoSelectMatchingDrawing() is already called inside restoreTargetDrawingDataAfterAnimating()
                // so we don't need to call it again here
                this.textRunEditor!.shapeText();
                this.textModeAutoPanAnchorScreen = null;
                return;
            }
            // During edit interpolation, the accepted worker response shapes
            // HarfBuzz at that response's exact location and owns the paint.
            // A separate final reshape would pair a newer text run with an
            // older outline and bypass its bbox-center anchoring.
            if (this.outlineEditor.isInterpolating) return;
            // No edit interpolation is active, so HarfBuzz owns the final paint.
            this.textRunEditor!.shapeText();
            // Restore focus to canvas after animation completes (for text editing mode)
            if (!this.outlineEditor.active)
                setTimeout(() => this.canvas!.focus(), 0);
        });
        this.axesManager!.on(
            'onSliderChange',
            this.outlineEditor.onSliderChange.bind(this.outlineEditor)
        );
        // Auto-select or deselect station/drawing when slider changes
        this.axesManager!.on('onSliderChange', () => {
            // Skip drawing selection during loop animation (play button)
            if (this.axesManager!.isLoopAnimating) return;
            if (this.outlineEditor.active) {
                // In edit mode, auto-select matching drawing during slider drag
                console.log(
                    '[GlyphCanvas] Slider changed in edit mode, calling autoSelectMatchingDrawing'
                );
                this.outlineEditor.autoSelectMatchingDrawing();
            } else {
                // In text mode, auto-select matching station
                console.log(
                    '[GlyphCanvas] Slider changed, calling autoSelectMatchingStation'
                );
                this.autoSelectMatchingStation();
            }
        });
        // Also check after animation completes to handle the final value
        this.axesManager!.on('animationComplete', () => {
            // Skip during loop animation (play button)
            if (this.axesManager!.isLoopAnimating) return;
            // Skip during drawing switch animations - drawing restoration will handle it
            if (this.outlineEditor.isDrawingSwitchAnimating) {
                console.log(
                    '[GlyphCanvas] Animation complete during drawing switch - skipping autoSelectMatchingStation'
                );
                return;
            }
            console.log(
                '[GlyphCanvas] Animation complete, calling autoSelectMatchingStation'
            );
            if (this.outlineEditor.active)
                void this.outlineEditor.autoSelectMatchingDrawing();
            else this.autoSelectMatchingStation();
        });
    }
    setupTextEditorEventHandlers(): void {
        this.textRunEditor!.on('willreshape', () => {
            this.cancelFeatureChangeAnimation();
        });
        this.textRunEditor!.on(
            'cursormoved',
            (reason?: string, options?: { skipRender?: boolean }) => {
                if (
                    !this._suppressCursorMovedPropertyPanelUpdate &&
                    (!options?.skipRender ||
                        (this._liveKerningPreview.kind === 'idle' &&
                            !this.outlineEditor.draggingSomething))
                )
                    this.updatePropertyPanel();
                refreshCreationMenu();
                if (
                    options?.skipRender ||
                    this.hasPendingIdleViewLock() ||
                    this.renderSuppressed
                )
                    return;
                if (reason === 'paste') {
                    if (!this.centerCursorInViewport()) {
                        this.render();
                    }
                } else if (!this.panToCursor(reason === 'backspace')) {
                    this.render();
                }
            }
        );
        this.textRunEditor!.on(
            'textchanged',
            (detail?: { programmatic?: boolean }) => {
                this.onTextChange();
                if (isStartupStateReady() && !detail?.programmatic) {
                    this.editorTabs?.onUserTabContentOrLayoutChanged();
                }
            }
        );
        this.textRunEditor!.on('layoutchanged', () => {
            if (isStartupStateReady()) {
                this.editorTabs?.onUserTabContentOrLayoutChanged();
            }
        });
        this.textRunEditor!.on('render', () => {
            if (this.outlineEditor.active) {
                const nextGlyphName = this.getCurrentGlyphName();
                const activeRootGlyphName =
                    this.getActiveEditModeRootGlyphName();
                if (
                    nextGlyphName &&
                    nextGlyphName !== 'undefined' &&
                    nextGlyphName !== activeRootGlyphName
                ) {
                    void this.syncEditModeGlyphAfterTextMutation();
                    return;
                }
            }
            this.updatePropertyPanel();
            this.render();
        });
        this.textRunEditor!.on('exitcomponentediting', () => {
            void this.outlineEditor.exitAllComponentEditing();
        });
        this.textRunEditor!.on('activatePreviewMode', () => {
            // Activate preview mode when space key timer expires in text mode
            this.outlineEditor.spaceKeyPressed = true;
            this.setPreviewMode(true);
            // Store current cursor style and switch to grab cursor
            this.textRunEditor!.cursorStyleBeforePreview =
                this.canvas!.style.cursor;
            this.canvas!.style.cursor = 'grab';
            this.render();
        });
        this.textRunEditor!.on('deactivatePreviewMode', () => {
            // Deactivate preview mode when space key is released after long press
            console.log(
                '[GlyphCanvas] Deactivating preview mode, current state:',
                {
                    spaceKeyPressed: this.outlineEditor.spaceKeyPressed,
                    isPreviewMode: this.outlineEditor.isPreviewMode
                }
            );
            this.outlineEditor.spaceKeyPressed = false;
            this.setPreviewMode(false);
            // Restore previous cursor style
            if (this.textRunEditor!.cursorStyleBeforePreview) {
                this.canvas!.style.cursor =
                    this.textRunEditor!.cursorStyleBeforePreview;
                this.textRunEditor!.cursorStyleBeforePreview = null;
            } else {
                // Fallback to text cursor
                this.canvas!.style.cursor = 'text';
            }
            // Ensure text cursor is visible
            this.cursorVisible = true;
            console.log('[GlyphCanvas] After deactivation:', {
                spaceKeyPressed: this.outlineEditor.spaceKeyPressed,
                isPreviewMode: this.outlineEditor.isPreviewMode,
                cursorVisible: this.cursorVisible
            });
            this.render();
        });
        this.textRunEditor!.on(
            'glyphselected',
            async (
                ix: number,
                previousIndex: number,
                fromKeyboard: boolean = false
            ) => {
                this.cancelFeatureChangeAnimation();
                const wasInEditMode = this.outlineEditor.active;
                // Increment sequence counter to track this selection
                this.glyphSelectionSequence++;
                const currentSequence = this.glyphSelectionSequence;
                if (ix >= 0 && ix < this.textRunEditor!.shapedGlyphs.length) {
                    const targetGlyphName = this.getCurrentGlyphName();
                    if (
                        targetGlyphName &&
                        targetGlyphName !== 'undefined' &&
                        (window.fontManager?.usesLocalSparseHydration?.() ??
                            window.fontManager?.isLocalSparseFont?.()) &&
                        (!window.currentFontModel?.findGlyph?.(
                            targetGlyphName
                        ) ||
                            (window.patchSyncEngine?.listSparseWriteBlockers?.([
                                targetGlyphName
                            ])?.length ?? 0) > 0)
                    ) {
                        await window.fontManager.ensureLocalGlyphsHydrated([
                            targetGlyphName
                        ]);
                        if (currentSequence !== this.glyphSelectionSequence)
                            return;
                    }
                }
                if (
                    wasInEditMode &&
                    previousIndex >= 0 &&
                    previousIndex !== ix
                ) {
                    const nextGlyphName =
                        ix >= 0 && ix < this.textRunEditor!.shapedGlyphs.length
                            ? this.getCurrentGlyphName()
                            : 'undefined';
                    this.outlineEditor.prepareForGlyphSwitch(nextGlyphName);
                    if (nextGlyphName && nextGlyphName !== 'undefined') {
                        this.outlineEditor.currentGlyphName =
                            this.outlineEditor.getAuthoringGlyphName(
                                nextGlyphName
                            );
                    }
                }
                // Clear drawing data immediately to prevent rendering stale outlines
                this.outlineEditor.drawingData = null;
                // Clear glyph_stack when switching to a new glyph
                // It will be rebuilt when a drawing is selected for the new glyph
                this.outlineEditor.glyphStack = '';
                if (ix != -1) {
                    this.outlineEditor.active = true;
                    this.outlineEditor.syncEditToolAvailability(!wasInEditMode);
                    // Dispatch mode change event for URL sync
                    window.dispatchEvent(
                        new CustomEvent('editorModeChanged', {
                            detail: { mode: 'edit' }
                        })
                    );
                }
                // Update breadcrumb (will hide it since component stack is now empty)
                if (
                    fromKeyboard &&
                    wasInEditMode &&
                    ix >= 0 &&
                    previousIndex !== ix
                ) {
                    await this.doUIUpdateAsync();
                    // Check if this selection is still current (not superseded by a newer one)
                    if (currentSequence !== this.glyphSelectionSequence) {
                        console.log(
                            'Glyph selection superseded, skipping render for sequence',
                            currentSequence
                        );
                        return;
                    }
                } else {
                    // Not panning, just do regular UI update
                    this.doUIUpdate();
                    // Check if this selection is still current (not superseded by a newer one)
                    if (currentSequence !== this.glyphSelectionSequence) {
                        console.log(
                            'Glyph selection superseded, skipping render for sequence',
                            currentSequence
                        );
                        return;
                    }
                }
                this.outlineEditor.onGlyphSelected();
                if (
                    fromKeyboard &&
                    wasInEditMode &&
                    ix >= 0 &&
                    previousIndex !== ix &&
                    this.viewportManager &&
                    this.canvas
                ) {
                    const bounds =
                        this.outlineEditor.calculateGlyphBoundingBox();
                    if (bounds) {
                        this.viewportManager.panToGlyph(
                            bounds,
                            this.textRunEditor!._getGlyphPosition(ix),
                            this.getCanvasContentFrame(),
                            () => this.render()
                        );
                    }
                }
                this.dispatchModeActivationEvent('edit', 'glyphselected');
            }
        );
    }
    /**
     * The bitmap is not a descendant of `#view-editor`, so cutout clicks do
     * not bubble to the view click-focus handler. Mirror that handler here.
     */
    private focusEditorViewFromCanvasPointer(): void {
        const editorView = document.getElementById('view-editor');
        if (!editorView || typeof window.focusView !== 'function') return;
        const isCollapsed =
            editorView.classList.contains('collapsed') ||
            editorView.classList.contains('collapsed-width');
        if (!editorView.classList.contains('focused') || isCollapsed)
            window.focusView('view-editor');
    }
    async onMouseDown(e: MouseEvent): Promise<void> {
        if (e.button === 2) return;
        this.focusEditorViewFromCanvasPointer();
        // Start each pointer gesture from a clean pan state. Mouseup can be
        // missed when a previous pan leaves the canvas/window.
        this.isDraggingCanvas = false;
        if (this.featureChangeAnimator?.isActive()) {
            this.cancelFeatureChangeAnimation();
            this.render();
        }
        // Focus the canvas when clicked
        this.canvas!.focus();
        this.noteModifierPointerOrKeyEvent(e);
        this.outlineEditor.setCommandKeyPressed(
            isPointerCommandModifier(e) &&
                !this.shouldIgnoreCommandKeyActivation()
        );
        // Refresh mouse position + hover targets at click time.
        // Double-click handling relies on hovered* state and can otherwise use stale values
        // when the pointer did not move just before the click.
        // Suppress intermediate hit-test renders so mousedown coalesces into a
        // single paint once click/drag handling settles.
        const prevRenderSuppressed = this.renderSuppressed;
        this.renderSuppressed = true;
        let rect: DOMRect;
        try {
            ({ rect } = this.updateMouseCanvasPositionAndHitTest(e));
        } finally {
            this.renderSuppressed = prevRenderSuppressed;
        }
        const flushDeferredHitTestRender = () => {
            if (!prevRenderSuppressed && this.hasDeferredRenderRequest) {
                this.render();
            }
        };
        try {
            // Priority: If Space key is pressed (or Space preview is active), pan immediately
            if (
                this.outlineEditor.spaceKeyPressed ||
                this.outlineEditor.isPreviewMode
            ) {
                if (
                    this.previewSplit?.handleExpandedPreviewMouseDown(
                        e,
                        this.mouseY
                    )
                ) {
                    return;
                }
                this.isDraggingCanvas = true;
                this.lastMouseX = e.clientX;
                this.lastMouseY = e.clientY;
                this.canvas!.style.cursor = 'grabbing';
                return;
            }
            // Check for double-click
            if (e.detail === 2) {
                if (
                    !this.outlineEditor.active &&
                    this.resetParagraphWidthOnHandleDoubleClick()
                ) {
                    return;
                }
                // In outline editor mode with drawing selected
                const doubleClickHandled = this.outlineEditor.onDoubleClick(e);
                if (doubleClickHandled) {
                    return; // Skip single-click logic
                }
                // Double-click on glyph - select glyph (when not in edit mode)
                if (
                    !this.outlineEditor.active &&
                    this.outlineEditor.hoveredGlyphIndex >= 0
                ) {
                    this.textRunEditor!.selectGlyphByIndex(
                        this.outlineEditor.hoveredGlyphIndex
                    );
                    return;
                }
            }
            // Paragraph column width handles are canvas/view layout controls, so
            // grab them before text clicks (and even for read-only viewers).
            if (
                !this.outlineEditor.active &&
                e.button === 0 &&
                !e.shiftKey &&
                this.beginParagraphWidthHandleDrag(e)
            )
                return;
            // Viewer / sparse-hidden-glyph lock: still allow double-click to
            // select a glyph. Block only mutating click paths.
            if (window.cloudPlugin?.canMutateCurrentAsset?.() === false) return;
            // Let the measurement tool claim the click before edit-mode selection logic.
            if (
                this.measurementTool.handleMouseDown(e.clientX, e.clientY, rect)
            ) {
                this.updateCursorStyle();
                this.render();
                return;
            }
            if (this.contextualPositioning?.onMouseDown(e)) return;
            // The kerning handle on the text caret is grabbed before text clicks.
            if (
                !this.outlineEditor.active &&
                e.button === 0 &&
                !e.shiftKey &&
                this.beginTextModeKerningHandleDrag(e)
            )
                return;
            const releaseGenHolder = this.outlineEditor as unknown as {
                _pointerReleaseGeneration?: number;
            };
            const releaseGen = releaseGenHolder._pointerReleaseGeneration ?? 0;
            await this.outlineEditor.onSingleClick(e);
            if (
                (releaseGenHolder._pointerReleaseGeneration ?? 0) !== releaseGen
            )
                return;
            if (this.outlineEditor.draggingSomething) {
                this.isDraggingCanvas = false;
                return;
            }
            // Check if clicking on text to place caret / start selection (text mode only).
            // Works over glyphs too — double-click still enters edit mode above.
            // Skip modifier chords other than Shift (used to extend an existing selection).
            if (
                !this.outlineEditor.active &&
                !e.ctrlKey &&
                !e.metaKey &&
                !e.altKey &&
                e.detail < 2
            ) {
                const clickedPos = this.getClickedCursorPosition(e);
                if (clickedPos !== null) {
                    this.startTextSelectionDrag(clickedPos, e.shiftKey);
                    this.render();
                    this.canvas!.style.cursor = 'text';
                    return; // Don't start canvas panning while selecting text
                }
                // Click outside the text hit band clears any active selection.
                if (this.textRunEditor?.hasSelection()) {
                    this.textRunEditor.clearSelection();
                    this.render();
                }
            }
            // Start canvas panning when Space key is pressed
            if (this.outlineEditor.spaceKeyPressed) {
                console.log(
                    'Starting canvas panning, spaceKeyPressed:',
                    this.outlineEditor.spaceKeyPressed
                );
                this.isDraggingCanvas = true;
                this.lastMouseX = e.clientX;
                this.lastMouseY = e.clientY;
                this.canvas!.style.cursor = 'grabbing';
            } else {
                console.log(
                    'Not starting panning, spaceKeyPressed:',
                    this.outlineEditor.spaceKeyPressed
                );
            }
        } finally {
            flushDeferredHitTestRender();
        }
    }
    onMouseMove(e: MouseEvent): void {
        if (this.isSelectingText) {
            this.updateTextSelectionDrag(e);
            return;
        }
        if (
            this.textModeKerningHandleDrag ||
            this.contextualPositioning?.isDragging
        ) {
            // The document listener of the drag moves the handle.
            return;
        }
        if (this.paragraphWidthHandleDrag) {
            return;
        }
        this.outlineEditor.onMouseMove(e);
        if (this.outlineEditor.draggingSomething) {
            this.isDraggingCanvas = false;
            return;
        }
        // Handle measurement dragging
        if (this.measurementTool.isDragging) {
            this.render();
            return;
        }
        // Handle canvas panning
        if (this.isDraggingCanvas) {
            const deltaX = e.clientX - this.lastMouseX;
            const deltaY = e.clientY - this.lastMouseY;
            this.clearCmdZeroStage1();
            this.viewportManager!.pan(deltaX, deltaY);
            // Update mouse position and hit-test during pan
            if (this.updateMouseCanvasPositionAndHitTest(e).hitTested) {
                this.updateCursorStyle(e); // Update cursor after hit-testing
            }
            this.render();
            this.lastMouseX = e.clientX;
            this.lastMouseY = e.clientY;
            return;
        }
    }
    async onMouseUp(e: MouseEvent): Promise<void> {
        this._isPointerDown = false;
        this.endTextSelectionDrag();
        const deferRenderToSidebearingPreview =
            this.outlineEditor.isLiveSidebearingInteractionActive();
        const finalization = this.outlineEditor.onMouseUp(e).catch((error) => {
            console.error('Outline mouseup failed:', error);
        });
        const trackedFinalization = finalization.finally(() => {
            if (this.mouseUpFinalization === trackedFinalization)
                this.mouseUpFinalization = null;
        });
        this.mouseUpFinalization = trackedFinalization;
        this.isDraggingCanvas = false;
        this.measurementTool.handleMouseUp();
        // Update cursor based on current mouse position and Cmd key state
        this.updateCursorStyle(e);
        if (!deferRenderToSidebearingPreview) this.render();
        await finalization;
    }
    onMouseLeave(e: MouseEvent): void {
        // Keep an in-progress text selection alive outside the canvas; document
        // mouseup (via the drag listeners) finalizes it.
        if (this.isSelectingText) {
            if (this.clearOutlineHoverState()) this.render();
            return;
        }
        // Call onMouseUp first to handle any ongoing drag operations
        void this.onMouseUp(e);
        // Clear all hover states when mouse leaves the canvas
        const hadHover = this.clearOutlineHoverState();
        const hadKerningHandleHover =
            !this.textModeKerningHandleDrag &&
            this.textModeKerningHandleHovered;
        if (hadKerningHandleHover) this.textModeKerningHandleHovered = false;
        const hadParagraphHandleHover =
            !this.paragraphWidthHandleDrag &&
            this.paragraphWidthHandleHovered !== null;
        if (hadParagraphHandleHover) this.paragraphWidthHandleHovered = null;
        // Re-render only if there was a hover state to clear
        if (hadHover || hadKerningHandleHover || hadParagraphHandleHover)
            this.render();
    }
    private clearOutlineHoverState(): boolean {
        const hadHover =
            this.outlineEditor.hoveredGlyphIndex >= 0 ||
            this.outlineEditor.hoveredPenPointHandle !== null ||
            this.outlineEditor.hoveredGuideHandle !== null ||
            this.outlineEditor.hoveredComponentIndex !== null ||
            this.outlineEditor.hoveredAnchorIndex !== null ||
            this.outlineEditor.hoveredPointIndex !== null ||
            this.outlineEditor.hoveredAddPointPreview !== null ||
            this.outlineEditor.hoveredCommandCurvePreview !== null;
        this.outlineEditor.hoveredGlyphIndex = -1;
        this.outlineEditor.hoveredPenPointHandle = null;
        this.outlineEditor.hoveredGuideHandle = null;
        this.outlineEditor.hoveredComponentIndex = null;
        this.outlineEditor.hoveredAnchorIndex = null;
        this.outlineEditor.hoveredPointIndex = null;
        this.outlineEditor.hoveredAddPointPreview = null;
        this.outlineEditor.hoveredCommandCurvePreview = null;
        return hadHover;
    }
    private _wheelRafId: number | null = null;
    private _pendingWheelEvent: WheelEvent | null = null;
    private _verticalMetricsBandMemo: {
        docHandle: number;
        docRevision: number;
        stationId: string;
        band: { lowest: number; highest: number };
    } | null = null;

    onWheel(e: WheelEvent): void {
        e.preventDefault();
        // If Tab is pressed, turn off the measurement tool (cancel delay or hide if visible)
        if (this.measurementKeyPressed) {
            this.measurementTool.handleWheel();
            this.updateCursorStyle(); // Update cursor immediately
        }
        const rect = this.canvas!.getBoundingClientRect();
        // Update mouse position from wheel event (mouse doesn't move during trackpad pan)
        this.mouseX = e.clientX - rect.left;
        this.mouseY = e.clientY - rect.top;
        this.mouseCanvasX = (this.mouseX * this.canvas!.width) / rect.width;
        this.mouseCanvasY = (this.mouseY * this.canvas!.height) / rect.height;
        // In Medium/Full Space preview, route wheel events over lower split
        // bands to their respective preview panels for normal pan & zoom.
        if (this.previewSplit?.handleExpandedPreviewWheel(e, this.mouseY)) {
            return;
        }
        // Apply viewport pan/zoom immediately so deltas accumulate losslessly,
        // and coalesce hit-testing + canvas paint to at most once per display frame.
        this.clearCmdZeroStage1();
        let viewportChanged = false;
        this.viewportManager!.handleWheel(e, rect, () => {
            viewportChanged = true;
        });
        if (!viewportChanged) return;
        this._pendingWheelEvent = e;
        if (typeof requestAnimationFrame !== 'function') {
            this.flushPendingWheelFrame();
            return;
        }
        if (this._wheelRafId === null) {
            this._wheelRafId = requestAnimationFrame(() => {
                this._wheelRafId = null;
                this.flushPendingWheelFrame();
            });
        }
    }
    private flushPendingWheelFrame(): void {
        const wheelEvent = this._pendingWheelEvent;
        this._pendingWheelEvent = null;
        if (!this.measurementTool.shouldBlockHitDetection()) {
            this.outlineEditor.performHitDetection(wheelEvent as any);
            this.updateParagraphWidthHandleHover();
            this.updateHoveredGlyph(true);
            this.updateCursorStyle(wheelEvent as any);
        }
        this.render();
    }
    onMouseMoveHover(e: MouseEvent): void {
        if (this.isSelectingText) return;
        if (this.textModeKerningHandleDrag) return;
        if (this.contextualPositioning?.isDragging) return;
        if (this.paragraphWidthHandleDrag) return;
        if (this.outlineEditor.draggingSomething) return; // Don't detect hover while dragging
        // Focus events are unreliable on Cmd+Tab; re-sync from hasFocus() here.
        this.syncBrowserWindowActiveState();
        // Clear post-focus Cmd/Alt suppression once the modifier is no longer held
        // (covers synthetic Meta keydowns that never receive a keyup).
        this.noteModifierPointerOrKeyEvent(e);
        this.updateMouseCanvasPositionAndHitTest(e);
        const kerningHoverChanged = this.updateTextModeKerningHandleHover();
        const paragraphHoverChanged = this.updateParagraphWidthHandleHover();
        const ruleHoverChanged =
            this.contextualPositioning?.updateHover(e) ?? false;
        if (kerningHoverChanged || paragraphHoverChanged || ruleHoverChanged)
            this.render();
        // Update cursor style based on position (after updating hover states)
        this.updateCursorStyle(e);
        // Re-render when auxiliary overlays depend on the pointer position.
        // Command-path snapping needs this even before a preview line exists,
        // because Cmd-hover alone can show snap guides/candidates.
        if (
            this.measurementKeyPressed ||
            this.outlineEditor.cmdKeyPressed ||
            this.outlineEditor.isPenDrawArmed() ||
            this.outlineEditor.shouldRenderCommandPathPreview()
        )
            this.render();
    }
    updateCursorStyle(e?: MouseEvent | KeyboardEvent): void {
        // Tab pressed in editing mode with measurement tool visible = crosshair cursor
        if (this.measurementTool.shouldShowCrosshair()) {
            this.canvas!.style.cursor = 'crosshair';
            return;
        }
        // Space key pressed in edit mode = show grab cursor for panning
        // In text mode preview = show grab cursor for panning
        if (this.outlineEditor.spaceKeyPressed) {
            this.canvas!.style.cursor = this.isDraggingCanvas
                ? 'grabbing'
                : 'grab';
            return;
        }
        // Stack preview has its own transformed hit targets and pointer behavior.
        if (this.stackPreviewAnimator.shouldRenderStackPreview()) {
            this.canvas!.style.cursor =
                this.stackPreviewAnimator.hoveredDrawingTreeIndex !== null
                    ? 'pointer'
                    : 'default';
            return;
        }
        // In outline editor mode, let it control the cursor
        if (this.outlineEditor.active) {
            this.outlineEditor.cursorStyle();
            return;
        }
        const ruleCursor = this.contextualPositioning?.cursor;
        if (ruleCursor) {
            this.canvas!.style.cursor = ruleCursor;
            return;
        }
        // The kerning handle on the caret and paragraph width handles drag sideways.
        if (
            this.textModeKerningHandleHovered ||
            this.paragraphWidthHandleHovered !== null ||
            this.paragraphWidthHandleDrag !== null
        ) {
            this.canvas!.style.cursor = 'ew-resize';
            return;
        }
        // In text mode, show pointer when hovering a glyph (including empty
        // glyphs with a metrics hit target) so double-click-to-edit is clear.
        // Otherwise show the I-beam only inside the text interaction band.
        if (this.outlineEditor.hoveredGlyphIndex !== -1)
            this.canvas!.style.cursor = 'pointer';
        else if (this.isSelectingText || this.isPointerInTextInteractionBand())
            this.canvas!.style.cursor = 'text';
        else this.canvas!.style.cursor = 'default';
    }
    updateHoveredGlyph(skipRender: boolean = false): void {
        if (
            this.paragraphWidthHandleDrag !== null ||
            this.hitTestParagraphWidthHandleAtPointer() !== null
        ) {
            if (this.outlineEditor.hoveredGlyphIndex !== -1) {
                this.outlineEditor.hoveredGlyphIndex = -1;
                if (!skipRender) this.render();
            }
            return;
        }
        if (this.stackPreviewAnimator.shouldRenderStackPreview()) {
            const hoveredDrawingTreeIndex =
                this.renderer?.hitTestStackPreviewDrawing(
                    this.mouseX,
                    this.mouseY
                ) ?? null;
            let didChange = false;
            if (
                this.stackPreviewAnimator.hoveredDrawingTreeIndex !==
                hoveredDrawingTreeIndex
            ) {
                this.stackPreviewAnimator.hoveredDrawingTreeIndex =
                    hoveredDrawingTreeIndex;
                didChange = true;
            }
            if (this.outlineEditor.hoveredGlyphIndex !== -1) {
                this.outlineEditor.hoveredGlyphIndex = -1;
                didChange = true;
            }
            if (didChange && !skipRender) this.render();
            return;
        }
        if (
            this.outlineEditor.active &&
            (this.outlineEditor.hoveredResizeHandle !== null ||
                this.outlineEditor.hoveredPenPointHandle !== null ||
                this.outlineEditor.hoveredGuideHandle !== null ||
                this.outlineEditor.hoveredSidebearingHandle !== null ||
                this.outlineEditor.hoveredComponentIndex !== null ||
                this.outlineEditor.hoveredAnchorIndex !== null ||
                this.outlineEditor.hoveredPointIndex !== null ||
                this.outlineEditor.hoveredAddPointPreview !== null ||
                this.outlineEditor.hoveredCommandCurvePreview !== null)
        ) {
            if (this.outlineEditor.hoveredGlyphIndex !== -1) {
                this.outlineEditor.hoveredGlyphIndex = -1;
                if (!skipRender) this.render();
            }
            return;
        }
        if (this.outlineEditor.active && this.outlineEditor.isPenDrawArmed()) {
            if (this.outlineEditor.hoveredGlyphIndex !== -1) {
                this.outlineEditor.hoveredGlyphIndex = -1;
                if (!skipRender) this.render();
            }
            return;
        }
        if (this.stackPreviewAnimator.hoveredDrawingTreeIndex !== null)
            this.stackPreviewAnimator.hoveredDrawingTreeIndex = null;
        let foundIndex = -1;
        const shapedGlyphs = this.textRunEditor!.shapedGlyphs;
        const shapedLen = shapedGlyphs.length;
        const fontSpace = this.viewportManager!.getFontSpaceCoordinates(
            this.mouseX,
            this.mouseY
        );
        const metricsBand = this.getTextModeVerticalMetricsBand();
        const hitTolerance =
            APP_SETTINGS.OUTLINE_EDITOR.HIT_TOLERANCE /
            this.viewportManager!.scale;
        const transform = this.viewportManager!.getTransformMatrix();
        const upm = Math.max(
            250,
            Number(fontManager.currentFont?.fontModel?.upm) || 1000
        );
        const xPad = upm * 2.5 + hitTolerance;
        const yPad = upm * 2.5 + hitTolerance;
        const queryMinX = fontSpace.x - xPad;
        const queryMaxX = fontSpace.x + xPad;
        const queryMinY = fontSpace.y - yPad;
        const queryMaxY = fontSpace.y + yPad;
        // Collect only the handful of glyphs near the pointer so Pass 1, 1b,
        // and 2 stay O(1) instead of scanning all glyphs on every mouse/wheel event.
        const nearbyIndices: number[] = [];
        for (let i = 0; i < shapedLen; i++) {
            const glyph = shapedGlyphs[i];
            const xAdvance = glyph.ax || 0;
            const pos = this.textRunEditor!._getGlyphPosition(i);
            const x = pos.xPosition + (glyph.dx || 0);
            const y = pos.yOffset;
            const glyphMinX = xAdvance >= 0 ? x : x + xAdvance;
            const glyphMaxX = xAdvance >= 0 ? x + xAdvance : x;
            if (
                glyphMaxX < queryMinX ||
                glyphMinX > queryMaxX ||
                y < queryMinY ||
                y > queryMaxY
            ) {
                continue;
            }
            nearbyIndices.push(i);
        }
        // Pass 1: drawable outline / explicit-outline path hits (ink wins).
        for (let k = 0; k < nearbyIndices.length; k++) {
            const i = nearbyIndices[k];
            const glyph = shapedGlyphs[i];
            const glyphId = glyph.g;
            const pos = this.textRunEditor!._getGlyphPosition(i);
            const x = pos.xPosition + (glyph.dx || 0);
            const y = pos.yOffset;
            if (!this.isShapedGlyphVisuallyEmpty(i)) {
                try {
                    const cached =
                        this.textRunEditor!.getCachedHbGlyphOutline(glyphId);
                    const path =
                        cached?.path2D ??
                        (cached?.pathData && typeof Path2D !== 'undefined'
                            ? new Path2D(cached.pathData)
                            : null);
                    if (path) {
                        const bounds = cached?.bounds;
                        if (bounds) {
                            const localX = fontSpace.x - x;
                            const localY = fontSpace.y - y;
                            if (
                                localX < bounds.minX - hitTolerance ||
                                localX > bounds.maxX + hitTolerance ||
                                localY < bounds.minY - hitTolerance ||
                                localY > bounds.maxY + hitTolerance
                            ) {
                                continue;
                            }
                        }
                        this.ctx!.save();
                        this.ctx!.setTransform(
                            transform.a,
                            transform.b,
                            transform.c,
                            transform.d,
                            transform.e,
                            transform.f
                        );
                        this.ctx!.translate(x, y);
                        this.ctx!.lineWidth = hitTolerance;
                        if (
                            this.ctx!.isPointInPath(
                                path,
                                this.mouseX,
                                this.mouseY
                            ) ||
                            this.ctx!.isPointInStroke(
                                path,
                                this.mouseX,
                                this.mouseY
                            )
                        ) {
                            foundIndex = i;
                            this.ctx!.restore();
                            break;
                        }
                        this.ctx!.restore();
                    }
                } catch (error) {
                    // Skip this glyph if path extraction fails
                }
            }
        }
        // Pass 1b: empty glyphs that have sample outlines hit those outlines,
        // not the whole advance. A mark can then win over the base it sits on.
        if (foundIndex < 0 && this.renderer) {
            for (let k = 0; k < nearbyIndices.length; k++) {
                const i = nearbyIndices[k];
                if (!this.isShapedGlyphVisuallyEmpty(i)) continue;
                const glyph = shapedGlyphs[i];
                const name =
                    glyph.explicitGlyphName ||
                    this.textRunEditor!.glyphNameBuffer[i] ||
                    '';
                if (!name || !this.renderer.hasPlaceholderOutline(name))
                    continue;
                const pos = this.textRunEditor!._getGlyphPosition(i);
                const x = pos.xPosition + (glyph.dx || 0);
                if (
                    this.renderer.hitTestPlaceholderOutline(
                        name,
                        x,
                        pos.yOffset,
                        this.mouseX,
                        this.mouseY
                    )
                ) {
                    foundIndex = i;
                    break;
                }
            }
        }
        // Pass 2: glyphs with no outlines at all still use the full advance
        // width × metrics band so they can be double-clicked.
        if (foundIndex < 0) {
            for (let k = 0; k < nearbyIndices.length; k++) {
                const i = nearbyIndices[k];
                const glyph = shapedGlyphs[i];
                const xAdvance = glyph.ax || 0;
                if (!(xAdvance > 0)) continue;
                const pos = this.textRunEditor!._getGlyphPosition(i);
                const x = pos.xPosition + (glyph.dx || 0);
                const yMin = metricsBand.lowest + pos.yOffset;
                const yMax = metricsBand.highest + pos.yOffset;
                if (
                    fontSpace.x < x ||
                    fontSpace.x > x + xAdvance ||
                    fontSpace.y < yMin ||
                    fontSpace.y > yMax
                ) {
                    continue;
                }
                if (!this.isShapedGlyphVisuallyEmpty(i)) continue;
                const placeholderName =
                    glyph.explicitGlyphName ||
                    this.textRunEditor!.glyphNameBuffer[i] ||
                    '';
                if (
                    placeholderName &&
                    this.renderer?.hasPlaceholderOutline(placeholderName)
                )
                    continue;
                foundIndex = i;
                break;
            }
        }
        if (foundIndex !== this.outlineEditor.hoveredGlyphIndex) {
            this.outlineEditor.hoveredGlyphIndex = foundIndex;
            if (!skipRender) this.render();
        }
    }
    /**
     * Highest/lowest visible vertical metrics for text-mode empty-glyph hits.
     * Falls back to the drawn caret extent when stations have no metrics.
     */
    getTextModeVerticalMetricsBand(): { lowest: number; highest: number } {
        const fontModel = fontManager.currentFont?.fontModel;
        const selectedStation = this.getSelectedTextModeKerningStation();
        const station =
            selectedStation ||
            fontModel?.stations?.find(
                (candidate: Station) => candidate?.metrics
            ) ||
            fontModel?.stations?.[0] ||
            null;
        const rawDocHandle = (fontModel as { docHandle?: number } | undefined)
            ?.docHandle;
        const docHandle =
            typeof rawDocHandle === 'number' && rawDocHandle > 0
                ? rawDocHandle
                : getRustDocHandle(
                      typeof (
                          fontModel as
                              { getRustDocView?: () => unknown } | undefined
                      )?.getRustDocView === 'function'
                          ? (
                                fontModel as { getRustDocView: () => unknown }
                            ).getRustDocView()
                          : fontModel
                  );
        let docRevision: number | null = null;
        const stationId = station?.id || '';
        if (docHandle !== null) {
            try {
                docRevision = getRustDocBackend().doc_revision(docHandle);
            } catch {
                docRevision = null;
            }
            if (
                this._verticalMetricsBandMemo &&
                this._verticalMetricsBandMemo.docHandle === docHandle &&
                docRevision !== null &&
                this._verticalMetricsBandMemo.docRevision === docRevision &&
                this._verticalMetricsBandMemo.stationId === stationId
            ) {
                return this._verticalMetricsBandMemo.band;
            }
        }
        const rawMetrics = station?.metrics;
        let verticalMetrics: Record<string, number> | null = null;
        if (rawMetrics && typeof rawMetrics === 'object') {
            verticalMetrics = resolveVerticalMetricsForScript(
                Object.fromEntries(
                    Object.entries(rawMetrics).filter(([, value]) =>
                        Number.isFinite(value)
                    )
                ) as Record<string, number>,
                null
            );
            if (Number.isFinite(verticalMetrics.WinDescent)) {
                verticalMetrics.WinDescent = -Math.abs(
                    verticalMetrics.WinDescent
                );
            }
            if (Object.keys(verticalMetrics).length === 0)
                verticalMetrics = null;
        }
        const lowest =
            getLowestVisibleVerticalMetricValue(verticalMetrics) ??
            TEXT_CARET_FONT_Y_BOTTOM;
        const highest =
            getHighestVisibleVerticalMetricValue(verticalMetrics) ??
            TEXT_CARET_FONT_Y_TOP;
        const band = {
            lowest: Math.min(lowest, highest),
            highest: Math.max(lowest, highest)
        };
        if (docHandle !== null && docRevision !== null) {
            this._verticalMetricsBandMemo = {
                docHandle,
                docRevision,
                stationId,
                band
            };
        }
        return band;
    }
    /**
     * True when a shaped glyph has no drawable outline (and no explicit
     * outline cache) — empty slots like space that still need a metrics hit
     * target for double-click-to-edit.
     */
    isShapedGlyphVisuallyEmpty(glyphIndex: number): boolean {
        const shaped = this.textRunEditor?.shapedGlyphs?.[glyphIndex];
        if (!shaped || !this.textRunEditor) return true;
        const explicitName = shaped.explicitGlyphName;
        if (explicitName) {
            const explicitOutline =
                this.textRunEditor.getCachedExplicitGlyphOutline(explicitName);
            if (explicitOutline?.shapes && explicitOutline.shapes.length > 0)
                return false;
            // Explicit token with no cached outline yet — treat as empty so the
            // metrics slot remains interactive.
            if (!this.textRunEditor.hbFont || shaped.g === 0) return true;
        }
        if (!this.textRunEditor.hbFont) return true;
        try {
            const cached = this.textRunEditor.getCachedHbGlyphOutline(shaped.g);
            if (!cached || !cached.bounds) return true;
            return (
                cached.bounds.maxX <= cached.bounds.minX &&
                cached.bounds.maxY <= cached.bounds.minY
            );
        } catch {
            return true;
        }
    }
    onResize(): void {
        // Splitter/collapse sizing is based on the editor cutout, not the
        // full-window bitmap. Overlay property-panel size is ignored here.
        const cutout = this.getCanvasCutoutFrame();
        const contentFrame = this.getCanvasContentFrameAsViewport();
        const newWidth = cutout.width || this.container.clientWidth;
        const newHeight = cutout.height || this.container.clientHeight;
        const newLeft = cutout.left;
        const newTop = cutout.top;
        const oldWidth = this.lastContainerWidth || newWidth;
        const oldHeight = this.lastContainerHeight || newHeight;
        const oldLeft = this.lastCutoutLeft;
        const oldTop = this.lastCutoutTop;
        const oldContentFrame =
            this.lastContentFrame &&
            this.lastContentFrame.width > 0 &&
            this.lastContentFrame.height > 0
                ? this.lastContentFrame
                : {
                      left: oldLeft,
                      top: oldTop,
                      width: oldWidth,
                      height: oldHeight
                  };
        this.lastContainerWidth = newWidth;
        this.lastContainerHeight = newHeight;
        this.lastCutoutLeft = newLeft;
        this.lastCutoutTop = newTop;
        this.lastContentFrame = contentFrame;
        this.syncCanvasBackingStore();
        if (!this.viewportManager) {
            this.render();
            return;
        }
        const freezeWidth = GlyphCanvas.COLLAPSED_EDITOR_VIEWPORT_FREEZE_WIDTH;
        const wasCollapsedWidth = oldWidth <= freezeWidth;
        const isCollapsedWidth = newWidth <= freezeWidth;
        if (isCollapsedWidth) {
            if (!this.collapsedViewportSnapshot)
                this.freezeViewportForCollapse(oldWidth, oldHeight);
            this.render();
            return;
        }
        if (wasCollapsedWidth && this.collapsedViewportSnapshot) {
            const snapshot = this.collapsedViewportSnapshot;
            this.collapsedViewportSnapshot = null;
            this.suppressNextViewportResizeAdjustment = true;
            this.restoreViewportSnapshot(snapshot);
            return;
        }
        if (
            this.suppressNextViewportResizeAdjustment &&
            this.lastStableViewportSnapshot
        ) {
            this.suppressNextViewportResizeAdjustment = false;
            this.restoreViewportSnapshot(this.lastStableViewportSnapshot, {
                ensureVisible: this.isKeyboardViewportResizePreservationActive()
            });
            return;
        }
        // Skip viewport adjustment if the cutout is unchanged. Property-panel
        // overlay size shifts are exempt: they do not resettle pan or zoom.
        if (
            oldWidth === newWidth &&
            oldHeight === newHeight &&
            oldLeft === newLeft &&
            oldTop === newTop
        ) {
            this.lastStableViewportSnapshot = this.snapshotCurrentViewport();
            if (!this.contentFramesMatch(oldContentFrame, contentFrame))
                this.render();
            return;
        }
        const cutoutSizeChanged =
            oldWidth !== newWidth || oldHeight !== newHeight;
        const contentAnchor =
            this.getResizeViewportAnchorFontPosition(oldContentFrame);
        const contentAnchorScreen = contentAnchor
            ? this.viewportManager.fontToScreenCoordinates(
                  contentAnchor.x,
                  contentAnchor.y
              )
            : null;
        if (cutoutSizeChanged && oldWidth > 0 && oldHeight > 0) {
            const oldScale = this.viewportManager.scale;
            const widthRatio = newWidth / oldWidth;
            const heightRatio = newHeight / oldHeight;
            const sizeRatio =
                Math.abs(widthRatio - 1) > Math.abs(heightRatio - 1)
                    ? widthRatio
                    : heightRatio;
            const dampenedRatio = 1 + (sizeRatio - 1) * 0.7;
            const newScale = oldScale * dampenedRatio;
            if (newScale >= 0.01 && newScale <= 100)
                this.viewportManager.scale = newScale;
        }
        if (contentAnchor && contentAnchorScreen) {
            this.applyContentInsetRelativeLock(
                oldContentFrame,
                contentFrame,
                contentAnchor,
                contentAnchorScreen
            );
        } else {
            const oldCenterX = oldContentFrame.left + oldContentFrame.width / 2;
            const oldCenterY = oldContentFrame.top + oldContentFrame.height / 2;
            const fontSpaceCenter =
                this.viewportManager.getFontSpaceCoordinates(
                    oldCenterX,
                    oldCenterY
                );
            const newCenterX = contentFrame.left + contentFrame.width / 2;
            const newCenterY = contentFrame.top + contentFrame.height / 2;
            this.viewportManager.panX =
                newCenterX - this.viewportManager.scale * fontSpaceCenter.x;
            this.viewportManager.panY =
                newCenterY + this.viewportManager.scale * fontSpaceCenter.y;
        }
        this.lastStableViewportSnapshot = this.snapshotCurrentViewport();
        this.render();
    }
    setFont(
        fontArrayBuffer: ArrayBuffer,
        options?: {
            skipInitialShape?: boolean;
            skipInitialShapeRender?: boolean;
            skipPropertiesUIUpdate?: boolean;
            skipAxesUIUpdate?: boolean;
        }
    ): Promise<void> {
        if (!fontArrayBuffer) {
            console.error('No font data provided');
            return Promise.resolve();
        }
        try {
            const epoch = this.fontReplacementEpoch;
            const openSessionId = latestOpenSessionId;
            this.textChangeLastSubsetKey = '';
            // Store current variation settings to restore after font reload.
            // Capture can go stale while awaiting HarfBuzz load if URL restore
            // lands mid-flight — re-check StateManager below before applying.
            let previousVariationSettings: UserspaceLocation = {
                ...this.axesManager!.variationSettings
            };
            // Store editing font bytes on GlyphCanvas (for outline editor etc.)
            const fontBytesArray = new Uint8Array(fontArrayBuffer);
            this.fontBytes = fontBytesArray;
            console.log(
                '[GlyphCanvas]',
                'Editing font bytes stored, length:',
                fontBytesArray.length
            );
            this.axesManager!.fontBytes = fontBytesArray;
            // Create HarfBuzz blob, face, and font for the editing font
            // Pass initialFontLoaded flag to only load text from font on first load
            // Return the Promise so callers can await font loading completion
            const loadFontSpanId = timelineSpanStart(
                'canvas.setFont.loadHarfBuzz'
            );
            return this.textRunEditor!.setFont(
                fontBytesArray,
                !this.initialFontLoaded
            ).then(async (hbFont) => {
                timelineSpanEnd(loadFontSpanId);
                if (this.fontReplacementEpoch !== epoch) return;
                // During startup, prefer URL-restored StateManager location over a
                // stale pre-await capture so we don't paint the font default first.
                if (!isStartupStateReady()) {
                    const restored =
                        window.stateManager?.editor_variation_location;
                    if (restored && Object.keys(restored).length > 0)
                        previousVariationSettings = { ...restored };
                }
                // Restore previous variation settings before updating UI
                this.axesManager!.variationSettings = previousVariationSettings;
                if (options?.skipAxesUIUpdate !== true) {
                    const axesUiSpanId = timelineSpanStart(
                        'canvas.setFont.updateAxesUI'
                    );
                    await this.axesManager!.updateAxesUI();
                    timelineSpanEnd(axesUiSpanId);
                    if (this.fontReplacementEpoch !== epoch) return;
                }
                // Shape text with new editing font unless the caller will
                // perform its own shapeText(true) immediately after setFont.
                if (options?.skipInitialShape !== true) {
                    const shapeTextSpanId = timelineSpanStart(
                        'canvas.setFont.shapeText'
                    );
                    this.textRunEditor!.shapeText(
                        options?.skipInitialShapeRender === true
                    );
                    timelineSpanEnd(shapeTextSpanId);
                }
                await reapplyStartupCursorIfNeeded(this);
                if (this.fontReplacementEpoch !== epoch) return;
                console.log(
                    '[GlyphCanvas]',
                    'Shaped text after editing font reload'
                );
                // Update properties UI to show station list in text mode
                if (!options?.skipPropertiesUIUpdate) {
                    const propertiesUiSpanId = timelineSpanStart(
                        'canvas.setFont.updatePropertiesUI'
                    );
                    await this.updatePropertiesUI();
                    timelineSpanEnd(propertiesUiSpanId);
                    if (this.fontReplacementEpoch !== epoch) return;
                }
                // Seed first station instantly on initial load (no animation).
                // Startup URL/state restore may overwrite this before the single
                // fontReady overview render; avoid variationLocationChanged races.
                const armedLocation =
                    window.stateManager?.editor_variation_location;
                const stationsForInitialSeed =
                    !this.initialFontLoaded &&
                    !(armedLocation && Object.keys(armedLocation).length > 0)
                        ? fontManager.currentFont?.fontModel?.stations
                        : undefined;
                if (
                    stationsForInitialSeed &&
                    stationsForInitialSeed.length > 0
                ) {
                    const fontModel = fontManager.currentFont!.fontModel!;
                    const firstStation = stationsForInitialSeed[0];
                    if (
                        firstStation?.id &&
                        firstStation.location &&
                        fontModel.axes &&
                        this.axesManager
                    ) {
                        const userspaceLocation = designspaceToUserspace(
                            firstStation.location,
                            fontModel.axes as any
                        );
                        this.textModeEscapeState.clear();
                        this.applyTextModeKerningStationChange(firstStation.id);
                        for (const [tag, value] of Object.entries(
                            userspaceLocation
                        ))
                            this.axesManager.setAxisValue(tag, Number(value));
                        this.axesManager.updateAxisSliders();
                        this.updateStationSelection();
                        this.updatePropertyPanel();
                    }
                }
                // Signal that shaping is done so URL/state restore can apply
                // `?text=` before the initial zoom-to-fit.
                if (
                    !this.initialFontLoaded ||
                    (openSessionId !== null &&
                        openSessionId !== this.initialReadyOpenSessionId)
                ) {
                    timelineMark('canvas.initialZoomComplete');
                    window.dispatchEvent(
                        new CustomEvent('canvasInitialReady', {
                            detail: {
                                openSessionId,
                                source: 'initial-shape-complete'
                            }
                        })
                    );
                    this.initialReadyOpenSessionId = openSessionId;
                    this.initialFontLoaded = true;
                }
            });
        } catch (error) {
            console.error('Error setting font:', error);
            return Promise.reject(error);
        }
    }
    async enterGlyphEditModeAtCursor(): Promise<void> {
        // Enter glyph edit mode for the glyph at the current cursor position
        if (this.outlineEditor.active) return;
        let glyphIndex = this.textRunEditor!.getGlyphIndexAtCursorPosition();
        if (glyphIndex !== undefined && glyphIndex >= 0) {
            console.log(
                `Entering glyph edit mode at cursor position ${this.textRunEditor!.cursorPosition}, glyph index ${glyphIndex}`
            );
            await this.textRunEditor!.selectGlyphByIndex(glyphIndex);
        } else {
            console.log(
                `No glyph found at cursor position ${this.textRunEditor!.cursorPosition}`
            );
        }
    }
    exitGlyphEditMode(): void {
        // Exit glyph edit mode and return to text edit mode
        // Determine cursor position based on whether glyph was typed or shaped
        const savedGlyphIndex = this.textRunEditor!.selectedGlyphIndex;
        const glyph = this.textRunEditor!.shapedGlyphs[savedGlyphIndex];
        console.log(
            '[v2024-12-01-FIX] exitGlyphEditMode CALLED - selectedGlyphIndex:',
            this.textRunEditor!.selectedGlyphIndex,
            'shapedGlyphs.length:',
            this.textRunEditor!.shapedGlyphs.length,
            'glyph:',
            glyph
        );
        // Update cursor position to before the edited glyph
        if (
            savedGlyphIndex >= 0 &&
            savedGlyphIndex < this.textRunEditor!.shapedGlyphs.length
        ) {
            const glyphInfo =
                this.textRunEditor!.isGlyphFromTypedCharacter(savedGlyphIndex);
            const clusterStart = glyph.cl || 0;
            const isRTL = this.textRunEditor!.isPositionRTL(clusterStart);
            console.log(
                'Exit glyph edit mode [v2024-12-01-FIX] - glyphInfo:',
                glyphInfo,
                'clusterStart:',
                clusterStart,
                'isRTL:',
                isRTL
            );
            if (glyphInfo.isTyped) {
                // For typed characters, position cursor at the character's logical position
                // (which is the space before the character, where we entered from)
                this.textRunEditor!.cursorPosition = glyphInfo.logicalPosition;
                console.log(
                    'Typed character - set cursor position at logical position:',
                    this.textRunEditor!.cursorPosition
                );
            } else {
                // For shaped glyphs, position cursor at the cluster start
                this.textRunEditor!.cursorPosition = clusterStart;
                console.log(
                    'Shaped glyph - set cursor position at cluster start:',
                    this.textRunEditor!.cursorPosition
                );
            }
            this.textRunEditor!.updateCursorVisualPosition();
        }
        this.outlineEditor.active = false;
        this.textRunEditor!.selectedGlyphIndex = -1;
        this.outlineEditor.selectedDrawingId = null;
        this.outlineEditor.notifyEditToolsChanged();
        window.fontManager?.notifyActiveEditorGlyphRoom?.();
        // Dispatch mode change event for URL sync
        window.dispatchEvent(
            new CustomEvent('editorModeChanged', {
                detail: { mode: 'text' }
            })
        );
        // Clear outline editor state
        this.outlineEditor.clearState();
        // Auto-select matching station based on current axis slider positions
        this.autoSelectMatchingStation();
        console.log(`Exited glyph edit mode - returned to text edit mode`);
        this.updatePropertyPanel();
        this.updatePropertiesUI();
        this.render();
        this.dispatchModeActivationEvent('text', 'exitGlyphEditMode');
    }
    resetForOpenedFontReplacement(): void {
        this.fontReplacementEpoch += 1;
        this.fontBytes = null;
        if (this.axesManager) this.axesManager.fontBytes = null;
        this.initialFontLoaded = false;
        this._lastCompiledAxesSignature = null;
        this._lastCompiledSubsetKey = null;
        this._lastCompiledTopologyVersion = null;
        this._lastPropertyPanelSignature = null;
        this.glyphSelectionSequence++;
        this.textChangeLastSubsetKey = '';
        latestAppliedEditingRevision = -1;
        editingFontApplyQueue = Promise.resolve();
        this.textModeAutoPanAnchorScreen = null;
        this.pendingTextModeKerningCursorAnchor = false;
        void window.patchSyncEngine?.flushPendingCloudSends?.();
        this.renderSuppressed = false;
        this.hasDeferredRenderRequest = false;
        this.hasPendingCommittedRepaint = false;
        const prevPropertiesUiGeneration =
            this._propertiesUiState?.generation ?? 0;
        this._propertiesUiState = {
            kind: 'idle',
            generation: prevPropertiesUiGeneration + 1
        };
        editorHealth.notePropertiesUpdateFinished();
        this.outlineEditor.active = false;
        this.outlineEditor.selectedDrawingId = null;
        this.outlineEditor.glyphStack = '';
        this.outlineEditor.clearState();
        this.outlineEditor?.clearDrawingSelectionStateCache?.();
        this.endParagraphWidthHandleDrag();
        this.paragraphWidthHandleHovered = null;
        this.editorTabs?.cancelPendingSync();
        if (this.textRunEditor) {
            this.textRunEditor.selectedGlyphIndex = -1;
            this.textRunEditor.cursorPosition = 0;
            this.textRunEditor.selectedStationId = null;
            this.textRunEditor.selectionStart = null;
            this.textRunEditor.selectionEnd = null;
            this.textRunEditor.paragraphWidth = null;
            this.textRunEditor.paragraphOriginX = 0;
            this.textRunEditor.visualLines = [];
            this.textRunEditor.paragraphLayouts = [];
            this.textRunEditor.columnWidth = 0;
            // Clear shaping state so the compile fallback chain doesn't feed
            // stale glyph names from the previous font into a new empty font,
            // which would cause a Rust panic. The text buffer and glyph name
            // buffer are ephemeral shaping artifacts and must be invalidated
            // when the font is replaced.
            // Keep a user/test-written buffer across font replacement so a
            // later display_string load cannot restore the previous sample.
            if (!userTextBufferHasBeenWritten())
                this.textRunEditor.textBuffer = '';
            this.textRunEditor.glyphNameBuffer = [];
            this.textRunEditor.shapedGlyphs = [];
            this.textRunEditor.explicitGlyphTokens = [];
            this.textRunEditor.intrinsicGlyphAdvances.clear();
            this.textRunEditor.fontBlob = null;
            if (typeof this.textRunEditor.destroyHarfbuzz === 'function') {
                this.textRunEditor.destroyHarfbuzz();
            } else {
                this.textRunEditor.shapingFontBlob = null;
                this.textRunEditor.hbFont = null;
                this.textRunEditor.hbFace = null;
                this.textRunEditor.hbBlob = null;
                this.textRunEditor.shapingHbFont = null;
                this.textRunEditor.shapingHbFace = null;
                this.textRunEditor.shapingHbBlob = null;
            }
        }
        if (this.propertiesSection) this.propertiesSection.replaceChildren();
        if (this.axesSection) this.axesSection.replaceChildren();
        if (this.axesManager) this.axesManager.variationSettings = {};
        this.featuresManager?.reset();
        window.dispatchEvent(
            new CustomEvent('editorModeChanged', {
                detail: { mode: 'text' }
            })
        );
        this.dispatchModeActivationEvent(
            'text',
            'resetForOpenedFontReplacement'
        );
        this.render();
    }
    private promptForFeatureVariationAxisRules(
        existingAxisRules: FeatureVariationAxisRule[],
        isEditing: boolean
    ): Promise<FeatureVariationAxisRule[] | null> {
        return new Promise((resolve) => {
            let settled = false;
            const settle = (
                result: FeatureVariationAxisRule[] | null
            ): void => {
                if (settled) return;
                settled = true;
                closeOverlay();
                resolve(result);
            };
            const { overlay, close: closeOverlay } = mountModalOverlay({
                closeSelector: '.info-popup-close',
                onDismiss: () => settle(null),
                innerHTML: `
                    <div class="info-popup feature-variation-settings-modal-content">
                        <div class="info-popup-header">
                            <h3>${isEditing ? 'Edit Variation' : 'Add Variation'}</h3>
                            <button type="button" class="info-popup-close" aria-label="Close">
                                <span class="material-symbols-outlined">close</span>
                            </button>
                        </div>
                        <form class="info-popup-content feature-variation-settings-modal-body">
                            <div class="feature-variation-settings-description">Define the active range for each variation axis.</div>
                            <div class="feature-variation-settings-rows"></div>
                            <small class="feature-variation-settings-coordinate-note">Values are in designspace coordinates.</small>
                            <div class="feature-variation-settings-actions">
                                <button type="button" class="dialog-button" data-action="cancel">Cancel</button>
                                <button type="submit" class="dialog-button dialog-button-primary">${isEditing ? 'Save' : 'Add'}</button>
                            </div>
                        </form>
                    </div>`
            });
            overlay.classList.add('feature-variation-settings-modal');
            const form = overlay.querySelector('form') as HTMLFormElement;
            const rows = overlay.querySelector(
                '.feature-variation-settings-rows'
            ) as HTMLElement;
            const axisRuleInputs: Array<{
                min: HTMLInputElement;
                max: HTMLInputElement;
            }> = [];
            const fontModel = fontManager.currentFont?.fontModel;
            const axes = fontModel?.axes || [];
            // Placeholders show the axis extremes in designspace coordinates,
            // so an empty (unbounded) field reads as the full axis range.
            const designspaceBound = (
                axis: (typeof axes)[number],
                value: unknown
            ): string => {
                if (typeof value !== 'number' || !Number.isFinite(value))
                    return '';
                const mapped = Number(
                    userspaceToDesignspace(
                        { [axis.tag]: value } as UserspaceLocation,
                        axes
                    )[axis.tag] ?? value
                );
                return Number.isFinite(mapped)
                    ? String(Math.round(mapped * 1000) / 1000)
                    : '';
            };
            const makeBoundField = (
                labelText: 'Min' | 'Max',
                placeholder: string,
                value: unknown
            ) => {
                const input = createCanvasEl(
                    'input',
                    'localized-string-input localized-string-modal-input feature-variation-settings-input'
                );
                input.type = 'number';
                input.step = 'any';
                input.placeholder = placeholder || labelText;
                input.value = typeof value === 'number' ? String(value) : '';
                const field = createCanvasEl(
                    'label',
                    'feature-variation-settings-bound',
                    labelText
                );
                field.appendChild(input);
                return { field, input };
            };
            for (const [axisIndex, axis] of axes.entries()) {
                const existingRule = existingAxisRules[axisIndex];
                const rule =
                    existingRule &&
                    typeof existingRule === 'object' &&
                    !Array.isArray(existingRule)
                        ? (existingRule as Record<string, unknown>)
                        : {};
                const row = createCanvasEl(
                    'div',
                    'feature-variation-settings-row'
                );
                const axisLabel =
                    (typeof axis.name === 'string'
                        ? axis.name
                        : axis.name?.dflt) ||
                    axis.tag ||
                    `Axis ${axisIndex + 1}`;
                const min = makeBoundField(
                    'Min',
                    designspaceBound(axis, axis.min),
                    rule.min
                );
                const max = makeBoundField(
                    'Max',
                    designspaceBound(axis, axis.max),
                    rule.max
                );
                row.append(
                    createCanvasEl(
                        'label',
                        'feature-variation-settings-axis-label',
                        axisLabel
                    ),
                    min.field,
                    max.field
                );
                rows.appendChild(row);
                axisRuleInputs.push({ min: min.input, max: max.input });
            }
            overlay
                .querySelector('[data-action="cancel"]')
                ?.addEventListener('click', () => settle(null));
            form.addEventListener('submit', (event) => {
                event.preventDefault();
                const axisRules: FeatureVariationAxisRule[] = [];
                for (const { min, max } of axisRuleInputs) {
                    const minValue = min.value.trim();
                    const maxValue = max.value.trim();
                    const parsedMin = minValue === '' ? null : Number(minValue);
                    const parsedMax = maxValue === '' ? null : Number(maxValue);
                    if (
                        (parsedMin !== null && !Number.isFinite(parsedMin)) ||
                        (parsedMax !== null && !Number.isFinite(parsedMax)) ||
                        (parsedMin !== null &&
                            parsedMax !== null &&
                            parsedMin > parsedMax)
                    ) {
                        min.setCustomValidity(
                            'Enter finite bounds with minimum less than or equal to maximum.'
                        );
                        min.reportValidity();
                        min.setCustomValidity('');
                        return;
                    }
                    const rule: Record<string, number> = {};
                    if (parsedMin !== null) rule.min = parsedMin;
                    if (parsedMax !== null) rule.max = parsedMax;
                    axisRules.push(rule);
                }
                settle(axisRules);
            });
            axisRuleInputs[0]?.min.focus();
        });
    }
    async displayStationsList(
        targetContainer: HTMLElement = this.propertiesSection!,
        autoSelectDrawing: boolean = true
    ): Promise<void> {
        // Display unified stations/drawings list
        // In text mode: show all stations, click selects station location
        // In edit mode: show all stations, check if glyph has corresponding drawings
        //   - if drawing exists: show active, click loads drawing
        //   - if drawing missing: show inactive/disabled
        console.log(
            '[GlyphCanvas] displayStationsList called, selectedDrawingId:',
            this.outlineEditor?.selectedDrawingId
        );
        if (!targetContainer || !fontManager.currentFont?.fontModel) {
            console.log('[GlyphCanvas] No font model available');
            return;
        }
        const fontModel = fontManager.currentFont.fontModel;
        if (!fontModel.stations || fontModel.stations.length === 0) {
            console.log('[GlyphCanvas] No stations found');
            return;
        }
        const isEditMode = this.outlineEditor.active;
        const preselectedDrawingId = isEditMode
            ? (this.outlineEditor.isEditingBackgroundDrawing()
                  ? this.outlineEditor.getPairedDrawingModel()?.id
                  : null) ||
              this.outlineEditor.selectedDrawingId ||
              this.outlineEditor.findMatchingDrawing()?.id
            : null;
        console.log(
            '[GlyphCanvas] Found',
            fontModel.stations.length,
            'stations, mode:',
            isEditMode ? 'edit' : 'text'
        );
        // In edit mode, get current glyph and its drawings
        let glyph: Glyph | FeatureVariationGlyph | undefined;
        let glyphDrawings: Drawing[] = [];
        if (isEditMode) {
            const authoringGlyphName =
                this.outlineEditor.getAuthoringRootGlyphName();
            // Fetch glyph data (needed for interpolation and drawing management)
            this.fontData =
                await fontManager.fetchGlyphData(authoringGlyphName);
            if (
                !this.fontData ||
                !this.fontData.layers ||
                this.fontData.layers.length === 0
            ) {
                console.log('[GlyphCanvas] No font data or drawings found');
                return;
            }
            // Store glyph name for interpolation (needed even when not on a drawing)
            // But only if we're NOT in component editing mode
            if (
                this.fontData.glyphName &&
                !this.outlineEditor.isEditingComponent()
            ) {
                this.outlineEditor.currentGlyphName = this.fontData.glyphName;
                window.fontManager?.notifyActiveEditorGlyphRoom?.();
                console.log(
                    '[GlyphCanvas]',
                    'Set currentGlyphName from fontData:',
                    this.outlineEditor.currentGlyphName
                );
            }
            const glyphName = this.outlineEditor.isEditingComponent()
                ? this.outlineEditor.getDrawingLinkGlyphName() ||
                  authoringGlyphName
                : this.outlineEditor.parseGlyphStack()[0]?.glyphName ||
                  authoringGlyphName;
            glyph = fontModel.resolveGlyphView(glyphName);
            glyphDrawings = glyph?.drawings || [];
            console.log(
                '[GlyphCanvas] Edit mode: glyph',
                glyphName,
                'has',
                glyphDrawings.length,
                'drawings'
            );
        }
        const drawingsWidget = createCanvasEl('div', 'editor-drawings-widget');
        const sectionTitle = createCanvasEl(
            'div',
            'editor-section-title editor-drawings-header'
        );
        sectionTitle.appendChild(
            createCanvasEl(
                'span',
                'editor-section-title-text',
                isEditMode ? 'Drawings' : 'Stations'
            )
        );
        const glyphNameForLinkState =
            this.outlineEditor.getDrawingLinkGlyphName() ||
            glyph?.name ||
            this.getCurrentGlyphName();
        const axesOrder =
            (fontModel as any).axesOrder ||
            (fontModel.axes || []).map((axis: any) => axis.tag).sort();
        const activeDrawing =
            isEditMode && preselectedDrawingId
                ? glyphDrawings.find(
                      (candidate) => candidate.id === preselectedDrawingId
                  )
                : undefined;
        const activeDrawingFingerprint = activeDrawing?.fingerprint || null;
        const displayedDrawingIds: string[] = [];
        const drawingLinkButtons: HTMLButtonElement[] = [];
        const isDrawingCompatibleWithActive = (
            drawing: Drawing | undefined
        ): boolean =>
            !isEditMode ||
            !drawing?.id ||
            !activeDrawingFingerprint ||
            drawing.id === activeDrawing?.id ||
            drawing.fingerprint === activeDrawingFingerprint;
        const setLinkButtonState = (
            button: HTMLButtonElement,
            linked: boolean,
            linkedTitle: string,
            unlinkedTitle: string
        ): void => {
            const flag = String(linked);
            button.setAttribute('data-linked', flag);
            button.setAttribute('aria-pressed', flag);
            button.setAttribute('title', linked ? linkedTitle : unlinkedTitle);
            const icon = button.querySelector('.material-symbols-outlined');
            if (icon) icon.textContent = linked ? 'link' : 'link_off';
        };
        const createLinkButton = (
            onClick: (event: MouseEvent) => void,
            extraClassName: string = ''
        ): HTMLButtonElement => {
            const button = createCanvasEl(
                'button',
                `editor-drawing-link-toggle ${extraClassName}`.trim()
            );
            button.type = 'button';
            button.appendChild(
                createCanvasEl('span', 'material-symbols-outlined')
            );
            button.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                onClick(event);
            });
            return button;
        };
        const createHeaderIconButton = (
            iconName: string,
            title: string,
            onClick: (event: MouseEvent) => void,
            extraClassName: string = ''
        ): HTMLButtonElement => {
            const button = createLinkButton(onClick, extraClassName);
            button.title = title;
            button.setAttribute('aria-label', title);
            const icon = button.querySelector('.material-symbols-outlined');
            if (icon) icon.textContent = iconName;
            return button;
        };
        const createCompatibilityIndicator = (): HTMLSpanElement => {
            const indicator = createCanvasEl(
                'span',
                'editor-drawing-compatibility-indicator'
            );
            indicator.title = 'Outline is incompatible with the active drawing';
            indicator.appendChild(
                createCanvasEl(
                    'span',
                    'material-symbols-outlined',
                    'broken_image'
                )
            );
            return indicator;
        };
        let summaryLinkButton: HTMLButtonElement | null = null;
        let addDrawingButton: HTMLButtonElement | null = null;
        const refreshDrawingLinkControls = (): void => {
            if (!isEditMode || !summaryLinkButton) return;
            const hasExactDrawingAtCurrentLocation =
                !!this.outlineEditor.findMatchingDrawing(glyphNameForLinkState);
            const allLinked = this.outlineEditor.areAllDrawingsLinked(
                displayedDrawingIds,
                glyphNameForLinkState
            );
            summaryLinkButton.disabled = displayedDrawingIds.length === 0;
            setLinkButtonState(
                summaryLinkButton,
                allLinked,
                'Unlink all drawings (Cmd+Alt+L)',
                'Link all drawings (Cmd+Alt+L)'
            );
            for (const button of drawingLinkButtons) {
                const drawingId = button.getAttribute('data-drawing-id');
                const linked = this.outlineEditor.isDrawingLinked(
                    drawingId,
                    glyphNameForLinkState
                );
                setLinkButtonState(
                    button,
                    linked,
                    'Unlink drawing',
                    'Link drawing'
                );
            }
            if (addDrawingButton) {
                addDrawingButton.disabled =
                    !glyphNameForLinkState || hasExactDrawingAtCurrentLocation;
            }
        };
        if (isEditMode) {
            const headerActions = createCanvasEl(
                'div',
                'editor-drawings-header-actions'
            );
            addDrawingButton = createHeaderIconButton(
                'add',
                'Create drawing at current location',
                async () => {
                    const currentUserspaceLocation =
                        this.outlineEditor.getCurrentUserspaceLocation();
                    const stationId = this.outlineEditor.findClosestStationId(
                        currentUserspaceLocation
                    );
                    if (!stationId) return;
                    const designLocation = userspaceToDesignspace(
                        currentUserspaceLocation,
                        fontModel.axes || []
                    );
                    await this.outlineEditor.createInterpolatedDrawing({
                        glyphName: glyphNameForLinkState,
                        userspaceLocation: currentUserspaceLocation,
                        stationId,
                        designLocation,
                        isStationBound: false,
                        changeSource: 'drawing-create-button',
                        selectNewDrawing: true,
                        extrapolate: true
                    });
                    await this.updatePropertiesUI();
                    this.render();
                },
                'editor-drawing-add-button'
            );
            headerActions.appendChild(addDrawingButton);
            summaryLinkButton = createLinkButton(() => {
                const linkAll = !this.outlineEditor.areAllDrawingsLinked(
                    displayedDrawingIds,
                    glyphNameForLinkState
                );
                this.outlineEditor.setAllDrawingsLinked(
                    displayedDrawingIds,
                    linkAll,
                    glyphNameForLinkState
                );
                refreshDrawingLinkControls();
            }, 'editor-drawing-link-summary-toggle');
            headerActions.appendChild(summaryLinkButton);
            sectionTitle.appendChild(headerActions);
        }
        drawingsWidget.appendChild(sectionTitle);
        const sourceGlyph =
            glyph instanceof FeatureVariationGlyph ? glyph.sourceGlyph : glyph;
        const featureVariations = isEditMode
            ? sourceGlyph?.featureVariations || []
            : [];
        let featureVariationsWidget: HTMLDivElement | null = null;
        if (
            isEditMode &&
            !this.outlineEditor.isEditingComponent() &&
            sourceGlyph
        ) {
            const selectedFeatureVariationId =
                this.outlineEditor.getSelectedRootFeatureVariationId();
            featureVariationsWidget = createCanvasEl(
                'div',
                'editor-drawings-widget editor-feature-variations-widget'
            );
            const featureVariationsHeader = createCanvasEl(
                'div',
                'editor-section-title editor-drawings-header'
            );
            featureVariationsHeader.appendChild(
                createCanvasEl(
                    'span',
                    'editor-section-title-text',
                    'Variations'
                )
            );
            const featureVariationLabel = (
                featureVariation: FeatureVariationGlyph,
                index: number
            ): string => {
                const conditions = featureVariation.axisRules.flatMap(
                    (rule: unknown, axisIndex: number) => {
                        if (!rule || typeof rule !== 'object') return [];
                        const axisRule = rule as Record<string, unknown>;
                        const axisTag =
                            (fontModel.axes || [])[axisIndex]?.tag ||
                            `axis ${axisIndex + 1}`;
                        if (
                            typeof axisRule.min === 'number' &&
                            typeof axisRule.max === 'number'
                        ) {
                            return [
                                `${axisRule.min} < ${axisTag} < ${axisRule.max}`
                            ];
                        }
                        if (typeof axisRule.min === 'number')
                            return [`${axisRule.min} < ${axisTag}`];
                        if (typeof axisRule.max === 'number')
                            return [`${axisTag} < ${axisRule.max}`];
                        return [];
                    }
                );
                return conditions.length
                    ? conditions.join(', ')
                    : `Variation ${index + 1}`;
            };
            const selectFeatureVariation = async (
                featureVariationId: string | null
            ): Promise<void> => {
                if (
                    this.outlineEditor.isDragCommitInFlight ||
                    this.outlineEditor.draggingSomething ||
                    this.outlineEditor.hasOpenDragTransaction
                ) {
                    await this.outlineEditor.prepareForHistoryUndoRedo();
                    if (!this.outlineEditor.active) return;
                }
                await this.outlineEditor.flushPendingKeyboardPreviewCommit();
                this.outlineEditor.setRootFeatureVariationSelection(
                    featureVariationId,
                    { clearDrawingSelection: true }
                );
                await this.outlineEditor.autoSelectMatchingDrawing({
                    skipRender: true
                });
                if (this.outlineEditor.selectedDrawingId === null)
                    await this.outlineEditor.interpolateCurrentGlyph(true);
                await this.updatePropertiesUI({
                    skipAutoSelectMatchingDrawing: true
                });
                this.render();
            };
            const openFeatureVariationSettings = async (
                featureVariation?: FeatureVariationGlyph
            ): Promise<void> => {
                const axisRules = await this.promptForFeatureVariationAxisRules(
                    featureVariation?.axisRules || [],
                    !!featureVariation
                );
                if (axisRules === null || window.currentFontModel !== fontModel)
                    return;
                try {
                    const nextFeatureVariation = featureVariation
                        ? featureVariation.setAxisRules(axisRules)
                        : sourceGlyph.addFeatureVariation(axisRules);
                    await selectFeatureVariation(nextFeatureVariation.id);
                } catch (error) {
                    console.warn(
                        '[GlyphCanvas] Could not update variation settings:',
                        error
                    );
                    reportRefusedEdit(error);
                }
            };
            const featureVariationsHeaderActions = createCanvasEl(
                'div',
                'editor-drawings-header-actions'
            );
            featureVariationsHeaderActions.appendChild(
                createHeaderIconButton(
                    'add',
                    'Add variation',
                    () => {
                        void openFeatureVariationSettings();
                    },
                    'editor-feature-variation-add-button'
                )
            );
            featureVariationsHeader.appendChild(featureVariationsHeaderActions);
            featureVariationsWidget.appendChild(featureVariationsHeader);
            const buildFeatureVariationContextMenuHtml = (): string => `
                <div class="plugin-menu" tabindex="0" role="menu" aria-label="Variation actions">
                    <div class="plugin-menu-item" data-action="edit" role="menuitem">
                        <span class="material-symbols-outlined">edit</span>
                        <span>Edit</span>
                    </div>
                    <div class="plugin-menu-item" data-action="remove" role="menuitem">
                        <span class="material-symbols-outlined">delete</span>
                        <span>Remove</span>
                    </div>
                </div>
            `;
            const removeFeatureVariation = async (
                featureVariation: FeatureVariationGlyph
            ): Promise<void> => {
                if (
                    window.currentFontModel !== fontModel ||
                    !window.confirm('Remove this variation from all drawings?')
                )
                    return;
                const wasSelected =
                    this.outlineEditor.getSelectedRootFeatureVariationId() ===
                    featureVariation.id;
                try {
                    sourceGlyph.removeFeatureVariation(featureVariation);
                } catch (error) {
                    reportRefusedEdit(error);
                    return;
                }
                if (wasSelected) {
                    await selectFeatureVariation(null);
                    return;
                }
                await this.updatePropertiesUI({
                    skipAutoSelectMatchingDrawing: true
                });
                this.render();
            };
            const attachFeatureVariationContextMenu = (
                item: HTMLDivElement,
                featureVariation: FeatureVariationGlyph
            ): void => {
                attachCursorContextMenu(item, {
                    backdropClass:
                        'editor-feature-variation-context-menu-backdrop',
                    buildHtml: buildFeatureVariationContextMenuHtml,
                    deferActionToFrame: true,
                    onAction: async (action) => {
                        if (action === 'edit') {
                            await openFeatureVariationSettings(
                                featureVariation
                            );
                        } else if (action === 'remove')
                            await removeFeatureVariation(featureVariation);
                    }
                });
            };
            const featureVariationsList = createCanvasEl(
                'div',
                'editor-drawings-list'
            );
            const createFeatureVariationItem = (
                label: string,
                featureVariationId: string | null,
                featureVariation?: FeatureVariationGlyph
            ): HTMLDivElement => {
                const item = createCanvasEl(
                    'div',
                    'editor-drawing-item editor-feature-variation-item'
                );
                item.setAttribute(
                    'data-feature-variation-id',
                    featureVariationId || ''
                );
                if (featureVariationId === selectedFeatureVariationId)
                    item.classList.add('selected');
                const itemContent = createCanvasEl(
                    'div',
                    'editor-drawing-item-content'
                );
                itemContent.appendChild(
                    createCanvasEl('div', 'station-item-name', label)
                );
                item.appendChild(itemContent);
                if (featureVariation)
                    attachFeatureVariationContextMenu(item, featureVariation);
                item.addEventListener('click', () => {
                    void selectFeatureVariation(featureVariationId);
                });
                return item;
            };
            if (featureVariations.length > 0) {
                featureVariationsList.appendChild(
                    createFeatureVariationItem('Base glyph', null)
                );
            }
            featureVariations.forEach((featureVariation, index) => {
                featureVariationsList.appendChild(
                    createFeatureVariationItem(
                        featureVariationLabel(featureVariation, index),
                        featureVariation.id,
                        featureVariation
                    )
                );
            });
            if (featureVariations.length > 0)
                featureVariationsWidget.appendChild(featureVariationsList);
        }
        // Create stations/drawings list
        const stationsList = createCanvasEl('div', 'editor-drawings-list');
        const getLocationTags = (
            ...locations: Array<Record<string, number> | undefined | null>
        ): string[] => {
            const extraTags = locations
                .flatMap((location) => Object.keys(location || {}))
                .filter((tag) => !axesOrder.includes(tag));
            return [...axesOrder, ...extraTags];
        };
        const formatCompactLocationSummary = (
            userspaceLocation: Record<string, number> | undefined | null,
            designspaceLocation: Record<string, number> | undefined | null
        ): string[] => {
            const tags = getLocationTags(
                userspaceLocation,
                designspaceLocation
            );
            const summary = tags
                .filter(
                    (tag: string) =>
                        userspaceLocation?.[tag] !== undefined ||
                        designspaceLocation?.[tag] !== undefined
                )
                .map((tag: string) => {
                    const userspaceValue = userspaceLocation?.[tag];
                    const designspaceValue = designspaceLocation?.[tag];
                    return `${tag}:${Math.round(Number(userspaceValue ?? designspaceValue))}/${Math.round(Number(designspaceValue ?? userspaceValue))}`;
                })
                .join(', ');
            return summary ? [summary] : ['default'];
        };
        const formatAxisValues = (
            location: DesignspaceLocation | undefined
        ): string[] => {
            const designspaceLocation = location
                ? ({ ...location } as Record<string, number>)
                : {};
            const userspaceLocation: Record<string, number> = location
                ? ({
                      ...designspaceToUserspace(location, fontModel.axes || [])
                  } as Record<string, number>)
                : {};
            for (const [tag, value] of Object.entries(designspaceLocation)) {
                if (userspaceLocation[tag] === undefined)
                    userspaceLocation[tag] = value;
            }
            return formatCompactLocationSummary(
                userspaceLocation,
                designspaceLocation
            );
        };
        const getDrawingStationId = (drawing: Drawing): string | undefined => {
            const drawingStation = drawing.station;
            if (drawingStation && typeof drawingStation === 'object') {
                if ('type' in drawingStation)
                    return (drawingStation as any).master;
            }
            return undefined;
        };
        const getUserspaceLocationForDisplay = (
            location: DesignspaceLocation | undefined
        ): UserspaceLocation | null => {
            if (!location) return null;
            return designspaceToUserspace(location, fontModel.axes || []);
        };
        const buildDrawingContextMenuHtml = (
            target: DrawingListContextTarget
        ): string => {
            const items: string[] = [];
            if (!target.isStationBound) {
                items.push(`
                    <div class="plugin-menu-item plugin-menu-item-danger" data-action="delete-drawing" role="menuitem" tabindex="-1">
                        <span class="material-symbols-outlined">delete</span>
                        <span>Delete drawing</span>
                    </div>
                `);
            }
            items.push(`
                <div class="plugin-menu-item" data-action="reinterpolate-drawing" role="menuitem" tabindex="-1">
                    <span class="material-symbols-outlined">refresh</span>
                    <span>Reinterpolate</span>
                </div>
            `);
            return `<div class="plugin-menu" tabindex="0" role="menu" aria-label="Drawing actions">${items.join('')}</div>`;
        };
        const runDrawingContextAction = async (
            target: DrawingListContextTarget,
            action: string | null
        ): Promise<void> => {
            if (
                this.outlineEditor.isDragCommitInFlight ||
                this.outlineEditor.draggingSomething ||
                this.outlineEditor.hasOpenDragTransaction
            ) {
                await this.outlineEditor.prepareForHistoryUndoRedo();
                if (!this.outlineEditor.active) return;
            }
            await GlyphCanvas.prototype.awaitPendingKeyboardPreviewFlush.call(
                this
            );
            if (action === 'delete-drawing' && target.layerId) {
                await this.outlineEditor.deleteDrawingById(target.layerId, {
                    glyphName: target.glyphName,
                    changeSource: 'drawing-delete-context-menu'
                });
            } else if (action === 'reinterpolate-drawing' && target.layerId) {
                await this.outlineEditor.reinterpolateDrawingById(
                    target.layerId,
                    {
                        glyphName: target.glyphName,
                        changeSource: 'drawing-reinterpolate-context-menu',
                        selectNewDrawing: true
                    }
                );
            }
            await this.updatePropertiesUI();
            this.render();
        };
        const resolveLiveRowActionTarget = (
            item: HTMLDivElement,
            fallbackTarget: DrawingListContextTarget
        ): DrawingListContextTarget => {
            const glyphName =
                item.getAttribute('data-glyph-name') ||
                fallbackTarget.glyphName;
            const drawingId = item.getAttribute('data-drawing-id');
            return {
                ...fallbackTarget,
                glyphName,
                layerId: drawingId || null
            };
        };
        const attachDrawingContextMenu = (
            item: HTMLDivElement,
            target: DrawingListContextTarget
        ): void => {
            if (!isEditMode || !target.layerId) return;
            attachCursorContextMenu(item, {
                backdropClass: 'editor-drawing-list-context-menu-backdrop',
                buildHtml: () => buildDrawingContextMenuHtml(target),
                deferActionToFrame: true,
                onAction: async (action) => {
                    await runDrawingContextAction(
                        resolveLiveRowActionTarget(item, target),
                        action
                    );
                }
            });
        };
        const createDrawingItem = (
            station: any,
            drawing: Drawing | undefined,
            displayName: string,
            axisValues: string[],
            italicizeName: boolean = false,
            target?: DrawingListContextTarget
        ): HTMLDivElement => {
            const item = createCanvasEl('div', 'editor-drawing-item');
            item.setAttribute('data-station-id', station.id!);
            if (target?.glyphName)
                item.setAttribute('data-glyph-name', target.glyphName);
            if (drawing?.id) item.setAttribute('data-drawing-id', drawing.id);
            if (isEditMode) {
                if (drawing?.id && preselectedDrawingId === drawing.id)
                    item.classList.add('selected');
            } else if (this.textRunEditor!.selectedStationId === station.id)
                item.classList.add('selected');
            const itemContent = createCanvasEl(
                'div',
                'editor-drawing-item-content'
            );
            itemContent.appendChild(
                createCanvasEl(
                    'div',
                    italicizeName
                        ? 'station-item-name station-item-name-free'
                        : 'station-item-name',
                    displayName
                )
            );
            if (axisValues.length > 0) {
                const axisSpan = createCanvasEl('div', 'station-item-location');
                axisSpan.replaceChildren(
                    ...axisValues.map((line) =>
                        createCanvasEl(
                            'div',
                            'station-item-location-line',
                            line
                        )
                    )
                );
                itemContent.appendChild(axisSpan);
            }
            item.appendChild(itemContent);
            if (isEditMode && drawing?.id) {
                displayedDrawingIds.push(drawing.id);
                const linkButton = createLinkButton(() => {
                    const nextLinked = !this.outlineEditor.isDrawingLinked(
                        drawing.id,
                        glyphNameForLinkState
                    );
                    this.outlineEditor.setDrawingLinked(
                        drawing.id,
                        nextLinked,
                        glyphNameForLinkState
                    );
                    refreshDrawingLinkControls();
                });
                linkButton.setAttribute('data-drawing-id', drawing.id);
                drawingLinkButtons.push(linkButton);
                item.appendChild(linkButton);
                if (!isDrawingCompatibleWithActive(drawing))
                    item.appendChild(createCompatibilityIndicator());
            }
            item.addEventListener('click', () => {
                if (isEditMode && drawing) {
                    void (async () => {
                        await this.outlineEditor.flushPendingKeyboardPreviewCommit();
                        this.outlineEditor.selectRootFeatureVariationForDrawing(
                            drawing.id
                        );
                        await this.outlineEditor.selectDrawing({
                            id: drawing.id,
                            name: drawing.name,
                            master: drawing.station,
                            location: drawing.location,
                            shapes: drawing.shapes || [],
                            width: drawing.width,
                            isInterpolated: false
                        } as any);
                    })();
                } else {
                    void this.selectStation(
                        station.id!,
                        station.location || {}
                    );
                }
                if (isViewFocused('view-editor'))
                    setTimeout(() => this.canvas!.focus(), 0);
            });
            if (target) attachDrawingContextMenu(item, target);
            return item;
        };
        const buildContextTarget = (
            stationId: string,
            layerId: string | null,
            location: DesignspaceLocation | undefined,
            isStationBound: boolean
        ): DrawingListContextTarget => ({
            glyphName: glyphNameForLinkState,
            stationId,
            layerId,
            userspaceLocation: getUserspaceLocationForDisplay(location),
            designLocation: location || null,
            isStationBound
        });
        for (const station of fontModel.stations) {
            const stationName =
                typeof station.name === 'string'
                    ? station.name
                    : station.name && 'dflt' in station.name
                      ? station.name.dflt
                      : station.name && 'en' in station.name
                        ? station.name.en
                        : null;
            if (isEditMode) {
                const defaultDrawing = glyphDrawings.find((drawing) => {
                    const drawingStation = drawing.station;
                    const isFeatureVariationStationDrawing =
                        glyph instanceof FeatureVariationGlyph &&
                        drawingStation &&
                        typeof drawingStation === 'object' &&
                        'type' in drawingStation &&
                        drawingStation.type === 'AssociatedWithMaster' &&
                        (!drawing.location ||
                            Object.keys(drawing.location).length === 0);
                    return (
                        drawingStation &&
                        typeof drawingStation === 'object' &&
                        'type' in drawingStation &&
                        (drawingStation.type === 'DefaultForMaster' ||
                            isFeatureVariationStationDrawing) &&
                        getDrawingStationId(drawing) === station.id
                    );
                });
                const freeDrawings = glyphDrawings
                    .filter(
                        (drawing) =>
                            isAssociatedFreeDrawing(drawing) &&
                            getDrawingStationId(drawing) === station.id &&
                            drawing.id !== defaultDrawing?.id
                    )
                    .sort((left, right) =>
                        compareLocationMaps(
                            (left.location || {}) as Record<string, any>,
                            (right.location || {}) as Record<string, any>,
                            axesOrder
                        )
                    );
                if (defaultDrawing) {
                    stationsList.appendChild(
                        createDrawingItem(
                            station,
                            defaultDrawing,
                            stationName || 'Default',
                            formatAxisValues(station.location),
                            false,
                            buildContextTarget(
                                station.id,
                                defaultDrawing.id || null,
                                station.location,
                                true
                            )
                        )
                    );
                }
                for (const freeDrawing of freeDrawings) {
                    stationsList.appendChild(
                        createDrawingItem(
                            station,
                            freeDrawing,
                            freeDrawing.getComputedName(),
                            formatAxisValues(freeDrawing.location),
                            true,
                            buildContextTarget(
                                station.id,
                                freeDrawing.id || null,
                                freeDrawing.location,
                                false
                            )
                        )
                    );
                }
            } else {
                const stationDrawing = glyphDrawings.find((l) => {
                    const lm = l.station;
                    return (
                        lm &&
                        typeof lm === 'object' &&
                        'type' in lm &&
                        lm.type === 'DefaultForMaster' &&
                        getDrawingStationId(l) === station.id
                    );
                });
                stationsList.appendChild(
                    createDrawingItem(
                        station,
                        stationDrawing,
                        stationName || 'Default',
                        formatAxisValues(station.location),
                        false,
                        undefined
                    )
                );
            }
        }
        drawingsWidget.appendChild(stationsList);
        refreshDrawingLinkControls();
        if (featureVariationsWidget)
            targetContainer.appendChild(featureVariationsWidget);
        targetContainer.appendChild(drawingsWidget);
        // In edit mode, add glyph_stack debug label (development mode only, not in test mode)
        if (isEditMode && window.isDevelopment?.() && !window.isTestMode?.()) {
            const stackLabel = createCanvasEl(
                'div',
                'glyph-stack-debug',
                `Stack: ${this.outlineEditor.glyphStack || '(none)'}`
            );
            stackLabel.style.cssText = `
                margin-top: 8px;
                padding: 8px;
                background: var(--input-bg);
                border-radius: 4px;
                font-family: 'IBM Plex Sans', monospace;
                font-size: 11px;
                color: var(--text-muted);
                word-break: break-all;
                line-height: 1.4;
            `;
            this.glyphStackLabel = stackLabel;
            targetContainer.appendChild(stackLabel);
        }
        // In edit mode, auto-select a drawing if current axis values match a drawing's station location
        if (isEditMode && autoSelectDrawing)
            await this.outlineEditor.autoSelectMatchingDrawing();
    }
    async selectStation(
        stationId: string,
        stationLocation: DesignspaceLocation
    ): Promise<void> {
        // Ensure a full compile before drawing/station switch
        await fontManager.ensureFullEditingCompile();
        this.textModeEscapeState.clear();
        // Select a station and animate to its location
        console.log(
            '[GlyphCanvas] Selecting station:',
            stationId,
            'with design location:',
            stationLocation
        );
        // Convert design location to userspace location
        const fontModel = fontManager.currentFont?.fontModel;
        if (!fontModel?.axes) {
            console.warn(
                '[GlyphCanvas] Cannot convert location: no axes available'
            );
            return;
        }
        const userspaceLocation = designspaceToUserspace(
            stationLocation,
            fontModel.axes as any
        );
        console.log(
            '[GlyphCanvas] Converted to userspace location:',
            userspaceLocation
        );
        // Store selected station ID
        this.applyTextModeKerningStationChange(stationId);
        // Update station list UI
        this.updateStationSelection();
        this.updatePropertyPanel();
        // Capture cursor position for auto-pan during animation
        this.captureTextModeAutoPanAnchor();
        // Animate to station location (10 frames) using userspace coordinates
        await this.animateToLocation(userspaceLocation, 10);
        // Clear auto-pan anchor after animation
        this.textModeAutoPanAnchorScreen = null;
        // Update URL with new location after animation completes (only if sync enabled)
        if (isSyncEnabled()) {
            updateUrlState({
                location: encodeLocation(this.axesManager!.variationSettings)
            });
        }
    }
    async cycleStations(moveUp: boolean): Promise<void> {
        // Cycle through stations with Cmd+Up (previous) or Cmd+Down (next) in text mode
        const fontModel = fontManager.currentFont?.fontModel;
        if (!fontModel?.stations || fontModel.stations.length === 0) return;
        const stations = fontModel.stations;
        const currentStationId = this.textRunEditor!.selectedStationId;
        // Find current station index
        let currentIndex = stations.findIndex((m) => m.id === currentStationId);
        // If no station selected or not found, select first station
        if (currentIndex === -1) {
            await this.selectStation(
                stations[0].id!,
                stations[0].location || {}
            );
            return;
        }
        // Calculate next index (with wrapping)
        let nextIndex;
        if (moveUp) {
            nextIndex = currentIndex - 1;
            if (nextIndex < 0) {
                nextIndex = stations.length - 1; // Wrap to last
            }
        } else {
            nextIndex = currentIndex + 1;
            if (nextIndex >= stations.length) {
                nextIndex = 0; // Wrap to first
            }
        }
        // Select the next station
        await this.selectStation(
            stations[nextIndex].id!,
            stations[nextIndex].location || {}
        );
    }
    updateStationSelection(): void {
        // Update the visual selection highlight for station items
        if (!this.propertiesSection) return;
        const stationItems =
            this.propertiesSection.querySelectorAll('[data-station-id]');
        stationItems.forEach((item: any) => {
            const stationId = item.getAttribute('data-station-id');
            if (stationId === this.textRunEditor!.selectedStationId)
                item.classList.add('selected');
            else item.classList.remove('selected');
        });
    }
    async finalizeTextModeSliderInteraction(): Promise<void> {
        if (
            this.outlineEditor.active ||
            !this.textRunEditor ||
            !this.axesManager
        )
            return;
        await this.autoSelectMatchingStation();
        if (this.textRunEditor.selectedStationId !== null) {
            this.textModeEscapeState.sync(
                this.textRunEditor.selectedStationId,
                this.axesManager.variationSettings
            );
            console.log(
                '[GlyphCanvas] Updated previous text mode state to new station:',
                {
                    stationId: this.textRunEditor.selectedStationId,
                    settings: this.axesManager.variationSettings
                }
            );
        }
    }
    alignTextModeEscapeStateWithCurrentStation(): void {
        if (
            this.outlineEditor.active ||
            !this.textRunEditor ||
            !this.axesManager
        )
            return;
        this.textModeEscapeState.sync(
            this.textRunEditor.selectedStationId,
            this.axesManager.variationSettings
        );
    }
    async handleTextModeEscapeKey(e: KeyboardEvent): Promise<void> {
        // Check if editor view is focused
        if (!isViewFocused('view-editor')) return;
        if (this.contextualPositioning?.onEscape(e)) return;
        if (this.axesManager?.isLoopAnimating) {
            e.preventDefault();
            this.axesManager.stopAllLoopAnimations();
            return;
        }
        if (!this.textModeEscapeState.hasSavedState()) return;
        e.preventDefault();
        if (
            this.textModeEscapeState.matchesCurrent(
                this.textRunEditor?.selectedStationId || null
            )
        ) {
            this.textModeEscapeState.clear();
            return;
        }
        const previousState = this.textModeEscapeState.consume();
        if (!previousState) return;
        const fontModel = fontManager.currentFont?.fontModel;
        const previousStation = fontModel?.stations?.find(
            (station) => station.id === previousState.selectionId
        );
        if (previousStation?.location) {
            await this.selectStation(
                previousState.selectionId,
                previousStation.location
            );
            return;
        }
        if (previousState.variationSettings)
            await this.animateToLocation(previousState.variationSettings, 10);
    }
    async autoSelectMatchingStation(): Promise<void> {
        // Check if current axis values match a station location
        // If so, select that station. If not, deselect current station.
        console.log('[GlyphCanvas] autoSelectMatchingStation called');
        if (!fontManager.currentFont?.fontModel) {
            console.log('[GlyphCanvas] No font model, returning');
            return;
        }
        if (this.outlineEditor.active) {
            console.log('[GlyphCanvas] Outline editor active, returning');
            return; // Only for text mode
        }
        const fontModel = fontManager.currentFont.fontModel;
        if (!fontModel.stations || !fontModel.axes) {
            console.log('[GlyphCanvas] No stations or axes, returning');
            return;
        }
        const currentLocationUserspace: UserspaceLocation = {};
        // Get current location from axes manager (userspace coordinates)
        if (!this.axesManager) {
            console.log('[GlyphCanvas] No axes manager, returning');
            return;
        }
        const axes = await this.axesManager.getVariationAxes();
        for (const axis of axes) {
            currentLocationUserspace[axis.tag] =
                this.axesManager.getAxisValue(axis.tag) || axis.default;
        }
        // Convert to designspace for comparison with station.location (which is in designspace)
        const currentLocation = userspaceToDesignspace(
            currentLocationUserspace,
            fontModel.axes as any
        );
        // Check each station for a match (tolerance of 0.5)
        const tolerance = 0.5;
        let matchingStation: any = null;
        console.log(
            '[GlyphCanvas] Checking stations. Current location (userspace):',
            currentLocationUserspace,
            '(designspace):',
            currentLocation
        );
        for (const station of fontModel.stations) {
            if (!station.location) continue;
            // Compare in designspace - both are in designspace
            const stationLocation = station.location;
            console.log(
                '[GlyphCanvas] Station',
                station.id,
                'location (designspace):',
                stationLocation
            );
            // Check if all axes match within tolerance
            let allMatch = true;
            for (const tag in stationLocation) {
                const stationValue = Number(stationLocation[tag]);
                const currentValue =
                    currentLocation[tag] === undefined
                        ? undefined
                        : Number(currentLocation[tag]);
                if (currentValue === undefined) {
                    allMatch = false;
                    break;
                }
                const diff = Math.abs(stationValue - currentValue);
                console.log(
                    `[GlyphCanvas]   Axis ${tag}: station=${stationValue}, current=${currentValue}, diff=${diff}, match=${diff <= tolerance}`
                );
                if (Math.abs(stationValue - currentValue) > tolerance) {
                    allMatch = false;
                    break;
                }
            }
            console.log(
                '[GlyphCanvas] Station',
                station.id,
                'allMatch:',
                allMatch
            );
            if (allMatch) {
                matchingStation = station;
                break;
            }
        }
        // Update selection based on match
        if (
            matchingStation &&
            this.textRunEditor!.selectedStationId !== matchingStation.id
        ) {
            console.log(
                '[GlyphCanvas] Auto-selecting station:',
                matchingStation.id
            );
            this.applyTextModeKerningStationChange(matchingStation.id);
            this.updateStationSelection();
            this.updatePropertyPanel();
        } else if (
            !matchingStation &&
            this.textRunEditor!.selectedStationId !== null
        ) {
            console.log('[GlyphCanvas] Deselecting station (no match)');
            this.applyTextModeKerningStationChange(null);
            this.updateStationSelection();
            this.updatePropertyPanel();
        }
    }
    async animateToLocation(
        targetLocation: UserspaceLocation,
        frames: number
    ): Promise<void> {
        // Animate userspace axis values from current to target over specified frames
        const startLocation: UserspaceLocation = {};
        const isEditing = this.outlineEditor.active;
        const previousIsAnimating = this.axesManager!.isAnimating;
        if (isEditing) this.outlineEditor.onSliderMouseDown();
        this.axesManager!.isAnimating = true;
        // Get current location from axes manager
        for (const tag in targetLocation) {
            startLocation[tag] =
                this.axesManager!.getAxisValue(tag) ?? targetLocation[tag];
        }
        console.log(
            '[GlyphCanvas] Animating from',
            startLocation,
            'to',
            targetLocation
        );
        // Animate over frames
        for (let frame = 0; frame <= frames; frame++) {
            const t = frame / frames; // 0 to 1
            const currentLocation: UserspaceLocation = {};
            for (const tag in targetLocation) {
                const startValue = Number(startLocation[tag]);
                const targetValue = Number(targetLocation[tag]);
                currentLocation[tag] =
                    startValue + (targetValue - startValue) * t;
            }
            // Update axes
            for (const tag in currentLocation) {
                this.axesManager!.setAxisValue(
                    tag,
                    Number(currentLocation[tag])
                );
            }
            // Update axis sliders UI to show the animation
            this.axesManager!.updateAxisSliders();
            if (isEditing) this.outlineEditor.animationInProgress();
            else {
                // Shape text with HarfBuzz and apply auto-pan for all frames
                this.textRunEditor!.shapeText(true); // Skip render - we'll render after auto-pan
                this.applyTextModeAutoPanAdjustment();
                this.render();
            }
            // Wait for next frame
            if (frame < frames)
                await new Promise((resolve) => requestAnimationFrame(resolve));
        }
        // Snap to exact target values at the end to avoid accumulated float drift.
        for (const tag in targetLocation)
            this.axesManager!.setAxisValue(tag, Number(targetLocation[tag]));
        this.axesManager!.updateAxisSliders();
        this.axesManager!.isAnimating = false;
        if (isEditing) await this.outlineEditor.onSliderMouseUp();
        else {
            this.textRunEditor!.shapeText(true);
            this.applyTextModeAutoPanAdjustment();
            this.render();
        }
        this.axesManager!.isAnimating = previousIsAnimating;
        // Notify listeners (e.g. glyph overview) about the final location
        const finalLocation: UserspaceLocation = {};
        for (const tag in targetLocation)
            finalLocation[tag] = Math.round(Number(targetLocation[tag]));
        window.dispatchEvent(
            new CustomEvent('variationLocationChanged', {
                detail: { location: finalLocation }
            })
        );
        await this.autoSelectMatchingStation();
    }
    getCurrentGlyphName(): string {
        // Get the selected glyph index
        const selectedIndex = this.textRunEditor!.selectedGlyphIndex;
        if (
            selectedIndex < 0 ||
            selectedIndex >= this.textRunEditor!.shapedGlyphs.length
        )
            return 'undefined';
        // Get glyph ID from shaped glyphs (after OpenType feature substitutions)
        const shapedGlyph = this.textRunEditor!.shapedGlyphs[selectedIndex];
        if (shapedGlyph.explicitGlyphName) return shapedGlyph.explicitGlyphName;
        const glyphId = shapedGlyph.g;
        const bufferedGlyphName =
            this.textRunEditor!.glyphNameBuffer[selectedIndex] || null;
        // Get actual glyph name from the shaped glyph ID
        // This ensures we edit the correct glyph (e.g., "a.ss04" instead of "a")
        if (this.textRunEditor!.fontBlob) {
            try {
                const glyphName = get_glyph_name(
                    this.textRunEditor!.fontBlob,
                    glyphId
                );
                if (glyphName && glyphName !== '.notdef') return glyphName;
            } catch (e) {
                console.warn(`Failed to get glyph name for GID ${glyphId}:`, e);
            }
        }
        if (bufferedGlyphName) return bufferedGlyphName;
        // Fallback to GID if font blob is not available
        return `GID ${glyphId}`;
    }
    private refreshPropertyPanelAndActiveDrawing(): void {
        this.updatePropertyPanel();
        // Only render if we're on a drawing (not interpolating)
        // If interpolating, render will be called after interpolation completes
        if (this.outlineEditor.selectedDrawingId !== null) {
            this.render();
            this.outlineEditor.performHitDetection(null);
        }
    }
    doUIUpdate(): void {
        this.updateComponentBreadcrumb();
        this.updatePropertiesUI();
        this.refreshPropertyPanelAndActiveDrawing();
    }
    private dispatchModeActivationEvent(
        mode: 'text' | 'edit',
        source: string
    ): void {
        const eventName =
            mode === 'edit' ? 'editModeActivated' : 'textModeActivated';
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                const isModeActive =
                    mode === 'edit'
                        ? this.outlineEditor.active &&
                          this.textRunEditor!.selectedGlyphIndex >= 0
                        : !this.outlineEditor.active &&
                          this.textRunEditor!.selectedGlyphIndex === -1;
                if (!isModeActive) return;
                window.dispatchEvent(
                    new CustomEvent(eventName, {
                        detail: { mode, source }
                    })
                );
            });
        });
    }
    private getActiveEditModeRootGlyphName(): string | null {
        return this.outlineEditor.getAuthoringRootGlyphName() || null;
    }
    private async syncEditModeGlyphAfterTextMutation(): Promise<void> {
        const state = this.getPropertiesUiState();
        if (state.kind === 'updating' || !this.outlineEditor.active) return;
        const myGeneration = state.generation;
        const nextGlyphName = this.getCurrentGlyphName();
        if (!nextGlyphName || nextGlyphName === 'undefined') return;
        const nextAuthoringRootGlyphName =
            this.outlineEditor.getAuthoringGlyphName(nextGlyphName);
        const activeRootGlyphName = this.getActiveEditModeRootGlyphName();
        if (activeRootGlyphName === nextAuthoringRootGlyphName) return;
        if (activeRootGlyphName) {
            this.outlineEditor.prepareForGlyphSwitch(
                nextAuthoringRootGlyphName
            );
        }
        this.outlineEditor.drawingData = null;
        this.outlineEditor.glyphStack = '';
        this.outlineEditor.currentGlyphName = nextAuthoringRootGlyphName;
        await this.updatePropertiesUI();
        if (
            this.getPropertiesUiState().generation !== myGeneration ||
            !this.outlineEditor.active
        ) {
            return;
        }
        this.updateComponentBreadcrumb();
        this.refreshPropertyPanelAndActiveDrawing();
        this.outlineEditor.onGlyphSelected();
    }
    async doUIUpdateAsync(): Promise<void> {
        // Async version that waits for drawing data to be loaded
        this.updateComponentBreadcrumb();
        await this.updatePropertiesUI();
        this.refreshPropertyPanelAndActiveDrawing();
    }
    updateComponentBreadcrumb(): void {
        // This function now just calls updateEditorTitleBar
        // Keeping it for backward compatibility with existing calls
        this.outlineEditor.updateEditorTitleBar();
    }
    private getCurrentEditingDrawingModel(): Drawing | null {
        const fontModel = fontManager.currentFont?.fontModel;
        if (!fontModel) return null;
        const parsedStack = this.outlineEditor.parseGlyphStack();
        const currentStackItem =
            parsedStack.length > 0 ? parsedStack[parsedStack.length - 1] : null;
        const glyphName =
            currentStackItem?.glyphName ??
            this.outlineEditor.getAuthoringRootGlyphName();
        const drawingId =
            currentStackItem?.layerId ?? this.outlineEditor.selectedDrawingId;
        if (!glyphName || !drawingId) return null;
        const glyph = fontModel.resolveGlyphView(glyphName);
        if (!glyph) return null;
        return glyph.findDrawingById(drawingId) || null;
    }
    private getSelectedComponentModels(
        drawing: Drawing,
        componentIndices: readonly number[] = this.outlineEditor
            .selectedComponents
    ): Component[] {
        if (componentIndices.length === 0) return [];
        const components: Component[] = [];
        for (const componentIndex of componentIndices) {
            const shape = drawing.shapes?.[componentIndex];
            if (shape?.isComponent()) components.push(shape.asComponent());
        }
        return components;
    }
    private getSelectedAnchorModels(
        drawing: Drawing,
        anchorIndices: readonly number[] = this.outlineEditor.selectedAnchors
    ): Anchor[] {
        if (anchorIndices.length === 0) return [];
        const anchors: Anchor[] = [];
        for (const anchorIndex of anchorIndices) {
            const anchor = drawing.anchors?.[anchorIndex];
            if (anchor) anchors.push(anchor);
        }
        return anchors;
    }
    /** Drawing that owns local guides (foreground when editing a background). */
    private getGuideOwningDrawingModel(): Drawing | null {
        const drawing = this.getCurrentEditingDrawingModel();
        if (!drawing) return null;
        if (drawing.is_background) {
            const foreground = drawing.backgroundDrawing;
            return foreground && !foreground.is_background ? foreground : null;
        }
        return drawing;
    }
    private getCurrentEditingStationModel(): Station | null {
        const drawing =
            this.getGuideOwningDrawingModel() ||
            this.getCurrentEditingDrawingModel();
        if (!drawing) return null;
        const stationId =
            typeof drawing.station === 'object' && drawing.station
                ? drawing.station.master || null
                : null;
        if (!stationId) return null;
        const stations = fontManager.currentFont?.fontModel?.stations || [];
        return stations.find((station) => station.id === stationId) || null;
    }
    private getSelectedGuideModel(): Guide | null {
        const handle = this.outlineEditor.selectedGuideHandle;
        if (!handle) return null;
        if (handle.scope === 'drawing') {
            const drawing = this.getGuideOwningDrawingModel();
            return drawing?.guides?.[handle.index] || null;
        }
        const station = this.getCurrentEditingStationModel();
        return station?.guides?.[handle.index] || null;
    }
    private drawingHasAnchorNamed(
        drawing: Drawing,
        name: string,
        excludeIndices: number[] = []
    ): boolean {
        const excluded = new Set(excludeIndices);
        return (drawing.anchors || []).some(
            (anchor, index) =>
                !excluded.has(index) && (anchor.name || '') === name
        );
    }
    private canEditSelectedComponentTranslation(
        drawing: Drawing,
        components: Component[]
    ): boolean {
        return components.length > 0 && !drawing.isAutomaticAlignedDrawing();
    }
    private getAutomaticComponentAnchorOverrideOptions(
        drawing: Drawing,
        components: Component[]
    ): string[] {
        if (components.length !== 1 || !components[0].isAutomaticAligned())
            return [];
        return drawing.getAutomaticComponentTargetAnchorOptions(components[0]);
    }
    private getNormalizedComponentTransform(
        component: Component
    ): NormalizedDecomposedTransform {
        const transform =
            component.transform || DecomposedAffineTransform.identity();
        return {
            translation: [
                transform.translation?.[0] ?? 0,
                transform.translation?.[1] ?? 0
            ],
            scale: [transform.scale?.[0] ?? 1, transform.scale?.[1] ?? 1],
            rotation: transform.rotation ?? 0,
            skew: [transform.skew?.[0] ?? 0, transform.skew?.[1] ?? 0],
            order: (transform.order ?? 'RestOfTheWorld') as
                'Glyphs' | 'RestOfTheWorld'
        };
    }
    private getComponentTransformFieldValue(
        component: Component,
        field: ComponentTransformField
    ): number {
        const transform = this.getNormalizedComponentTransform(component);
        switch (field) {
            case 'translateX':
                return transform.translation[0];
            case 'translateY':
                return transform.translation[1];
            case 'rotation':
                return (transform.rotation * 180) / Math.PI;
            case 'scaleX':
                return transform.scale[0];
            case 'scaleY':
                return transform.scale[1];
            case 'skewX':
                return (transform.skew[0] * 180) / Math.PI;
            case 'skewY':
                return (transform.skew[1] * 180) / Math.PI;
        }
    }
    private setComponentTransformFieldValue(
        component: Component,
        field: ComponentTransformField,
        value: number
    ): boolean {
        const transform = this.getNormalizedComponentTransform(component);
        const next = {
            ...transform,
            translation: [
                transform.translation[0],
                transform.translation[1]
            ] as [number, number],
            scale: [transform.scale[0], transform.scale[1]] as [number, number],
            skew: [transform.skew[0], transform.skew[1]] as [number, number]
        };
        switch (field) {
            case 'translateX':
                next.translation[0] = value;
                break;
            case 'translateY':
                next.translation[1] = value;
                break;
            case 'rotation':
                next.rotation = (value * Math.PI) / 180;
                break;
            case 'scaleX':
                next.scale[0] = value;
                break;
            case 'scaleY':
                next.scale[1] = value;
                break;
            case 'skewX':
                next.skew[0] = (value * Math.PI) / 180;
                break;
            case 'skewY':
                next.skew[1] = (value * Math.PI) / 180;
                break;
        }
        const previous = this.getComponentTransformFieldValue(component, field);
        if (Math.abs(previous - value) <= 0.000001) return false;
        component.transform = next as Component['transform'];
        return true;
    }
    private setComponentAutoAlignmentValue(
        component: Component,
        enabled: boolean
    ): boolean {
        if (component.automaticAlignment === enabled) return false;
        component.automaticAlignment = enabled;
        return true;
    }
    /**
     * Open the single-glyph picker to replace the selected component reference.
     */
    private openComponentReferencePicker(
        drawing: Drawing,
        component: Component
    ): void {
        // The panel may have been drawn before a remote edit.
        const edit = this.beginSelectionPropertyEdit();
        if (!edit) return;
        const [selected] = this.getSelectedComponentModels(
            drawing,
            edit.components()
        );
        if (!selected) {
            this.updatePropertyPanel();
            return;
        }
        component = selected;
        const findComponent = this.holdComponent(drawing, component);
        window.findGlyphDialog.open({
            selectionMode: 'single',
            selectedGlyphNames: [component.reference],
            title: 'Replace Component',
            confirmLabel: 'Replace',
            onConfirm: (glyphNames) => {
                const reference = glyphNames[0];
                if (reference) {
                    this.trackPropertyCommit(
                        this.commitComponentReferenceChange(
                            drawing,
                            component,
                            reference,
                            findComponent
                        )
                    );
                }
            },
            onClose: () => {
                if (this.canvas) setTimeout(() => this.canvas!.focus(), 0);
            }
        });
    }
    private hasPendingKeyboardPreviewCommitToFlush(): boolean {
        return Boolean(
            this.outlineEditor?.isDragCommitInFlight ||
            this.outlineEditor?.hasPendingKeyboardPreviewCommit?.() ||
            (this.outlineEditor?.keyboardPreviewCommitState?.kind ?? 'idle') !==
                'idle'
        );
    }
    private flushPendingKeyboardPreviewIfNeeded(): Promise<void> | null {
        if (
            !GlyphCanvas.prototype.hasPendingKeyboardPreviewCommitToFlush.call(
                this
            )
        )
            return null;
        return this.outlineEditor.flushPendingKeyboardPreviewCommit?.() ?? null;
    }
    private async awaitPendingKeyboardPreviewFlush(): Promise<void> {
        const flushPromise =
            GlyphCanvas.prototype.flushPendingKeyboardPreviewIfNeeded.call(
                this
            );
        if (flushPromise) await flushPromise;
    }
    /**
     * Remember the drawing an edit is for. After an await, the function finds
     * it again, or returns null once it or its font is gone: the user may be
     * on another glyph, and a remote sync may have rebuilt the model.
     */
    private trackDrawing(drawing: Drawing): () => Drawing | null {
        const fontModel = window.currentFontModel;
        const isFontOpen = trackOpenFont();
        const drawingId = drawing.id;
        const glyphName = drawing.parent?.()?.name;
        return () => {
            const isSameModel = window.currentFontModel === fontModel;
            if (!isFontOpen()) return null;
            const liveModel = fontManager.currentFont?.fontModel;
            if (liveModel && glyphName && drawingId)
                return (
                    liveModel
                        .resolveGlyphView(glyphName)
                        ?.findDrawingById(drawingId) ?? null
                );
            return isSameModel ? drawing : null;
        };
    }
    private isEditingDrawing(drawing: Drawing): boolean {
        const active = this.getCurrentEditingDrawingModel();
        return (
            active?.id === drawing.id &&
            active?.parent()?.name === drawing.parent()?.name
        );
    }
    private propertyCommits?: Set<Promise<void>>;
    private trackPropertyCommit(commit: Promise<void> | void): void {
        if (!commit) return;
        const commits = (this.propertyCommits ??= new Set());
        const tracked = commit
            .catch((error: unknown) =>
                console.error('Property panel edit failed:', error)
            )
            .finally(() => commits.delete(tracked));
        commits.add(tracked);
    }
    /**
     * Resolves once every property panel edit and paced kerning write is in
     * the font. Returns undefined when nothing is waiting.
     */
    flushPendingPropertyEdits(): Promise<void> | undefined {
        this.textModeKerningWrites.flush();
        if (!this.propertyCommits?.size) return undefined;
        return Promise.all(this.propertyCommits).then(() =>
            this.textModeKerningWrites.flush()
        );
    }
    private shouldHandleEditorCanvasKeyEvent(e: KeyboardEvent): boolean {
        if (!isViewFocused('view-editor')) {
            // View activation via keyboard can leave the canvas focused
            // briefly; never type into the editor unless it is the focused view.
            return false;
        }
        if (this.shouldBlockTextEditingDuringLoopAnimation(e)) {
            e.preventDefault();
            e.stopPropagation();
            return false;
        }
        return true;
    }
    private preparePropertyPanelDrawing(options?: {
        skipIfDragging?: boolean;
    }): Drawing | null | Promise<Drawing | null> {
        if (options?.skipIfDragging && this.outlineEditor.draggingSomething)
            return null;
        const flushPromise =
            GlyphCanvas.prototype.flushPendingKeyboardPreviewIfNeeded.call(
                this
            );
        // Before the await: the user may move on while the flush runs.
        const drawing = this.getCurrentEditingDrawingModel();
        if (!flushPromise || !drawing) return drawing;
        const resolve = GlyphCanvas.prototype.trackDrawing.call(this, drawing);
        return flushPromise.then(() =>
            options?.skipIfDragging && this.outlineEditor.draggingSomething
                ? null
                : resolve()
        );
    }
    private async awaitPreparedPropertyPanelDrawing(options?: {
        skipIfDragging?: boolean;
    }): Promise<Drawing | null> {
        const prepared = GlyphCanvas.prototype.preparePropertyPanelDrawing.call(
            this,
            options
        );
        return prepared instanceof Promise ? await prepared : prepared;
    }
    /**
     * Call before resolving a selection index to a model item: a remote edit
     * may have moved the items since the canvas showed them. The commit
     * functions ask for the result.
     */
    private beginSelectionPropertyEdit(): SelectionEdit | null {
        const editor = this.outlineEditor;
        const begun: SelectionEdit['begun'] | null =
            // A nudge or drag under way was in step when it started.
            (editor.isInteractiveEditActive?.() ?? true)
                ? 'edit-under-way'
                : editor.beginCanvasEdit();
        if (!begun) {
            this.updatePropertyPanel();
            return null;
        }
        const anchors = [...(editor.selectedAnchors ?? [])];
        const components = [...(editor.selectedComponents ?? [])];
        // Only the commit of a nudge makes the caller wait.
        const follow =
            GlyphCanvas.prototype.hasPendingKeyboardPreviewCommitToFlush.call(
                this
            )
                ? editor.holdCanvasItems?.()
                : null;
        return {
            begun,
            anchors: () =>
                follow ? keepMapped(anchors, follow().anchor) : anchors,
            components: () =>
                follow ? keepMapped(components, follow().shape) : components
        };
    }
    /** Remember the selected guide, to find the same one after an await. */
    private holdSelectedGuide(): () => FoundGuide | null {
        const editor = this.outlineEditor;
        const handle = editor.selectedGuideHandle;
        const drawing = this.getGuideOwningDrawingModel();
        const station = this.getCurrentEditingStationModel();
        const isGlobal = handle?.scope === 'station';
        const owner = isGlobal ? station : drawing;
        if (!handle || !drawing || !owner) return () => null;
        const itemsOf = ({ guides }: Drawing | Station) =>
            (guides ?? []).map(({ id, name, pos }) => ({
                id,
                name,
                pos: { x: pos.x, y: pos.y, angle: pos.angle }
            }));
        const shown = editor.readShownGuides?.() ?? itemsOf(owner);
        const resolveDrawing = this.trackDrawing(drawing);
        return () => {
            const liveDrawing = resolveDrawing();
            const liveStation =
                fontManager.currentFont?.fontModel?.stations?.find(
                    ({ id }) => id === station?.id
                ) ?? null;
            const liveOwner = isGlobal ? liveStation : liveDrawing;
            if (!liveDrawing || !liveOwner) return null;
            const index = mapItemIndices(
                shown,
                itemsOf(liveOwner)
            )(handle.index);
            const guide = index === null ? null : liveOwner.guides?.[index];
            return guide && index !== null
                ? { guide, index, drawing: liveDrawing, station: liveStation }
                : null;
        };
    }
    /**
     * Remember a component, to find the same one later. The model object only
     * names a place in the list, which another component may have by then.
     */
    private holdComponent(
        drawing: Drawing,
        component: Component
    ): () => { drawing: Drawing; index: number } | null {
        const shapesOf = ({ shapes }: Drawing) =>
            cloneJsonValue(shapes?.map((shape) => shape.toJSON()) ?? []);
        const resolveDrawing = this.trackDrawing(drawing);
        const shapes = shapesOf(drawing);
        const path = component.getPath();
        const oldIndex = Number(path[path.lastIndexOf('shapes') + 1]);
        return () => {
            const live = resolveDrawing();
            const index =
                live && shapes[oldIndex]
                    ? mapDrawingIndices(
                          { shapes },
                          { shapes: shapesOf(live) }
                      ).shape(oldIndex)
                    : null;
            return live && index !== null ? { drawing: live, index } : null;
        };
    }
    /**
     * Replace a component reference in the normal component update transaction.
     */
    private async commitComponentReferenceChange(
        drawing: Drawing,
        component: Component,
        reference: string,
        findComponent = this.holdComponent(drawing, component)
    ): Promise<void> {
        await GlyphCanvas.prototype.awaitPendingKeyboardPreviewFlush.call(this);
        const edit =
            GlyphCanvas.prototype.beginSelectionPropertyEdit.call(this);
        if (!edit) return;
        const found = findComponent();
        if (!found) {
            this.updatePropertyPanel();
            return;
        }
        drawing = found.drawing;
        const targetComponentIndex = found.index;
        const glyphName = drawing.parent()?.name;
        if (!glyphName) return;
        const target = drawing.shapes?.[targetComponentIndex];
        if (
            !target?.isComponent() ||
            !reference ||
            target.asComponent().reference === reference
        ) {
            this.updatePropertyPanel();
            return;
        }
        const linkedDrawings = drawing._getLinkedDrawings?.() || [];
        const targetComponents = [drawing, ...linkedDrawings].map(
            (targetDrawing) => targetDrawing.shapes?.[targetComponentIndex]
        );
        if (targetComponents.some((shape) => !shape?.isComponent())) return;
        await this.commitAndFinalizeDrawingMutation({
            edit,
            label: 'Replace component reference',
            compileChangeSource: 'keyboard-outline',
            kind: 'component',
            drawingId: drawing.id ?? null,
            recomputeGlyphName: glyphName,
            structuralTargets: this.buildStructuralDrawingTargets(glyphName, [
                drawing,
                ...linkedDrawings
            ]),
            mutate: () => {
                for (const targetComponent of targetComponents) {
                    if (targetComponent?.isComponent())
                        targetComponent.asComponent().reference = reference;
                }
            }
        });
    }
    /**
     * Open the single-glyph picker for a component placed at the origin.
     */
    public openAddComponentDialog(): void {
        const drawing = this.getCurrentEditingDrawingModel();
        if (!drawing) return;
        window.findGlyphDialog.open({
            selectionMode: 'single',
            title: 'Add Component',
            confirmLabel: 'Add',
            searchMemoryKey: 'add-component',
            onConfirm: (glyphNames) => {
                const reference = glyphNames[0];
                if (reference)
                    this.trackPropertyCommit(
                        this.addComponentToDrawing(drawing, reference)
                    );
            },
            onClose: () => this.focusCanvasNextTick()
        });
    }
    /**
     * Prompt for an anchor name and add it at the captured canvas position.
     */
    private alertIfAnchorNameExists(
        drawing: Drawing,
        name: string,
        options?: { excludeIndices?: number[]; linkedDrawings?: Drawing[] }
    ): boolean {
        if (
            this.drawingHasAnchorNamed(drawing, name, options?.excludeIndices)
        ) {
            window.alert(
                `An anchor named “${name}” already exists on this drawing.`
            );
            return true;
        }
        if (
            options?.linkedDrawings?.some((d) =>
                this.drawingHasAnchorNamed(d, name)
            )
        ) {
            window.alert(
                `An anchor named “${name}” already exists on a linked drawing.`
            );
            return true;
        }
        return false;
    }
    public async openAddAnchorDialogAt(position: {
        x: number;
        y: number;
    }): Promise<void> {
        const drawing = this.getCurrentEditingDrawingModel();
        if (!drawing || drawing.is_background) return;
        const rawName = window.prompt('Anchor name');
        const name = rawName?.trim();
        if (!name) {
            this.focusCanvasNextTick();
            return;
        }
        if (this.alertIfAnchorNameExists(drawing, name)) {
            this.focusCanvasNextTick();
            return;
        }
        await this.addAnchorAtPosition(drawing, name, position);
    }
    private runDrawingPropertyPanelTransaction<T>(
        label: string,
        compileChangeSource: string,
        compileEditType: 'guide' | null,
        mutate: () => T,
        options?: {
            recomputeGlyphName?: string | null;
            afterRecompute?: () => void;
        }
    ): { result: T; affectedGlyphNames: Set<string> } | null {
        const affectedGlyphNames = new Set<string>(
            options?.recomputeGlyphName ? [options.recomputeGlyphName] : []
        );
        try {
            return runBridgeTransaction(
                window.patchSyncEngine,
                label,
                null,
                { compileChangeSource, compileEditType },
                () => {
                    const result = mutate();
                    if (options?.recomputeGlyphName) {
                        for (const affectedGlyphName of fontManager.currentFont?.fontModel?.recomputeMetricsKeys(
                            new Set([options.recomputeGlyphName])
                        ) || [])
                            affectedGlyphNames.add(affectedGlyphName);
                    }
                    options?.afterRecompute?.();
                    return { result, affectedGlyphNames };
                }
            );
        } catch (error) {
            reportRefusedEdit(error);
            this.updatePropertyPanel();
            return null;
        }
    }
    /**
     * Insert a local (drawing) guideline at the captured canvas position with no
     * name, select it, and ensure guidelines are visible.
     */
    public async addGuideAtPosition(position: {
        x: number;
        y: number;
    }): Promise<void> {
        const drawing =
            await GlyphCanvas.prototype.awaitPreparedPropertyPanelDrawing.call(
                this
            );
        if (!drawing || drawing.is_background) return;
        const tx = this.runDrawingPropertyPanelTransaction(
            'Add guide',
            'keyboard-guide',
            'guide',
            () => {
                drawing.addGuide({
                    x: Math.round(position.x),
                    y: Math.round(position.y),
                    angle: 0
                });
            }
        );
        if (!tx) return;
        if (!this.isEditingDrawing(drawing)) return;
        const guideIndex = (drawing.guides?.length ?? 1) - 1;
        this.clearOutlineSelection();
        this.outlineEditor.selectedGuideHandle =
            guideIndex >= 0 ? { scope: 'drawing', index: guideIndex } : null;
        if (!this.outlineEditor.guidelinesVisible)
            this.outlineEditor.setGuidelinesVisible(true);
        await this.finalizeGuidePropertyPanelMutation();
        this.focusCanvasNextTick();
    }
    private clearOutlineSelection(): void {
        this.outlineEditor.selectedPoints = [];
        this.outlineEditor.selectedAnchors = [];
        this.outlineEditor.selectedComponents = [];
        this.outlineEditor.selectedGuideHandle = null;
        this.outlineEditor.selectedSidebearingHandle = null;
    }
    private claimEvent(e: Event | null): void {
        e?.preventDefault();
        e?.stopPropagation();
        e?.stopImmediatePropagation();
    }
    private focusCanvasNextTick(): void {
        if (this.canvas) setTimeout(() => this.canvas!.focus(), 0);
    }
    private updateMouseCanvasPositionAndHitTest(e: MouseEvent): {
        rect: DOMRect;
        hitTested: boolean;
    } {
        const rect = this.canvas!.getBoundingClientRect();
        this.mouseX = e.clientX - rect.left;
        this.mouseY = e.clientY - rect.top;
        this.mouseCanvasX = (this.mouseX * this.canvas!.width) / rect.width;
        this.mouseCanvasY = (this.mouseY * this.canvas!.height) / rect.height;
        if (this.measurementTool.shouldBlockHitDetection())
            return { rect, hitTested: false };
        this.outlineEditor.performHitDetection(e);
        this.updateHoveredGlyph();
        return { rect, hitTested: true };
    }
    private buildStructuralDrawingTargets(
        glyphName: string,
        drawings: Drawing[]
    ): { glyphName: string; layerId: string }[] {
        return drawings
            .filter((targetDrawing) => !!targetDrawing.id)
            .map((targetDrawing) => ({
                glyphName,
                layerId: targetDrawing.id!
            }));
    }
    private requireActiveDrawingForMutation(
        drawing: Drawing
    ): { activeDrawing: Drawing; glyphName: string } | null {
        const activeDrawing = this.getCurrentEditingDrawingModel();
        const glyphName = activeDrawing?.parent()?.name;
        if (
            !activeDrawing ||
            !glyphName ||
            activeDrawing.id !== drawing.id ||
            glyphName !== drawing.parent()?.name
        )
            return null;
        return { activeDrawing, glyphName };
    }
    private async commitAndFinalizeDrawingMutation(options: {
        edit: SelectionEdit | 'adds-an-item';
        label: string;
        compileChangeSource: string;
        kind: 'component' | 'anchor';
        drawingId: string | null;
        recomputeGlyphName: string;
        structuralTargets?: { glyphName: string; layerId: string }[];
        mutate: () => boolean | void;
        beforeFinalize?: () => void;
    }): Promise<void> {
        const tx = this.runDrawingPropertyPanelTransaction(
            options.label,
            options.compileChangeSource,
            null,
            options.mutate,
            {
                recomputeGlyphName: options.recomputeGlyphName,
                afterRecompute: options.structuralTargets
                    ? () => {
                          if (options.kind === 'component') {
                              this.outlineEditor.prepareComponentStructuralChange(
                                  options.structuralTargets!
                              );
                          } else {
                              this.outlineEditor.prepareAnchorStructuralChange(
                                  options.structuralTargets!
                              );
                          }
                      }
                    : undefined
            }
        );
        if (!tx) return;
        if (tx.result === false) {
            this.updatePropertyPanel();
            return;
        }
        options.beforeFinalize?.();
        await this.finalizeDrawingPropertyPanelMutation(
            options.kind,
            Array.from(tx.affectedGlyphNames),
            options.drawingId
        );
    }
    private async commitAddDrawingItem(options: {
        activeDrawing: Drawing;
        glyphName: string;
        targetDrawings: Drawing[];
        label: string;
        compileChangeSource: string;
        kind: 'component' | 'anchor';
        mutate: () => void;
        beforeFinalize: () => void;
    }): Promise<void> {
        await this.commitAndFinalizeDrawingMutation({
            edit: 'adds-an-item',
            label: options.label,
            compileChangeSource: options.compileChangeSource,
            kind: options.kind,
            drawingId: options.activeDrawing.id ?? null,
            recomputeGlyphName: options.glyphName,
            structuralTargets: this.buildStructuralDrawingTargets(
                options.glyphName,
                options.targetDrawings
            ),
            mutate: options.mutate,
            beforeFinalize: options.beforeFinalize
        });
    }
    /**
     * Insert a component and select it.
     */
    private async addComponentToDrawing(
        drawing: Drawing,
        reference: string
    ): Promise<void> {
        const resolved = this.requireActiveDrawingForMutation(drawing);
        if (!resolved) return;
        const { activeDrawing, glyphName } = resolved;
        const targetDrawings = [
            activeDrawing,
            ...(activeDrawing._getLinkedDrawings?.() || [])
        ];
        await this.commitAddDrawingItem({
            activeDrawing,
            glyphName,
            targetDrawings,
            label: 'Add component',
            compileChangeSource: 'keyboard-outline',
            kind: 'component',
            mutate: () => {
                for (const targetDrawing of targetDrawings)
                    targetDrawing.addComponent(reference);
                if (
                    activeDrawing.is_background &&
                    activeDrawing.id &&
                    this.outlineEditor.selectedDrawingId !== activeDrawing.id
                ) {
                    this.outlineEditor.selectedDrawingId = activeDrawing.id;
                    this.outlineEditor.rebuildGlyphStackWithNewDrawing(
                        activeDrawing.id
                    );
                }
            },
            beforeFinalize: () => {
                const shapeIndex = (activeDrawing.shapes?.length ?? 1) - 1;
                if (shapeIndex >= 0)
                    this.outlineEditor.selectedComponents = [shapeIndex];
            }
        });
    }
    /**
     * Insert an anchor at the captured canvas position and select it.
     */
    private async addAnchorAtPosition(
        drawing: Drawing,
        name: string,
        position: { x: number; y: number }
    ): Promise<void> {
        const resolved = this.requireActiveDrawingForMutation(drawing);
        if (!resolved) return;
        const { activeDrawing, glyphName } = resolved;
        const linkedDrawings = activeDrawing._getLinkedDrawings?.() || [];
        if (
            this.alertIfAnchorNameExists(activeDrawing, name, {
                linkedDrawings
            })
        )
            return;
        const targetDrawings = [activeDrawing, ...linkedDrawings];
        const roundedX = Math.round(position.x);
        const roundedY = Math.round(position.y);
        await this.commitAddDrawingItem({
            activeDrawing,
            glyphName,
            targetDrawings,
            label: 'Add anchor',
            compileChangeSource: 'keyboard-anchor',
            kind: 'anchor',
            mutate: () => {
                for (const targetDrawing of targetDrawings)
                    targetDrawing.addAnchor(roundedX, roundedY, name);
            },
            beforeFinalize: () => {
                const anchorIndex = (activeDrawing.anchors?.length ?? 1) - 1;
                if (anchorIndex >= 0) {
                    this.clearOutlineSelection();
                    this.outlineEditor.selectedAnchors = [anchorIndex];
                }
            }
        });
    }
    private getComponentAutoAlignmentState(
        components: Component[]
    ): ComponentCheckboxState {
        if (components.length === 0) return false;
        const values = components.map((component) =>
            component.isAutomaticAligned()
        );
        const first = values[0];
        return values.every((value) => value === first) ? first : 'mixed';
    }
    private refreshAfterPropertyPanelEdit(render: boolean = true): void {
        this.updatePropertyPanel();
        this.outlineEditor.performHitDetection(null);
        if (render) this.render();
    }
    private async finalizeDrawingPropertyPanelMutation(
        kind: 'component' | 'anchor',
        affectedGlyphNames: string[],
        drawingId: string | null
    ): Promise<void> {
        try {
            // When PatchSyncEngine is active, the authoritative bridge Yjs
            // packet + shared committed-change funnel own worker sync and
            // compile wake-up. A second refreshGlyphsAfterModelBatch would
            // delete/recreate the selected drawing on the worker mirror and
            // diverge that drawing's CRDT identity from the bridge document
            // (COMPILATION_EDIT_POLICY §19 / property-panel rule).
            const bridgeOwnsCommittedRefresh = !!window.patchSyncEngine;
            if (!bridgeOwnsCommittedRefresh && affectedGlyphNames.length > 0) {
                await window.fontManager?.refreshGlyphsAfterModelBatch?.(
                    affectedGlyphNames,
                    drawingId || undefined
                );
            }
            await this.outlineEditor.fetchDrawingData(true);
        } catch (error) {
            console.warn(
                `Failed to refresh drawing after ${kind} property-panel update`,
                error
            );
        }
        this.refreshAfterPropertyPanelEdit();
    }
    private async finalizeGuidePropertyPanelMutation(): Promise<void> {
        // Guide edits never trigger font compilation (COMPILATION_EDIT_POLICY §15).
        try {
            const owningDrawing = this.getGuideOwningDrawingModel();
            if (owningDrawing)
                this.syncCurrentOutlineDrawingDataFromModel(owningDrawing);
            await this.outlineEditor.fetchDrawingData(true);
        } catch (error) {
            console.warn(
                'Failed to refresh drawing after guide property-panel update',
                error
            );
        }
        this.refreshAfterPropertyPanelEdit();
        notifyGuidePositionCommitted(
            this.getSelectedGuideModel(),
            this.outlineEditor.selectedGuideHandle,
            this.getCurrentEditingStationModel()?.id
        );
    }
    private async commitGuidePropertyPanelEdit(
        _edit: SelectionEdit,
        label: string,
        mutate: (found: FoundGuide) => void
    ): Promise<void> {
        const findGuide = this.holdSelectedGuide();
        await GlyphCanvas.prototype.awaitPendingKeyboardPreviewFlush.call(this);
        if (this.outlineEditor.draggingSomething) return;
        const found = findGuide();
        if (!found) {
            this.updatePropertyPanel();
            return;
        }
        const tx = this.runDrawingPropertyPanelTransaction(
            label,
            'keyboard-guide',
            'guide',
            () => mutate(found)
        );
        if (!tx) return;
        this.outlineEditor.noteSelectedGuideChanged?.();
        await this.finalizeGuidePropertyPanelMutation();
    }
    private async commitGuideNamePropertyPanelValue(
        value: string
    ): Promise<void> {
        const edit =
            GlyphCanvas.prototype.beginSelectionPropertyEdit.call(this);
        if (!edit) return;
        if (this.outlineEditor.draggingSomething) return;
        const guide = this.getSelectedGuideModel();
        const nextName = value.trim() || undefined;
        if (!guide || (guide.name || undefined) === nextName) {
            this.updatePropertyPanel();
            return;
        }
        await this.commitGuidePropertyPanelEdit(
            edit,
            'Rename guide',
            ({ guide }) => {
                guide.name = nextName;
            }
        );
    }
    private async commitGuidePositionPropertyPanelValue(
        field: GuidePositionField,
        value: string
    ): Promise<void> {
        const edit =
            GlyphCanvas.prototype.beginSelectionPropertyEdit.call(this);
        if (!edit) return;
        if (this.outlineEditor.draggingSomething) return;
        const guide = this.getSelectedGuideModel();
        const trimmedValue = value.trim();
        if (!guide || !isPlainNumericInputValue(trimmedValue)) {
            this.updatePropertyPanel();
            return;
        }
        const numericValue = Number(trimmedValue);
        const currentValue =
            field === 'angle' ? (guide.pos.angle ?? 0) : guide.pos[field];
        if (Math.abs(currentValue - numericValue) <= 0.000001) {
            this.updatePropertyPanel();
            return;
        }
        await this.commitGuidePropertyPanelEdit(
            edit,
            field === 'angle' ? 'Set guide angle' : 'Set guide position',
            ({ guide }) => {
                if (field === 'angle') guide.pos.angle = numericValue;
                else guide.pos[field] = numericValue;
            }
        );
    }
    private async commitGuideGlobalPropertyPanelValue(
        isGlobal: boolean
    ): Promise<void> {
        const edit =
            GlyphCanvas.prototype.beginSelectionPropertyEdit.call(this);
        if (!edit) return;
        if (this.outlineEditor.draggingSomething) return;
        const handle = this.outlineEditor.selectedGuideHandle;
        const guide = this.getSelectedGuideModel();
        const drawing = this.getGuideOwningDrawingModel();
        const station = this.getCurrentEditingStationModel();
        if (
            !handle ||
            !guide ||
            (handle.scope === 'station') === isGlobal ||
            !drawing ||
            !station
        ) {
            this.updatePropertyPanel();
            return;
        }
        await this.commitGuidePropertyPanelEdit(
            edit,
            isGlobal ? 'Make guide global' : 'Make guide local',
            ({ guide, index, drawing, station }) => {
                if (!station) return;
                const pos = {
                    x: guide.pos.x,
                    y: guide.pos.y,
                    ...(guide.pos.angle !== undefined
                        ? { angle: guide.pos.angle }
                        : {})
                };
                const name = guide.name;
                const color = guide.color ? { ...guide.color } : undefined;
                let newIndex: number;
                if (isGlobal) {
                    const selectedName = guide.name;
                    const linkedDrawings = drawing._getLinkedDrawings?.() || [];
                    drawing.removeGuide(index);
                    if (selectedName) {
                        for (const linkedDrawing of linkedDrawings) {
                            const linkedGuideIndex =
                                linkedDrawing.guides?.findIndex(
                                    (candidate) =>
                                        candidate.name === selectedName
                                );
                            if (
                                linkedGuideIndex !== undefined &&
                                linkedGuideIndex >= 0
                            )
                                linkedDrawing.removeGuide(linkedGuideIndex);
                        }
                    }
                    station.addGuide(pos, name, color);
                    newIndex = (station.guides?.length ?? 1) - 1;
                } else {
                    station.removeGuide(index);
                    drawing.addGuide(pos, name, color);
                    newIndex = (drawing.guides?.length ?? 1) - 1;
                }
                if (this.getGuideOwningDrawingModel()?.id !== drawing.id)
                    return;
                this.outlineEditor.selectedPoints = [];
                this.outlineEditor.selectedAnchors = [];
                this.outlineEditor.selectedComponents = [];
                this.outlineEditor.selectedSidebearingHandle = null;
                this.outlineEditor.selectedGuideHandle = {
                    scope: isGlobal ? 'station' : 'drawing',
                    index: newIndex
                };
            }
        );
    }
    private async commitAnchorNamePropertyPanelValue(
        value: string
    ): Promise<void> {
        const edit =
            GlyphCanvas.prototype.beginSelectionPropertyEdit.call(this);
        if (!edit) return;
        const drawing =
            await GlyphCanvas.prototype.awaitPreparedPropertyPanelDrawing.call(
                this,
                { skipIfDragging: true }
            );
        if (!drawing) return;
        const selectedIndices = edit.anchors();
        if (selectedIndices.length !== 1) {
            this.updatePropertyPanel();
            return;
        }
        const anchorIndex = selectedIndices[0];
        const anchor = drawing.anchors?.[anchorIndex];
        if (!anchor) {
            this.updatePropertyPanel();
            return;
        }
        const nextName = value.trim();
        if (!nextName) {
            this.updatePropertyPanel();
            return;
        }
        if ((anchor.name || '') === nextName) {
            this.updatePropertyPanel();
            return;
        }
        const linkedDrawings = drawing._getLinkedDrawings?.() || [];
        if (
            this.alertIfAnchorNameExists(drawing, nextName, {
                excludeIndices: [anchorIndex],
                linkedDrawings
            })
        ) {
            this.updatePropertyPanel();
            return;
        }
        const previousName = anchor.name || '';
        const glyphName = drawing.parent()?.name;
        if (!glyphName) {
            this.updatePropertyPanel();
            return;
        }
        await this.commitAndFinalizeDrawingMutation({
            edit,
            label: 'Rename anchor',
            compileChangeSource: 'keyboard-anchor',
            kind: 'anchor',
            drawingId: drawing.id ?? null,
            recomputeGlyphName: glyphName,
            structuralTargets: this.buildStructuralDrawingTargets(glyphName, [
                drawing,
                ...linkedDrawings
            ]),
            mutate: () => {
                anchor.name = nextName;
                for (const linkedDrawing of linkedDrawings) {
                    const linkedAnchor = linkedDrawing.anchors?.find(
                        (candidate) => (candidate.name || '') === previousName
                    );
                    if (linkedAnchor) linkedAnchor.name = nextName;
                }
            }
        });
    }
    private async commitNumericPropertyPanelEdit(
        value: string,
        label: string,
        compileChangeSource: string,
        applyToDrawing: (
            drawing: Drawing,
            numericValue: number
        ) => boolean | null,
        finalize: (
            affectedGlyphNames: string[],
            drawingId: string | null
        ) => Promise<void>,
        _edit: SelectionEdit
    ): Promise<void> {
        const drawing =
            await GlyphCanvas.prototype.awaitPreparedPropertyPanelDrawing.call(
                this,
                { skipIfDragging: true }
            );
        if (!drawing) return;
        const trimmedValue = value.trim();
        if (!isPlainNumericInputValue(trimmedValue)) {
            this.updatePropertyPanel();
            return;
        }
        const numericValue = Number(trimmedValue);
        const affectedGlyphNames = new Set<string>();
        const tx =
            GlyphCanvas.prototype.runDrawingPropertyPanelTransaction.call(
                this,
                label,
                compileChangeSource,
                null,
                () => {
                    const applied = applyToDrawing(drawing, numericValue);
                    if (applied !== null) {
                        const glyphName = drawing.parent()?.name;
                        if (glyphName) {
                            affectedGlyphNames.add(glyphName);
                            for (const name of fontManager.currentFont?.fontModel?.recomputeMetricsKeys(
                                new Set([glyphName])
                            ) || [])
                                affectedGlyphNames.add(name);
                        }
                    }
                    return applied;
                }
            );
        if (!tx || tx.result === null) return;
        const glyphName = drawing.parent()?.name;
        if (!tx.result || !glyphName) {
            this.updatePropertyPanel();
            return;
        }
        await finalize(
            Array.from(
                affectedGlyphNames.size > 0
                    ? affectedGlyphNames
                    : new Set([glyphName])
            ),
            drawing.id ?? null
        );
    }
    private async commitAnchorPositionPropertyPanelValue(
        field: AnchorPositionField,
        value: string
    ): Promise<void> {
        const edit =
            GlyphCanvas.prototype.beginSelectionPropertyEdit.call(this);
        if (!edit) return;
        await this.commitNumericPropertyPanelEdit(
            value,
            'Set anchor position',
            'keyboard-anchor',
            (drawing, numericValue) => {
                const selectedAnchors = this.getSelectedAnchorModels(
                    drawing,
                    edit.anchors()
                );
                if (selectedAnchors.length === 0) return null;
                let changed = false;
                for (const anchor of selectedAnchors) {
                    if (Math.abs(anchor[field] - numericValue) > 0.000001) {
                        anchor[field] = numericValue;
                        changed = true;
                    }
                }
                return changed;
            },
            (affectedGlyphNames, drawingId) =>
                this.finalizeDrawingPropertyPanelMutation(
                    'anchor',
                    affectedGlyphNames,
                    drawingId
                ),
            edit
        );
    }
    private async commitComponentTransformPropertyPanelValue(
        field: ComponentTransformField,
        value: string
    ): Promise<void> {
        const edit =
            GlyphCanvas.prototype.beginSelectionPropertyEdit.call(this);
        if (!edit) return;
        await this.commitNumericPropertyPanelEdit(
            value,
            'Set component transform',
            'keyboard-outline',
            (drawing, numericValue) => {
                const selectedComponents = this.getSelectedComponentModels(
                    drawing,
                    edit.components()
                );
                if (selectedComponents.length === 0) return null;
                if (
                    (field === 'translateX' || field === 'translateY') &&
                    !this.canEditSelectedComponentTranslation(
                        drawing,
                        selectedComponents
                    )
                )
                    return false;
                let changed = false;
                for (const component of selectedComponents) {
                    if (
                        this.setComponentTransformFieldValue(
                            component,
                            field,
                            numericValue
                        )
                    )
                        changed = true;
                }
                return changed;
            },
            (affectedGlyphNames, drawingId) =>
                this.finalizeDrawingPropertyPanelMutation(
                    'component',
                    affectedGlyphNames,
                    drawingId
                ),
            edit
        );
    }
    private async commitComponentAutoAlignmentPropertyPanelValue(
        checked: boolean
    ): Promise<void> {
        const edit =
            GlyphCanvas.prototype.beginSelectionPropertyEdit.call(this);
        if (!edit) return;
        const currentDrawing =
            await GlyphCanvas.prototype.awaitPreparedPropertyPanelDrawing.call(
                this
            );
        if (!currentDrawing) return;
        const glyph = currentDrawing.parent();
        if (!glyph) return;
        const componentIndices = edit.components();
        if (componentIndices.length === 0) return;
        await this.commitAndFinalizeDrawingMutation({
            edit,
            label: 'Set component automatic alignment',
            compileChangeSource: 'keyboard-outline',
            kind: 'component',
            drawingId: currentDrawing.id ?? null,
            recomputeGlyphName: glyph.name,
            mutate: () => {
                let changed = false;
                for (const drawing of glyph.drawings || []) {
                    for (const componentIndex of componentIndices) {
                        const shape = drawing.shapes?.[componentIndex];
                        if (!shape?.isComponent()) continue;
                        if (
                            this.setComponentAutoAlignmentValue(
                                shape.asComponent(),
                                checked
                            )
                        )
                            changed = true;
                    }
                }
                return changed;
            }
        });
    }
    private async commitComponentAnchorPropertyPanelValue(
        value: string
    ): Promise<void> {
        const edit =
            GlyphCanvas.prototype.beginSelectionPropertyEdit.call(this);
        if (!edit) return;
        const currentDrawing =
            await GlyphCanvas.prototype.awaitPreparedPropertyPanelDrawing.call(
                this
            );
        if (!currentDrawing) return;
        const selectedComponents = this.getSelectedComponentModels(
            currentDrawing,
            edit.components()
        );
        if (selectedComponents.length !== 1) return;
        const component = selectedComponents[0];
        const nextAnchor = value.trim() || undefined;
        const glyphName = currentDrawing.parent()?.name;
        if ((component.anchor || undefined) === nextAnchor || !glyphName) {
            this.updatePropertyPanel();
            return;
        }
        await this.commitAndFinalizeDrawingMutation({
            edit,
            label: 'Set component anchor override',
            compileChangeSource: 'keyboard-anchor',
            kind: 'component',
            drawingId: currentDrawing.id ?? null,
            recomputeGlyphName: glyphName,
            mutate: () => {
                component.anchor = nextAnchor;
            }
        });
    }
    private hasExclusiveSelection(
        kind: 'component' | 'anchor' | 'guide'
    ): boolean {
        const hasPoints = this.outlineEditor.selectedPoints.length > 0;
        const hasComponents = this.outlineEditor.selectedComponents.length > 0;
        const hasAnchors = this.outlineEditor.selectedAnchors.length > 0;
        const hasGuide = this.outlineEditor.selectedGuideHandle !== null;
        return (
            !hasPoints &&
            hasComponents === (kind === 'component') &&
            hasAnchors === (kind === 'anchor') &&
            hasGuide === (kind === 'guide')
        );
    }
    private hasInspectableSelection(): boolean {
        return (
            this.outlineEditor.selectedPoints.length > 0 ||
            this.outlineEditor.selectedPenPoint !== null ||
            this.outlineEditor.selectedPenPointIds.size > 0 ||
            this.outlineEditor.selectedAnchors.length > 0 ||
            this.outlineEditor.selectedGuideHandle !== null
        );
    }
    private setSidebearingKeyCompileContext(): void {
        fontManager.setEditingCompileContext('keyboard-sidebearing', null);
    }
    private async commitPropertyPanelValue(
        side: 'left' | 'right',
        value: string
    ): Promise<void> {
        const targetDrawing = this.getCurrentEditingDrawingModel();
        if (!targetDrawing) return;
        const resolveDrawing = GlyphCanvas.prototype.trackDrawing.call(
            this,
            targetDrawing
        );
        const flushPromise =
            GlyphCanvas.prototype.flushPendingKeyboardPreviewIfNeeded.call(
                this
            );
        if (flushPromise) await flushPromise;
        let waited = Boolean(flushPromise);
        const trimmedValue = value.trim();
        if (trimmedValue && !isPlainNumericInputValue(trimmedValue)) {
            if (
                window.fontManager?.usesLocalSparseHydration?.() ??
                window.fontManager?.isLocalSparseFont?.()
            ) {
                const missing =
                    window.patchSyncEngine?.listNonResidentMetricsKeyReferences?.(
                        trimmedValue
                    ) ?? [];
                if (missing.length > 0) {
                    waited = true;
                    await window.fontManager.ensureSparseHydration({
                        glyphNames: missing,
                        purpose: 'ui'
                    });
                }
            } else if (window.cloudPlugin?.prepareMetricsKeyInput) {
                waited = true;
                if (
                    !(await window.cloudPlugin.prepareMetricsKeyInput(
                        trimmedValue
                    ))
                ) {
                    this.updatePropertyPanel();
                    return;
                }
            }
        }
        const drawing = waited ? resolveDrawing() : targetDrawing;
        if (!drawing) {
            this.updatePropertyPanel();
            return;
        }
        // The user may be on another glyph by now. The edit still goes to its
        // own drawing, but the canvas shows another one.
        const isActive = !waited || this.isEditingDrawing(drawing);
        if (
            drawing.isAutomaticAlignedDrawing() &&
            trimmedValue &&
            !/^==?[+-]/.test(trimmedValue)
        ) {
            this.refreshAfterPropertyPanelEdit();
            return;
        }
        if (isActive && isPlainNumericInputValue(trimmedValue)) {
            let appliedNumeric = false;
            try {
                appliedNumeric = this.outlineEditor.setSidebearingValue(
                    side,
                    Number(trimmedValue)
                );
            } catch (error) {
                reportRefusedEdit(error);
                this.updatePropertyPanel();
                this.render();
                return;
            }
            if (appliedNumeric) {
                this.refreshAfterPropertyPanelEdit(!window.patchSyncEngine);
                return;
            }
        }
        const previousWidth = drawing.width;
        const previousChangeSource = fontManager.lastChangeSource;
        const previousEditType = fontManager.lastEditType;
        const previousChangeVersion =
            fontManager.currentFont?.documentState.changeVersion;
        this.setSidebearingKeyCompileContext();
        let resolution;
        try {
            resolution = drawing.applySidebearingInput(side, value);
        } catch (error) {
            fontManager.setEditingCompileContext(
                previousChangeSource,
                previousEditType
            );
            reportRefusedEdit(error);
            this.updatePropertyPanel();
            return;
        }
        if (resolution.rejected) {
            fontManager.setEditingCompileContext(
                previousChangeSource,
                previousEditType
            );
            if (resolution.error) showNotice(resolution.error);
            this.updatePropertyPanel();
            return;
        }
        const glyphName =
            (typeof drawing.parent === 'function'
                ? drawing.parent()?.name
                : null) ?? this.getCurrentGlyphName();
        const usesIncrementalDrawingRefresh =
            resolution.updateScope === 'layer';
        const advancesRefreshed =
            isActive &&
            syncModelSidebearingEditToCanvas(this, {
                layer: drawing,
                glyphName,
                side,
                previousWidth,
                render: false
            }).advancesRefreshed;
        this.updatePropertyPanel();
        if (!advancesRefreshed) this.render();
        this.outlineEditor.performHitDetection(null);
        fontManager.setEditingCompileContext('keyboard-sidebearing', null);
        const affectedGlyphNames = Array.from(
            new Set(
                resolution.affectedGlyphNames?.length
                    ? resolution.affectedGlyphNames
                    : glyphName
                      ? [glyphName]
                      : []
            )
        );
        const modelChanged =
            previousChangeVersion === undefined ||
            fontManager.currentFont?.documentState.changeVersion !==
                previousChangeVersion;
        const shouldRecompileAfterRefresh =
            !resolution.error &&
            !isPlainNumericInputValue(trimmedValue) &&
            affectedGlyphNames.length > 0;
        const shouldFetchDrawingData =
            usesIncrementalDrawingRefresh ||
            drawing.isAutomaticAlignedDrawing();
        if (!modelChanged && !shouldRecompileAfterRefresh) {
            // No actual font data change — restore previous compile context.
            fontManager.setEditingCompileContext(
                previousChangeSource,
                previousEditType
            );
        }
        try {
            const bridgeOwnsCommittedRefresh = !!window.patchSyncEngine;
            if (!bridgeOwnsCommittedRefresh && affectedGlyphNames.length > 0) {
                await window.fontManager?.refreshGlyphsAfterModelBatch?.(
                    affectedGlyphNames,
                    usesIncrementalDrawingRefresh
                        ? isActive
                            ? this.outlineEditor.selectedDrawingId
                            : drawing.id
                        : undefined
                );
            }
            if (!bridgeOwnsCommittedRefresh && shouldRecompileAfterRefresh) {
                fontManager.currentFont?.requestRecompileWithoutDataChange?.();
                window.autoCompileManager?.checkAndSchedule?.();
            }
            if (shouldFetchDrawingData)
                await this.outlineEditor.fetchDrawingData(true);
        } catch (error) {
            console.warn(
                'Failed to refresh drawing after property-panel update',
                error
            );
        }
        if (shouldFetchDrawingData) this.refreshAfterPropertyPanelEdit();
    }
    syncCurrentOutlineDrawingDataFromModel(drawing: Drawing): void {
        if (
            !this.outlineEditor.selectedDrawingId ||
            this.outlineEditor.selectedDrawingId !== drawing.id ||
            !this.outlineEditor.drawingData ||
            this.outlineEditor.drawingData.isInterpolated
        )
            return;
        this.outlineEditor.drawingData = applyDrawingOffsetToWorkingCopy(
            DrawingDataNormalizer.normalize(drawing.toJSON(), false)
        );
    }
    private getActivePropertyInputState(): ActivePropertyInputState | null {
        if (this.restoreCanvasFocusAfterPropertyCommit) return null;
        return getActivePropertyPanelInputState();
    }
    private restoreActivePropertyInput(
        activeInputState: ActivePropertyInputState | null
    ): void {
        restoreActivePropertyPanelInput(this.propertyPanel, activeInputState);
    }
    private handlePropertyInputUndoRedo(event: KeyboardEvent): boolean {
        const cmdKey = event.metaKey || event.ctrlKey;
        if (!cmdKey || event.altKey || event.key.toLowerCase() !== 'z')
            return false;
        const parsedStack = this.outlineEditor.active
            ? this.outlineEditor.parseGlyphStack()
            : [];
        const {
            rootGlyphName: contextRootGlyphName,
            undoGlyphName: contextUndoGlyphName,
            undoDrawingId: contextUndoDrawingId,
            historyTargetKey,
            surface
        } = getUndoRedoContext();
        const rootGlyphName = contextRootGlyphName ?? parsedStack[0]?.glyphName;
        const undoGlyphName =
            contextUndoGlyphName ??
            parsedStack[parsedStack.length - 1]?.glyphName ??
            undefined;
        const undoDrawingId =
            contextUndoDrawingId ??
            this.outlineEditor.selectedDrawingId ??
            null;
        if (this.outlineEditor.active && (!rootGlyphName || !undoGlyphName)) {
            if (undoGlyphName || undoDrawingId) {
                console.warn(
                    'Skipping property-input undo/redo: active outline editor has incomplete glyph stack'
                );
                return true;
            }
        }
        event.preventDefault();
        event.stopPropagation();
        void window.runBridgeUndoRedo?.(
            event.shiftKey ? 'redo' : 'undo',
            undoGlyphName,
            rootGlyphName,
            undoDrawingId,
            historyTargetKey,
            surface
        );
        return true;
    }
    getSelectedTextModeKerningStation(): Station | null {
        const fontModel = fontManager.currentFont?.fontModel;
        if (!fontModel?.stations?.length) return null;
        if (this.textRunEditor?.selectedStationId) {
            const explicit =
                fontModel.stations.find(
                    (candidate: Station) =>
                        candidate.id === this.textRunEditor?.selectedStationId
                ) ?? null;
            if (explicit) return explicit;
        }
        // If startup/open hasn't finished autoSelectMatchingStation() yet,
        // resolve an exact station match at the current variation location so
        // kerning reads and nudges never fail with a transient null station.
        const currentLocation =
            this.axesManager?.variationSettings ??
            window.stateManager?.editor_variation_location;
        const axes = fontModel.axes;
        if (currentLocation && axes && axes.length > 0) {
            const tolerance = 0.01;
            for (const station of fontModel.stations) {
                if (!station?.id || !station.location) continue;
                const stationUserspace = designspaceToUserspace(
                    station.location,
                    axes as any
                );
                let allMatch = true;
                for (const axis of axes) {
                    const tag = axis.tag;
                    const stationVal = Number(stationUserspace[tag]);
                    const currentVal = Number(
                        currentLocation[tag] ?? axis.default ?? 0
                    );
                    if (
                        !Number.isFinite(stationVal) ||
                        !Number.isFinite(currentVal) ||
                        Math.abs(stationVal - currentVal) > tolerance
                    ) {
                        allMatch = false;
                        break;
                    }
                }
                if (allMatch) {
                    if (this.textRunEditor)
                        this.textRunEditor.selectedStationId = station.id;
                    return station;
                }
            }
        }
        return null;
    }
    private getKerningGlyphNameForCluster(
        cluster: TextRunClusterInfo | null
    ): string | null {
        if (!cluster || !this.textRunEditor) return null;
        const glyphIndex = cluster.isRTL
            ? this.textRunEditor.findLastGlyphAtClusterPosition(cluster.start)
            : this.textRunEditor.findFirstGlyphAtClusterPosition(cluster.start);
        if (glyphIndex < 0) return null;
        return this.textRunEditor.glyphNameBuffer[glyphIndex] || null;
    }
    private clearTextModeKerningDraft(): void {
        this.textModeKerningDraftPairKey = null;
        this.textModeKerningDraftScopeKey = null;
        this.textModeKerningDraftValue = null;
    }
    private getTextModeKerningDraftScopeKey(
        stationId: string | null,
        isRTL: boolean
    ): string | null {
        if (!stationId) return null;
        return `${stationId}\u0000${isRTL ? 'rtl' : 'ltr'}`;
    }
    private applyTextModeKerningStationChange(
        nextStationId: string | null
    ): void {
        if (!this.textRunEditor) return;
        if (this.textRunEditor.selectedStationId === nextStationId) return;
        this.textRunEditor.selectedStationId = nextStationId;
        this.textRunEditor.relayoutLines();
        this.invalidateTextModeKerningOverlayCache();
        this.textModeKerningSelectionPinned = false;
        this.clearTextModeKerningDraft();
    }
    private syncTextModeKerningSelection(
        firstKeys: string[],
        secondKeys: string[]
    ): TextModeKerningSelection {
        const previousFirstKey = this.textModeKerningSelection.firstKey;
        const previousSecondKey = this.textModeKerningSelection.secondKey;
        const nextFirstKey = firstKeys.includes(
            this.textModeKerningSelection.firstKey || ''
        )
            ? this.textModeKerningSelection.firstKey
            : null;
        const nextSecondKey = secondKeys.includes(
            this.textModeKerningSelection.secondKey || ''
        )
            ? this.textModeKerningSelection.secondKey
            : null;
        this.textModeKerningSelection = {
            firstKey: nextFirstKey,
            secondKey: nextSecondKey
        };
        if (
            nextFirstKey !== previousFirstKey ||
            nextSecondKey !== previousSecondKey
        )
            this.textModeKerningSelectionPinned = false;
        const pairKey =
            nextFirstKey && nextSecondKey
                ? getTextModeKerningPairKey(nextFirstKey, nextSecondKey)
                : null;
        if (pairKey !== this.textModeKerningDraftPairKey)
            this.clearTextModeKerningDraft();
        return this.textModeKerningSelection;
    }
    private syncTextModeKerningSelectionScope(scopeKey: string | null): void {
        if (this.textModeKerningSelectionScopeKey === scopeKey) return;
        this.textModeKerningSelectionScopeKey = scopeKey;
        this.textModeKerningSelectionPinned = false;
    }
    private getPreferredTextModeKerningSelection(
        station: Station | null,
        firstKeys: string[],
        secondKeys: string[],
        isRTL: boolean = false,
        kerningOverride?: KerningContainer
    ): TextModeKerningSelection {
        const pickFallbackKey = (keys: string[]): string | null => {
            const groupKey = keys.find((key) => key.startsWith('@'));
            return groupKey ?? keys[0] ?? null;
        };
        const fallbackSelection = {
            firstKey: pickFallbackKey(firstKeys),
            secondKey: pickFallbackKey(secondKeys)
        };
        if (!station && !kerningOverride) return fallbackSelection;
        const kerning =
            kerningOverride ??
            ((isRTL ? station?.kerning_rtl : station?.kerning) as
                KerningContainer | undefined);
        if (!kerning) return fallbackSelection;
        // The pair the compiled font uses: the first defined one, so an
        // explicit 0 is an exception that cancels group kerning.
        const preferredPairs = buildOrderedTextModeKerningPairs(
            firstKeys,
            secondKeys
        );
        for (const { firstKey, secondKey } of preferredPairs) {
            const value = getKerningPairValue(kerning, firstKey, secondKey);
            if (value !== null) return { firstKey, secondKey };
        }
        return fallbackSelection;
    }
    private resolveTextModeKerningSelection(
        station: Station | null,
        firstKeys: string[],
        secondKeys: string[],
        currentSelection: TextModeKerningSelection | null,
        isRTL: boolean = false
    ): TextModeKerningSelection {
        const preferredSelection = this.getPreferredTextModeKerningSelection(
            station,
            firstKeys,
            secondKeys,
            isRTL
        );
        if (
            !currentSelection ||
            !firstKeys.includes(currentSelection.firstKey ?? '') ||
            !secondKeys.includes(currentSelection.secondKey ?? '')
        )
            return preferredSelection;
        if (!station) return currentSelection;
        const kerning = (isRTL ? station.kerning_rtl : station.kerning) as
            KerningContainer | undefined;
        const currentValue =
            kerning &&
            currentSelection.firstKey != null &&
            currentSelection.secondKey != null
                ? getKerningPairValue(
                      kerning,
                      currentSelection.firstKey,
                      currentSelection.secondKey
                  )
                : null;
        const preferredValue =
            preferredSelection.firstKey &&
            preferredSelection.secondKey &&
            kerning
                ? getKerningPairValue(
                      kerning,
                      preferredSelection.firstKey,
                      preferredSelection.secondKey
                  )
                : null;
        if (
            (currentValue === null || currentValue === 0) &&
            !this.textModeKerningSelectionPinned &&
            preferredValue !== null
        )
            return preferredSelection;
        return currentSelection;
    }
    private buildTextModeKerningOperands(
        side: KerningSide,
        glyphName: string,
        groupNames: string[],
        station: Station | null,
        oppositeKeys: string[],
        selectedOppositeKey: string | null,
        activeKey: string | null,
        isRTL: boolean = false
    ): TextModeKerningOperand[] {
        const kerning = (
            station
                ? isRTL
                    ? station.kerning_rtl
                    : station.kerning
                : undefined
        ) as KerningContainer | undefined;
        const options = [
            {
                side,
                kind: 'glyph' as const,
                name: glyphName,
                key: glyphName,
                label: formatKerningOperandLabel('glyph', glyphName),
                removable: false
            },
            ...groupNames.map((groupName) => ({
                side,
                kind: 'group' as const,
                name: groupName,
                key: `@${groupName}`,
                label: formatKerningOperandLabel('group', groupName),
                removable: true
            }))
        ];
        const readSideKerningValue = (
            optionKey: string,
            otherKey: string
        ): number | null =>
            side === 'first'
                ? getKerningPairValue(kerning!, optionKey, otherKey)
                : getKerningPairValue(kerning!, otherKey, optionKey);
        return options.map((option) => {
            let participates = false;
            let compatible = false;
            if (kerning) {
                for (const oppositeKey of oppositeKeys) {
                    const value = readSideKerningValue(option.key, oppositeKey);
                    if (value !== null && value !== 0) {
                        participates = true;
                        break;
                    }
                }
                if (selectedOppositeKey) {
                    const selectedValue = readSideKerningValue(
                        option.key,
                        selectedOppositeKey
                    );
                    compatible = selectedValue !== null && selectedValue !== 0;
                }
            }
            return {
                ...option,
                participates,
                compatible,
                active: option.key === activeKey
            };
        });
    }
    private getCurrentTextModeKerningContext(): TextModeKerningContext {
        const defaultContext: TextModeKerningContext = {
            status: 'no-pair',
            message: 'Place the cursor between two glyphs',
            isRTL: false,
            station: null,
            metrics: null,
            firstGlyphName: null,
            secondGlyphName: null,
            firstCluster: null,
            secondCluster: null,
            firstOptions: [],
            secondOptions: [],
            selectedFirstKey: null,
            selectedSecondKey: null,
            selectedFirstLabel: null,
            selectedSecondLabel: null,
            selectedValue: null,
            hasSelectedValue: false
        };
        if (!this.textRunEditor || !fontManager.currentFont?.fontModel) {
            this.syncTextModeKerningSelectionScope(null);
            return defaultContext;
        }
        const clusterMap = this.textRunEditor.clusterMap as
            TextRunClusterInfo[] | undefined;
        const cursorPosition = this.textRunEditor.cursorPosition;
        let firstCluster: TextRunClusterInfo | null = null;
        let secondCluster: TextRunClusterInfo | null = null;
        if (clusterMap) {
            for (const cluster of clusterMap) {
                if (cluster.end === cursorPosition) firstCluster = cluster;
                if (secondCluster === null && cluster.start === cursorPosition)
                    secondCluster = cluster;
            }
        }
        if (!firstCluster || !secondCluster) {
            this.syncTextModeKerningSelectionScope(null);
            return defaultContext;
        }
        if (
            firstCluster.isNewline ||
            secondCluster.isNewline ||
            (firstCluster.lineIndex ?? 0) !== (secondCluster.lineIndex ?? 0)
        ) {
            this.syncTextModeKerningSelectionScope(null);
            return defaultContext;
        }
        if (firstCluster.isRTL !== secondCluster.isRTL) {
            return {
                ...defaultContext,
                status: 'bidi-boundary',
                message: 'Kerning is disabled at direction boundaries',
                isRTL: firstCluster.isRTL,
                firstCluster,
                secondCluster
            };
        }
        const firstGlyphName = this.getKerningGlyphNameForCluster(firstCluster);
        const secondGlyphName =
            this.getKerningGlyphNameForCluster(secondCluster);
        if (!firstGlyphName || !secondGlyphName) {
            this.syncTextModeKerningSelectionScope(null);
            return defaultContext;
        }
        this.syncTextModeKerningSelectionScope(
            [
                this.textRunEditor.selectedStationId || '',
                firstGlyphName,
                secondGlyphName,
                String(firstCluster.start),
                String(secondCluster.start),
                firstCluster.isRTL ? 'rtl' : 'ltr'
            ].join('\u0000')
        );
        const fontModel = fontManager.currentFont.fontModel;
        // In a right-to-left pair the first glyph kerns with its left group
        // and the second with its right group, as the LKG / RKG labels say.
        const { firstGroupNames, secondGroupNames, firstKeys, secondKeys } =
            buildTextModeKerningOperandKeys(
                fontModel,
                firstGlyphName,
                secondGlyphName,
                firstCluster.isRTL
            );
        const selection = this.syncTextModeKerningSelection(
            firstKeys,
            secondKeys
        );
        const station = this.getSelectedTextModeKerningStation();
        const resolvedSelection = this.resolveTextModeKerningSelection(
            station,
            firstKeys,
            secondKeys,
            selection,
            firstCluster.isRTL
        );
        this.textModeKerningSelection = resolvedSelection;
        const firstOptions = this.buildTextModeKerningOperands(
            'first',
            firstGlyphName,
            firstGroupNames,
            station,
            secondKeys,
            resolvedSelection.secondKey,
            resolvedSelection.firstKey,
            firstCluster.isRTL
        );
        const secondOptions = this.buildTextModeKerningOperands(
            'second',
            secondGlyphName,
            secondGroupNames,
            station,
            firstKeys,
            resolvedSelection.firstKey,
            resolvedSelection.secondKey,
            firstCluster.isRTL
        );
        const selectedValue =
            station && resolvedSelection.firstKey && resolvedSelection.secondKey
                ? getKerningPairValue(
                      (firstCluster.isRTL
                          ? station.kerning_rtl
                          : station.kerning) as KerningContainer | undefined,
                      resolvedSelection.firstKey,
                      resolvedSelection.secondKey
                  )
                : null;
        const selectedFirstLabel =
            firstOptions.find(
                (option) => option.key === resolvedSelection.firstKey
            )?.label ?? null;
        const selectedSecondLabel =
            secondOptions.find(
                (option) => option.key === resolvedSelection.secondKey
            )?.label ?? null;
        return {
            status: station ? 'ready' : 'off-station',
            message: station ? '' : 'Select an exact station to edit kerning',
            isRTL: firstCluster.isRTL,
            station: station,
            metrics:
                (station?.metrics as Record<string, number> | null) || null,
            firstGlyphName,
            secondGlyphName,
            firstCluster,
            secondCluster,
            firstOptions,
            secondOptions,
            selectedFirstKey: resolvedSelection.firstKey,
            selectedSecondKey: resolvedSelection.secondKey,
            selectedFirstLabel,
            selectedSecondLabel,
            selectedValue,
            hasSelectedValue: selectedValue !== null
        };
    }
    private buildTextModeKerningOverlay(
        secondCluster: TextRunClusterInfo,
        isRTL: boolean,
        metrics: Record<string, number> | null,
        value: number,
        anchorX: number | null = null
    ): TextModeKerningOverlay | null {
        if (!metrics || value === 0) return null;
        // Junction edge on the second glyph: left edge in LTR, right edge in
        // RTL. Negative spans sit to the right (LTR) / left (RTL) of that edge;
        // positive spans sit on the opposite side. Pin that edge to cursorX so
        // live overlays grow away from the caret.
        const glyphEdge = isRTL
            ? secondCluster.x + secondCluster.width
            : secondCluster.x;
        const adjustmentEdge = glyphEdge - (isRTL ? -1 : 1) * value;
        const useCursorAnchor = anchorX !== null && Number.isFinite(anchorX);
        let minX = Math.min(glyphEdge, adjustmentEdge);
        let maxX = Math.max(glyphEdge, adjustmentEdge);
        if (useCursorAnchor) {
            const shift = (anchorX as number) - glyphEdge;
            minX += shift;
            maxX += shift;
        }
        const metricValues = Object.values(metrics).filter((metricValue) =>
            Number.isFinite(metricValue)
        );
        const fontUpm = Number(fontManager.currentFont?.fontModel?.upm) || 1000;
        const topY =
            (metricValues.length > 0
                ? Math.max(...metricValues, 0)
                : fontUpm * 0.8) + (secondCluster.y ?? 0);
        const bottomY =
            (metricValues.length > 0
                ? Math.min(...metricValues, 0)
                : -fontUpm * 0.2) + (secondCluster.y ?? 0);
        return {
            minX,
            maxX,
            topY,
            bottomY,
            value
        };
    }
    private computeKerningMetricYRange(
        metrics: Record<string, number> | null
    ): { baseTopY: number; baseBottomY: number } {
        const fontUpm = Number(fontManager.currentFont?.fontModel?.upm) || 1000;
        if (!metrics) {
            return { baseTopY: fontUpm * 0.8, baseBottomY: -fontUpm * 0.2 };
        }
        let maxVal = 0;
        let minVal = 0;
        let hasFinite = false;
        for (const value of Object.values(metrics)) {
            if (Number.isFinite(value)) {
                hasFinite = true;
                if (value > maxVal) maxVal = value;
                if (value < minVal) minVal = value;
            }
        }
        return {
            baseTopY: hasFinite ? maxVal : fontUpm * 0.8,
            baseBottomY: hasFinite ? minVal : -fontUpm * 0.2
        };
    }
    private invalidateTextModeKerningOverlayCache(): void {
        this.textModeKerningOverlayCache = null;
    }
    private rebuildTextModeKerningOverlayCacheOverlays(
        cache: TextModeKerningOverlayCache
    ): void {
        cache.overlays = cache.entries
            .map((entry) => entry.overlay)
            .filter((overlay): overlay is TextModeKerningOverlay => !!overlay);
    }
    private recomputeTextModeKerningOverlayCacheEntry(
        entry: TextModeKerningOverlayCacheEntry,
        station: Station,
        snapshot?: {
            ltrKerning?: KerningContainer;
            rtlKerning?: KerningContainer;
            metrics: Record<string, number> | null;
            metricRange: { baseTopY: number; baseBottomY: number };
            pairValueMemo: Map<string, number | null>;
        }
    ): void {
        const kerning = snapshot
            ? entry.isRTL
                ? snapshot.rtlKerning
                : snapshot.ltrKerning
            : ((entry.isRTL ? station.kerning_rtl : station.kerning) as
                  KerningContainer | undefined);
        const metrics = snapshot
            ? snapshot.metrics
            : (station.metrics as Record<string, number> | null) || null;
        if (snapshot && kerning) {
            const preferredPairs = buildOrderedTextModeKerningPairs(
                entry.firstKeys,
                entry.secondKeys
            );
            let resolvedFirstKey: string | null = null;
            let resolvedSecondKey: string | null = null;
            let resolvedValue: number | null = null;
            const rtlPrefix = entry.isRTL ? '1:' : '0:';
            for (let i = 0; i < preferredPairs.length; i++) {
                const { firstKey, secondKey, pairKey } = preferredPairs[i];
                const memoKey = rtlPrefix + pairKey;
                let value = snapshot.pairValueMemo.get(memoKey);
                if (value === undefined) {
                    value = getKerningPairValue(kerning, firstKey, secondKey);
                    snapshot.pairValueMemo.set(memoKey, value);
                }
                if (value !== null) {
                    resolvedFirstKey = firstKey;
                    resolvedSecondKey = secondKey;
                    resolvedValue = value;
                    break;
                }
            }
            if (resolvedValue === null) {
                resolvedFirstKey =
                    entry.firstKeys.find((k) => k.startsWith('@')) ??
                    entry.firstKeys[0] ??
                    null;
                resolvedSecondKey =
                    entry.secondKeys.find((k) => k.startsWith('@')) ??
                    entry.secondKeys[0] ??
                    null;
            }
            entry.resolvedFirstKey = resolvedFirstKey;
            entry.resolvedSecondKey = resolvedSecondKey;
            entry.value = resolvedValue;
            if (resolvedValue === null || resolvedValue === 0 || !metrics) {
                entry.overlay = null;
            } else {
                const secondCluster = entry.secondCluster;
                const isRTL = entry.isRTL;
                const glyphEdge = isRTL
                    ? secondCluster.x + secondCluster.width
                    : secondCluster.x;
                const adjustmentEdge =
                    glyphEdge - (isRTL ? -1 : 1) * resolvedValue;
                let minX = Math.min(glyphEdge, adjustmentEdge);
                let maxX = Math.max(glyphEdge, adjustmentEdge);
                if (
                    this.textRunEditor &&
                    this.textRunEditor.cursorPosition === secondCluster.start &&
                    Number.isFinite(this.textRunEditor.cursorX)
                ) {
                    const shift = this.textRunEditor.cursorX - glyphEdge;
                    minX += shift;
                    maxX += shift;
                }
                const clusterY = secondCluster.y ?? 0;
                entry.overlay = {
                    minX,
                    maxX,
                    topY: snapshot.metricRange.baseTopY + clusterY,
                    bottomY: snapshot.metricRange.baseBottomY + clusterY,
                    value: resolvedValue
                };
            }
            return;
        }
        const preferredSelection = this.getPreferredTextModeKerningSelection(
            station,
            entry.firstKeys,
            entry.secondKeys,
            entry.isRTL,
            kerning
        );
        entry.resolvedFirstKey = preferredSelection.firstKey;
        entry.resolvedSecondKey = preferredSelection.secondKey;
        entry.value =
            kerning &&
            preferredSelection.firstKey &&
            preferredSelection.secondKey
                ? getKerningPairValue(
                      kerning,
                      preferredSelection.firstKey,
                      preferredSelection.secondKey
                  )
                : null;
        entry.overlay =
            entry.value === null || entry.value === 0
                ? null
                : this.buildTextModeKerningOverlay(
                      entry.secondCluster,
                      entry.isRTL,
                      metrics,
                      entry.value,
                      this.textRunEditor &&
                          this.textRunEditor.cursorPosition ===
                              entry.secondCluster.start
                          ? this.textRunEditor.cursorX
                          : null
                  );
    }
    private buildTextModeKerningOverlayCache(): TextModeKerningOverlayCache | null {
        if (!this.textRunEditor || !fontManager.currentFont?.fontModel)
            return null;
        const station = this.getSelectedTextModeKerningStation();
        if (!station?.id) return null;
        // Read kerning maps, metrics, and kern groups ONCE from the Rust-backed
        // font model instead of deserializing them per glyph pair.
        const ltrKerning = station.kerning as KerningContainer | undefined;
        const metrics =
            (station.metrics as Record<string, number> | null) || null;
        if (!ltrKerning || !metrics) return null;
        const rtlKerning = station.kerning_rtl as KerningContainer | undefined;
        // Materialize plain JS maps once so lookups inside the cluster loop
        // never cross the Rust-doc Proxy boundary per pair.
        const toPlainKerning = (
            source: KerningContainer | undefined
        ): KerningContainer | undefined => {
            if (!source) return undefined;
            if (source instanceof Map) return source;
            const plain: Record<string, number | Record<string, number>> =
                Object.create(null);
            for (const [key, val] of Object.entries(source)) {
                if (typeof val === 'number') {
                    plain[key] = val;
                } else if (val && typeof val === 'object') {
                    plain[key] = Object.assign(Object.create(null), val);
                }
            }
            return plain;
        };
        const stationSnapshot = {
            ltrKerning: toPlainKerning(ltrKerning),
            rtlKerning: toPlainKerning(rtlKerning),
            metrics,
            metricRange: this.computeKerningMetricYRange(metrics),
            pairValueMemo: new Map<string, number | null>()
        };
        const fontModel = fontManager.currentFont.fontModel;
        // Invert first/second kern groups once into O(1) glyph -> groups maps.
        const buildReverseGroupMap = (
            groups: Record<string, string[]> | undefined
        ): Map<string, string[]> => {
            const map = new Map<string, string[]>();
            if (!groups) return map;
            for (const [groupName, members] of Object.entries(groups)) {
                if (!Array.isArray(members)) continue;
                for (let i = 0; i < members.length; i++) {
                    const glyph = members[i];
                    let list = map.get(glyph);
                    if (!list) {
                        list = [];
                        map.set(glyph, list);
                    }
                    list.push(groupName);
                }
            }
            for (const list of map.values()) {
                if (list.length > 1) {
                    list.sort((a, b) => a.localeCompare(b));
                }
            }
            return map;
        };
        const firstGroupByGlyph = buildReverseGroupMap(
            fontModel.first_kern_groups
        );
        const secondGroupByGlyph = buildReverseGroupMap(
            fontModel.second_kern_groups
        );
        const firstKeysCache = new Map<string, string[]>();
        const secondKeysCache = new Map<string, string[]>();
        const sortedClusters = [
            ...((this.textRunEditor.clusterMap as TextRunClusterInfo[]) || [])
        ].sort((left, right) => left.start - right.start);
        const entries: TextModeKerningOverlayCacheEntry[] = [];
        const entriesByAdjacencyKey = new Map<
            string,
            TextModeKerningOverlayCacheEntry
        >();
        const candidatePairToAdjacencyKeys = new Map<string, Set<string>>();
        for (let index = 0; index < sortedClusters.length - 1; index++) {
            const firstCluster = sortedClusters[index];
            const secondCluster = sortedClusters[index + 1];
            if (
                firstCluster.end !== secondCluster.start ||
                firstCluster.isRTL !== secondCluster.isRTL
            )
                continue;
            const firstGlyphName =
                this.getKerningGlyphNameForCluster(firstCluster);
            const secondGlyphName =
                this.getKerningGlyphNameForCluster(secondCluster);
            if (!firstGlyphName || !secondGlyphName) continue;
            const rtlTag = firstCluster.isRTL ? '1:' : '0:';
            const firstCacheKey = `${rtlTag}${firstGlyphName}`;
            let firstKeys = firstKeysCache.get(firstCacheKey);
            if (!firstKeys) {
                const groups =
                    (firstCluster.isRTL
                        ? secondGroupByGlyph.get(firstGlyphName)
                        : firstGroupByGlyph.get(firstGlyphName)) || [];
                firstKeys = [
                    firstGlyphName,
                    ...groups.map((name) => `@${name}`)
                ];
                firstKeysCache.set(firstCacheKey, firstKeys);
            }
            const secondCacheKey = `${rtlTag}${secondGlyphName}`;
            let secondKeys = secondKeysCache.get(secondCacheKey);
            if (!secondKeys) {
                const groups =
                    (firstCluster.isRTL
                        ? firstGroupByGlyph.get(secondGlyphName)
                        : secondGroupByGlyph.get(secondGlyphName)) || [];
                secondKeys = [
                    secondGlyphName,
                    ...groups.map((name) => `@${name}`)
                ];
                secondKeysCache.set(secondCacheKey, secondKeys);
            }
            const adjacencyKey = getTextModeKerningAdjacencyKey(
                firstCluster,
                secondCluster
            );
            const entry: TextModeKerningOverlayCacheEntry = {
                adjacencyKey,
                firstKeys,
                secondKeys,
                secondCluster,
                isRTL: firstCluster.isRTL,
                resolvedFirstKey: null,
                resolvedSecondKey: null,
                value: null,
                overlay: null
            };
            this.recomputeTextModeKerningOverlayCacheEntry(
                entry,
                station,
                stationSnapshot
            );
            entries.push(entry);
            entriesByAdjacencyKey.set(adjacencyKey, entry);
            for (const pair of buildOrderedTextModeKerningPairs(
                firstKeys,
                secondKeys
            )) {
                let adjacencyKeys = candidatePairToAdjacencyKeys.get(
                    pair.pairKey
                );
                if (!adjacencyKeys) {
                    adjacencyKeys = new Set<string>();
                    candidatePairToAdjacencyKeys.set(
                        pair.pairKey,
                        adjacencyKeys
                    );
                }
                adjacencyKeys.add(adjacencyKey);
            }
        }
        const cache: TextModeKerningOverlayCache = {
            layoutVersion: this.textRunEditor.layoutVersion,
            stationId: station.id,
            overlays: [],
            entries,
            entriesByAdjacencyKey,
            candidatePairToAdjacencyKeys
        };
        this.rebuildTextModeKerningOverlayCacheOverlays(cache);
        return cache;
    }
    private getTextModeKerningOverlayCache(): TextModeKerningOverlayCache | null {
        if (!this.textRunEditor) return null;
        const station = this.getSelectedTextModeKerningStation();
        if (!station?.id) {
            this.textModeKerningOverlayCache = null;
            return null;
        }
        const cache = this.textModeKerningOverlayCache;
        if (
            cache &&
            cache.layoutVersion === this.textRunEditor.layoutVersion &&
            cache.stationId === station.id
        )
            return cache;
        this.textModeKerningOverlayCache =
            this.buildTextModeKerningOverlayCache();
        return this.textModeKerningOverlayCache;
    }
    private patchTextModeKerningOverlayCachePair(
        station: Station,
        firstKey: string,
        secondKey: string
    ): void {
        const cache = this.getTextModeKerningOverlayCache();
        if (!cache || cache.stationId !== station.id) return;
        const pairKey = getTextModeKerningPairKey(firstKey, secondKey);
        const adjacencyKeys = cache.candidatePairToAdjacencyKeys.get(pairKey);
        if (!adjacencyKeys || adjacencyKeys.size === 0) return;
        for (const adjacencyKey of adjacencyKeys) {
            const entry = cache.entriesByAdjacencyKey.get(adjacencyKey);
            if (!entry) continue;
            this.recomputeTextModeKerningOverlayCacheEntry(entry, station);
        }
        this.rebuildTextModeKerningOverlayCacheOverlays(cache);
    }
    getTextModeKerningOverlayStates(): TextModeKerningOverlay[] {
        return this.getTextModeKerningOverlayCache()?.overlays || [];
    }
    private setTextModeKerningSelection(side: KerningSide, key: string): void {
        this.textModeKerningSelection = {
            ...this.textModeKerningSelection,
            [side === 'first' ? 'firstKey' : 'secondKey']: key
        };
        this.textModeKerningSelectionPinned = true;
        this.clearTextModeKerningDraft();
        this.updatePropertyPanel();
        this.render();
        this.focusCanvasForTextModeKerning();
    }
    private scheduleTextModeKerningCompile(reason: string): void {
        // Kerning edits already flow through PatchSyncEngine and the shared
        // committed-change funnel, which requests the authoritative immediate
        // editing compile after the worker Yjs update settles. Waking the
        // auto-compile loop or marking dirty here creates a second local
        // compile race that can briefly apply an intermediate kerning result
        // before the committed compile lands.
        if (!window.patchSyncEngine) {
            const isGroupEdit = reason === 'kerning-group-membership';
            fontManager.setEditingCompileContext(
                isGroupEdit
                    ? 'keyboard-kerning-groups'
                    : 'keyboard-kerning-value',
                isGroupEdit ? 'kerning-groups' : 'kerning-value'
            );
            fontManager.currentFont?.markDirty(reason);
            fontManager.currentFont?.requestRecompileWithoutDataChange?.();
            window.autoCompileManager?.checkAndSchedule?.();
        }
    }
    private updateTextModeKerningGroupMembership(
        side: KerningSide,
        glyphName: string,
        groupName: string,
        include: boolean
    ): void {
        const changed = commitKerningGroupMembershipEdit(
            fontManager.currentFont?.fontModel,
            side,
            [glyphName],
            groupName,
            include,
            () => this.updatePropertyPanel()
        );
        if (!changed) return;
        this.scheduleTextModeKerningCompile('kerning-group-membership');
        this.invalidateTextModeKerningOverlayCache();
        this.updatePropertyPanel();
        this.render();
    }
    private promptAndAddTextModeKerningGroup(
        side: KerningSide,
        glyphName: string | null,
        sideTitle: string = side,
        anchorEl?: HTMLElement,
        currentGroupName?: string | null
    ): void {
        if (!glyphName) return;
        const fontModel = fontManager.currentFont?.fontModel;
        if (!fontModel) return;
        if (anchorEl) {
            openKerningGroupPopover({
                anchor: anchorEl,
                fontModel,
                pairSide: side,
                sideLabel: sideTitle,
                glyphNames: [glyphName],
                currentGroupName: currentGroupName ?? null,
                replaceExisting: Boolean(currentGroupName),
                onChanged: () => {
                    this.scheduleTextModeKerningCompile(
                        'kerning-group-membership'
                    );
                    this.invalidateTextModeKerningOverlayCache();
                    this.updatePropertyPanel();
                    this.render();
                }
            });
            return;
        }
        const existingGroupNames = collectKerningGroupMemberships(
            side === 'first'
                ? fontModel.first_kern_groups
                : fontModel.second_kern_groups,
            glyphName
        );
        if (existingGroupNames.length > 0) return;
        const groupName = window.prompt(`Add ${glyphName} to ${sideTitle}`);
        if (groupName === null) return;
        this.updateTextModeKerningGroupMembership(
            side,
            glyphName,
            groupName,
            true
        );
    }
    private async commitTextModeKerningValue(
        value: string,
        context: TextModeKerningContext,
        focusCanvas: boolean = false,
        options: { flushImmediately?: boolean } = {}
    ): Promise<void> {
        if (
            !context.station ||
            !context.selectedFirstKey ||
            !context.selectedSecondKey
        )
            return;
        const trimmedValue = value.trim();
        const typedValue = trimmedValue === '' ? null : Number(trimmedValue);
        const nextValue = Number.isFinite(typedValue)
            ? toStoredKerningValue(typedValue as number)
            : null;
        if (trimmedValue !== '' && nextValue === null) {
            this.updatePropertyPanel();
            if (focusCanvas) this.focusCanvasForTextModeKerning();
            return;
        }
        const pendingValue = this.textModeKerningWrites.pendingValue(
            this.getTextModeKerningWriteKey(context)
        )?.value;
        const currentValue =
            pendingValue ??
            (context.hasSelectedValue ? context.selectedValue : null);
        const nextPairKey = getTextModeKerningPairKey(
            context.selectedFirstKey,
            context.selectedSecondKey
        );
        if (currentValue === nextValue) {
            this.textModeKerningDraftPairKey = nextPairKey;
            this.textModeKerningDraftScopeKey =
                this.getTextModeKerningDraftScopeKey(
                    context.station.id || null,
                    context.isRTL
                );
            this.textModeKerningDraftValue =
                nextValue === null ? '' : String(nextValue);
            this.refreshPropertyPanelForTextModeKerning(focusCanvas);
            return;
        }
        const isFontOpen = trackOpenFont();
        const hydrated = await this.ensureSparseKerningBlockersHydrated(
            context.station.id || '',
            context.selectedFirstKey,
            context.selectedSecondKey,
            context.isRTL
        );
        if (hydrated) {
            // The font may have closed, or lost the station, meanwhile.
            const station =
                isFontOpen() && context.station.id
                    ? fontManager.currentFont?.fontModel?.findStation(
                          context.station.id
                      )
                    : null;
            if (!station) {
                this.clearTextModeKerningDraft();
                this.updatePropertyPanel();
                return;
            }
            context = { ...context, station };
        }
        // Write now when no kerning compile is pending; otherwise the pacer
        // writes the latest value once it lands. The compile that follows
        // shows the value at every instance of the pair in the text.
        if (nextValue === null) {
            this.textModeKerningWrites.flush();
            try {
                await this.commitTextModeKerningValueDirectly(
                    nextValue,
                    context
                );
            } catch (error) {
                this.clearTextModeKerningDraft();
                reportRefusedEdit(error);
                this.updatePropertyPanel();
                this.render();
                return;
            }
        } else {
            this.textModeKerningWrites.push(
                this.getTextModeKerningWriteKey(context),
                { value: nextValue, context, focusCanvas: false }
            );
        }
        this.refreshPropertyPanelForTextModeKerning(focusCanvas);
    }
    private refreshPropertyPanelForTextModeKerning(focusCanvas: boolean): void {
        if (focusCanvas) {
            // Blur before rebuilding the panel so restoreActivePropertyInput
            // does not steal focus back from the canvas.
            const active = document.activeElement as HTMLElement | null;
            if (active && this.propertyPanel?.contains(active)) active.blur();
        }
        this.updatePropertyPanel();
        if (focusCanvas) this.focusCanvasForTextModeKerning();
    }
    private isReadyTextModeKerningContext(
        context: TextModeKerningContext
    ): context is TextModeKerningContext & {
        status: 'ready';
        station: NonNullable<TextModeKerningContext['station']>;
        selectedFirstKey: string;
        selectedSecondKey: string;
    } {
        return (
            context.status === 'ready' &&
            Boolean(
                context.station &&
                context.selectedFirstKey &&
                context.selectedSecondKey
            )
        );
    }
    private async ensureSparseKerningBlockersHydrated(
        stationId: string,
        firstKey: string,
        secondKey: string,
        isRTL: boolean
    ): Promise<boolean> {
        const blockers =
            window.patchSyncEngine?.listSparseKerningWriteBlockers?.(
                stationId,
                firstKey,
                secondKey,
                isRTL
            ) ?? [];
        if (blockers.length === 0) return false;
        const usesLocalSparse =
            window.fontManager?.usesLocalSparseHydration?.() ??
            window.fontManager?.isLocalSparseFont?.() ??
            false;
        if (
            typeof window.fontManager?.ensureSparseHydration === 'function' &&
            !usesLocalSparse
        ) {
            await window.fontManager.ensureSparseHydration({
                glyphNames: blockers,
                purpose: 'ui'
            });
        } else if (
            usesLocalSparse &&
            typeof window.fontManager?.ensureLocalGlyphsHydrated === 'function'
        ) {
            await window.fontManager.ensureLocalGlyphsHydrated(blockers);
        }
        return true;
    }
    private async nudgeTextModeKerningValue(delta: number): Promise<void> {
        let context = this.getCurrentTextModeKerningContext();
        const isFontOpen = trackOpenFont();
        const targetOf = (c: TextModeKerningContext): string =>
            [c.station?.id, c.isRTL, c.firstGlyphName, c.secondGlyphName].join(
                ':'
            );
        const target = targetOf(context);
        // The caret or the font may move while glyphs load.
        const isSameTarget = (): boolean =>
            isFontOpen() && targetOf(context) === target;
        if (
            (window.fontManager?.usesLocalSparseHydration?.() ??
                window.fontManager?.isLocalSparseFont?.()) &&
            context.firstGlyphName &&
            context.secondGlyphName &&
            (!window.currentFontModel?.findGlyph?.(context.firstGlyphName) ||
                !window.currentFontModel?.findGlyph?.(context.secondGlyphName))
        ) {
            await window.fontManager.ensureLocalGlyphsHydrated([
                context.firstGlyphName,
                context.secondGlyphName
            ]);
            context = this.getCurrentTextModeKerningContext();
            if (!isSameTarget()) return;
        }
        if (!this.isReadyTextModeKerningContext(context)) return;
        if (
            await this.ensureSparseKerningBlockersHydrated(
                context.station.id || '',
                context.selectedFirstKey,
                context.selectedSecondKey,
                context.isRTL
            )
        ) {
            context = this.getCurrentTextModeKerningContext();
            if (!isSameTarget() || !this.isReadyTextModeKerningContext(context))
                return;
        }
        // A nudge while the previous one compiles adds to the value that
        // is waiting, so no step of a held key is lost.
        const writeKey = this.getTextModeKerningWriteKey(context);
        if (this.canUseLiveKerningOverlay()) {
            const activeSession = this.getActiveLiveKerningSession();
            const currentValue =
                (activeSession?.writeKey === writeKey
                    ? activeSession.targetValue
                    : null) ??
                context.selectedValue ??
                0;
            this.pushLiveKerningPreview(
                writeKey,
                currentValue + delta,
                context,
                { isDrag: false, focusCanvas: true }
            );
            return;
        }
        const currentValue =
            this.textModeKerningWrites.pendingValue(writeKey)?.value ??
            context.selectedValue ??
            0;
        this.textModeKerningWrites.push(writeKey, {
            value: currentValue + delta,
            context,
            focusCanvas: true
        });
    }
    private canUseLiveKerningOverlay(): boolean {
        return Boolean(
            window.fontCompilation?.isInitialized &&
            fontManager.currentFont &&
            typeof fontManager.stageLiveKerningPreview === 'function'
        );
    }
    private getActiveLiveKerningSession(): LiveKerningPreviewSession | null {
        return this._liveKerningPreview.kind === 'idle'
            ? null
            : this._liveKerningPreview.session;
    }
    private pushLiveKerningPreview(
        writeKey: string,
        nextValue: number,
        context: TextModeKerningContext,
        options: { isDrag: boolean; focusCanvas: boolean }
    ): void {
        if (
            !context.station ||
            !context.selectedFirstKey ||
            !context.selectedSecondKey
        )
            return;
        if (
            this._liveKerningPreview.kind !== 'idle' &&
            this._liveKerningPreview.session.writeKey !== writeKey
        )
            this.commitLiveKerningPreview();
        let session: LiveKerningPreviewSession;
        if (this._liveKerningPreview.kind === 'idle') {
            const initialShaped = context.selectedValue ?? 0;
            session = {
                writeKey,
                context,
                station: context.station,
                firstKey: context.selectedFirstKey,
                secondKey: context.selectedSecondKey,
                isRTL: context.isRTL,
                isDrag: options.isDrag,
                focusCanvas: options.focusCanvas,
                targetValue: nextValue,
                inFlightValue: initialShaped,
                shapedValue: initialShaped,
                lastPropertyPanelUpdateAt: 0
            };
            this._liveKerningPreview = {
                kind: 'awaiting-commit',
                session,
                commitTimer: null
            };
        } else {
            session = this._liveKerningPreview.session;
            session.context = context;
            session.targetValue = nextValue;
            session.isDrag = session.isDrag || options.isDrag;
            session.focusCanvas = session.focusCanvas || options.focusCanvas;
        }
        const pairKey = getTextModeKerningPairKey(
            session.firstKey,
            session.secondKey
        );
        this.textModeKerningDraftPairKey = pairKey;
        this.textModeKerningDraftScopeKey =
            this.getTextModeKerningDraftScopeKey(
                session.station.id || null,
                session.isRTL
            );
        this.textModeKerningDraftValue = String(nextValue);
        if (!options.isDrag) {
            if (this._liveKerningPreview.commitTimer !== null)
                window.clearTimeout(this._liveKerningPreview.commitTimer);
            this._liveKerningPreview.commitTimer = window.setTimeout(() => {
                if (
                    this._liveKerningPreview.kind !== 'idle' &&
                    this._liveKerningPreview.session === session
                ) {
                    this._liveKerningPreview.commitTimer = null;
                    this.commitLiveKerningPreview();
                }
            }, APP_SETTINGS.KEYBOARD_PREVIEW_COMMIT_DEBOUNCE);
        }
        if (this._liveKerningPreview.kind === 'compiling') {
            this._liveKerningPreview.dirty = true;
            return;
        }
        this.dispatchNextLiveKerningPreviewCompile(session);
    }
    private dispatchNextLiveKerningPreviewCompile(
        session: LiveKerningPreviewSession
    ): void {
        const currentFont = fontManager.currentFont;
        if (
            !currentFont ||
            this._liveKerningPreview.kind === 'idle' ||
            this._liveKerningPreview.session !== session
        )
            return;
        if (this._liveKerningPreview.kind === 'compiling')
            window.clearTimeout(this._liveKerningPreview.fallbackTimer);
        const commitTimer = this._liveKerningPreview.commitTimer;
        session.inFlightValue = session.targetValue;
        const drag = this.textModeKerningHandleDrag;
        if (drag && drag.writeKey === session.writeKey)
            drag.written = session.inFlightValue;
        const staged = fontManager.stageLiveKerningPreview([
            {
                masterId: session.station.id || '',
                isRtl: session.isRTL,
                firstKey: session.firstKey,
                secondKey: session.secondKey,
                value: session.inFlightValue
            }
        ]);
        if (!staged) {
            this._liveKerningPreview = {
                kind: 'awaiting-commit',
                session,
                commitTimer
            };
            return;
        }
        const fallbackTimer = window.setTimeout(() => {
            if (
                this._liveKerningPreview.kind !== 'compiling' ||
                this._liveKerningPreview.session !== session
            )
                return;
            const shouldDrain = this._liveKerningPreview.dirty;
            this._liveKerningPreview = {
                kind: 'awaiting-commit',
                session,
                commitTimer: this._liveKerningPreview.commitTimer
            };
            this.render();
            if (shouldDrain) this.scheduleCoalescedLiveKerningPreview(session);
        }, 150);
        this._liveKerningPreview = {
            kind: 'compiling',
            session,
            dirty: false,
            commitTimer,
            fallbackTimer
        };
        const changeSource = session.isDrag
            ? 'mouse-drag-kerning'
            : 'keyboard-kerning-value';
        fontManager.setEditingCompileContext(changeSource, 'kerning-value');
        currentFont.requestRecompileWithoutDataChange({
            compileContext: {
                changeSource,
                editType: 'kerning-value',
                dataFreshnessMode: 'live-drag-worker-preview'
            }
        });
        window.autoCompileManager?.checkAndSchedule?.();
        const now = performance.now();
        if (now - session.lastPropertyPanelUpdateAt >= 100) {
            session.lastPropertyPanelUpdateAt = now;
            this.refreshPropertyPanelForTextModeKerning(session.focusCanvas);
        }
    }
    private scheduleCoalescedLiveKerningPreview(
        session: LiveKerningPreviewSession
    ): void {
        queueMicrotask(() => {
            if (
                this._liveKerningPreview.kind === 'awaiting-commit' &&
                this._liveKerningPreview.session === session &&
                session.targetValue !== session.shapedValue
            )
                this.dispatchNextLiveKerningPreviewCompile(session);
        });
    }
    markLiveKerningPreviewPresented(): void {
        if (this._liveKerningPreview.kind === 'idle') return;
        const { session, commitTimer } = this._liveKerningPreview;
        const wasDirty =
            this._liveKerningPreview.kind === 'compiling' &&
            this._liveKerningPreview.dirty;
        if (this._liveKerningPreview.kind === 'compiling')
            window.clearTimeout(this._liveKerningPreview.fallbackTimer);
        session.shapedValue = session.inFlightValue;
        const drag = this.textModeKerningHandleDrag;
        if (drag && drag.writeKey === session.writeKey)
            drag.shaped = session.inFlightValue;
        this._liveKerningPreview = {
            kind: 'awaiting-commit',
            session,
            commitTimer
        };
        if (wasDirty && session.targetValue !== session.shapedValue)
            this.scheduleCoalescedLiveKerningPreview(session);
    }
    drainCoalescedLiveKerningPreview(): void {
        if (this._liveKerningPreview.kind !== 'awaiting-commit') return;
        const { session } = this._liveKerningPreview;
        if (session.targetValue === session.shapedValue) return;
        this.scheduleCoalescedLiveKerningPreview(session);
    }
    get liveKerningPreviewState(): LiveKerningPreviewState {
        return this._liveKerningPreview;
    }
    hasActiveLiveKerningPreview(): boolean {
        return (
            this._liveKerningPreview.kind !== 'idle' ||
            !!this.textModeKerningHandleDrag
        );
    }
    flushLiveKerningPreview(): Promise<void> | void {
        return this.commitLiveKerningPreview();
    }
    cancelLiveKerningPreview(options?: { clearOverlay?: boolean }): void {
        const state = this._liveKerningPreview;
        if (state.kind === 'idle') return;
        if (state.commitTimer !== null) window.clearTimeout(state.commitTimer);
        if (state.kind === 'compiling')
            window.clearTimeout(state.fallbackTimer);
        this._liveKerningPreview = { kind: 'idle' };
        if (options?.clearOverlay !== false)
            fontManager.clearLiveDragPreview?.({ notifyPeers: false });
    }
    private commitLiveKerningPreview(): Promise<void> | void {
        const state = this._liveKerningPreview;
        if (state.kind === 'idle') return;
        const { session } = state;
        const expectedFont = window.fontManager?.currentFont ?? null;
        const expectedBridge = window.patchSyncEngine ?? null;
        this.cancelLiveKerningPreview({ clearOverlay: false });
        const finalValue = session.targetValue;
        const storedKerning = (
            session.isRTL
                ? session.station.kerning_rtl
                : session.station.kerning
        ) as KerningContainer | undefined;
        const storedValue = getKerningPairValue(
            storedKerning,
            session.firstKey,
            session.secondKey
        );
        const revertOverlayToAuthoritative = (): void => {
            fontManager.clearLiveDragPreview?.({ notifyPeers: false });
            fontManager.currentFont?.requestRecompileWithoutDataChange?.({
                compileContext: {
                    changeSource: 'kerning-preview-revert',
                    editType: null,
                    dataFreshnessMode: 'authoritative-worker-yjs'
                }
            });
            window.autoCompileManager?.checkAndSchedule?.();
        };
        const commitWrite = (
            targetStation: typeof session.station = session.station
        ): void => {
            try {
                // Commit one authoritative Yjs transaction + full subsetted fontc
                // catch-up compile (compileEditType: null) so the worker clears its
                // transient kerning overlay and verifies 100% full-compile parity.
                this.writeTextModeKerningPairValue(
                    targetStation,
                    session.firstKey,
                    session.secondKey,
                    finalValue,
                    session.isRTL,
                    { fullCatchUpCompile: true }
                );
            } catch (error) {
                revertOverlayToAuthoritative();
                reportRefusedEdit(error);
            } finally {
                this.refreshPropertyPanelForTextModeKerning(
                    session.focusCanvas
                );
            }
        };
        if (storedValue === finalValue) {
            try {
                revertOverlayToAuthoritative();
            } catch (error) {
                revertOverlayToAuthoritative();
                reportRefusedEdit(error);
            } finally {
                this.refreshPropertyPanelForTextModeKerning(
                    session.focusCanvas
                );
            }
            return;
        }
        const blockers =
            window.patchSyncEngine?.listSparseKerningWriteBlockers?.(
                session.station.id || '',
                session.firstKey,
                session.secondKey,
                session.isRTL
            ) ?? [];
        const usesLocalSparse =
            window.fontManager?.usesLocalSparseHydration?.() ??
            window.fontManager?.isLocalSparseFont?.() ??
            false;
        const hydratePromise =
            blockers.length > 0
                ? !usesLocalSparse &&
                  typeof window.fontManager?.ensureSparseHydration ===
                      'function'
                    ? window.fontManager.ensureSparseHydration({
                          glyphNames: blockers,
                          purpose: 'ui'
                      })
                    : usesLocalSparse &&
                        typeof window.fontManager?.ensureLocalGlyphsHydrated ===
                            'function'
                      ? window.fontManager.ensureLocalGlyphsHydrated(blockers)
                      : null
                : null;
        if (hydratePromise) {
            return hydratePromise.then(
                () => {
                    const activeFont = window.fontManager?.currentFont ?? null;
                    const activeFontModel =
                        activeFont?.fontModel ??
                        window.currentFontModel ??
                        null;
                    const activeBridge = window.patchSyncEngine ?? null;
                    if (
                        (expectedFont && activeFont !== expectedFont) ||
                        (expectedBridge && activeBridge !== expectedBridge)
                    ) {
                        revertOverlayToAuthoritative();
                        return;
                    }
                    const resolvedStation =
                        activeFontModel && session.station.id
                            ? activeFontModel.findStation?.(session.station.id)
                            : null;
                    if (
                        activeFontModel &&
                        (session.station.id
                            ? !resolvedStation
                            : Array.isArray(activeFontModel.stations) &&
                              !activeFontModel.stations.includes(
                                  session.station
                              ))
                    ) {
                        revertOverlayToAuthoritative();
                        return;
                    }
                    commitWrite(resolvedStation ?? session.station);
                },
                (error: unknown) => {
                    revertOverlayToAuthoritative();
                    reportRefusedEdit(error);
                    this.refreshPropertyPanelForTextModeKerning(
                        session.focusCanvas
                    );
                }
            );
        }
        commitWrite();
    }
    private getTextModeKerningWriteKey(
        context: TextModeKerningContext
    ): string {
        return [
            context.station?.id || '',
            context.isRTL ? 'rtl' : 'ltr',
            getTextModeKerningPairKey(
                context.selectedFirstKey || '',
                context.selectedSecondKey || ''
            )
        ].join(':');
    }
    /** Write one paced kerning value, then wait for its compile. */
    private applyTextModeKerningWrite(write: TextModeKerningWrite): void {
        this.armTextModeKerningCompileListener();
        const drag = this.textModeKerningHandleDrag;
        if (
            drag &&
            this.getTextModeKerningWriteKey(write.context) === drag.writeKey
        )
            drag.written = write.value;
        try {
            const wrote = this.commitTextModeKerningValueDirectly(
                write.value,
                write.context
            );
            if (!wrote) {
                this.disarmTextModeKerningCompileListener();
                this.textModeKerningWrites.cancel();
            }
        } catch (error) {
            this.disarmTextModeKerningCompileListener();
            this.textModeKerningWrites.cancel();
            this.clearTextModeKerningDraft();
            reportRefusedEdit(error);
            this.updatePropertyPanel();
            this.render();
            return;
        }
        this.refreshPropertyPanelForTextModeKerning(write.focusCanvas);
        this.render();
    }
    private armTextModeKerningCompileListener(): void {
        if (this.textModeKerningCompileListenerArmed) return;
        this.textModeKerningCompileListenerArmed = true;
        const onCompiled = () => {
            this.textModeKerningCompileListenerArmed = false;
            this.textModeKerningCompileListener = null;
            const drag = this.textModeKerningHandleDrag;
            if (drag) drag.shaped = drag.written;
            this.textModeKerningWrites.settle();
        };
        this.textModeKerningCompileListener = onCompiled;
        window.addEventListener('editingFontCompiled', onCompiled, {
            once: true
        });
    }
    private disarmTextModeKerningCompileListener(): void {
        if (this.textModeKerningCompileListener) {
            window.removeEventListener(
                'editingFontCompiled',
                this.textModeKerningCompileListener
            );
            this.textModeKerningCompileListener = null;
        }
        this.textModeKerningCompileListenerArmed = false;
    }
    private commitTextModeKerningValueDirectly(
        nextValue: number | null,
        context: TextModeKerningContext
    ): boolean {
        if (
            !context.station ||
            !context.selectedFirstKey ||
            !context.selectedSecondKey
        )
            return false;
        this.writeTextModeKerningPairValue(
            context.station,
            context.selectedFirstKey,
            context.selectedSecondKey,
            nextValue,
            context.isRTL
        );
        const pairKey = getTextModeKerningPairKey(
            context.selectedFirstKey,
            context.selectedSecondKey
        );
        this.textModeKerningDraftPairKey = pairKey;
        this.textModeKerningDraftScopeKey =
            this.getTextModeKerningDraftScopeKey(
                context.station.id || null,
                context.isRTL
            );
        this.textModeKerningDraftValue =
            nextValue === null ? '' : String(nextValue);
        return true;
    }
    /**
     * Each nudge is written and compiled at once, and linked windows follow
     * it. Nudges of one pair in a burst (a held key, quick taps, a handle
     * drag) share one history item and reach the room as one send.
     */
    private writeTextModeKerningPairValue(
        station: Station,
        firstKey: string,
        secondKey: string,
        value: number | null,
        isRTL: boolean,
        options?: { fullCatchUpCompile?: boolean }
    ): void {
        const compileEditType = options?.fullCatchUpCompile
            ? null
            : ('kerning-value' as const);
        const write = (): void => {
            runBridgeTransaction(
                window.patchSyncEngine,
                'Edit kerning pair',
                null,
                {
                    compileChangeSource: 'keyboard-kerning-value',
                    compileEditType
                },
                () => {
                    setKerningPairValueOnStation(
                        station,
                        firstKey,
                        secondKey,
                        value,
                        isRTL
                    );
                    this.patchTextModeKerningOverlayCachePair(
                        station,
                        firstKey,
                        secondKey
                    );
                }
            );
        };
        const burstKey = [
            'kerning',
            station.id || '',
            isRTL ? 'rtl' : 'ltr',
            getTextModeKerningPairKey(firstKey, secondKey)
        ].join(':');
        if (window.patchSyncEngine?.runInEditBurst)
            window.patchSyncEngine.runInEditBurst(burstKey, write);
        else write();
        this.pendingTextModeKerningCursorAnchor = true;
        this.scheduleTextModeKerningCompile('kerning-property-panel');
    }
    /**
     * The kerning handle sits on the text caret near its bottom, like the
     * sidebearing handles on the glyph edges: at the lowest metric, but
     * kept inside the visible canvas when zoomed in.
     */
    getTextModeKerningHandle(): {
        x: number;
        y: number;
        value: number;
        isRTL: boolean;
    } | null {
        if (
            this.contextualPositioning?.hasSelection ||
            !this.textRunEditor ||
            !this.viewportManager ||
            this.outlineEditor.active ||
            this.outlineEditor.isPreviewMode ||
            this.featureChangeAnimator?.isActive() ||
            this.measurementTool.shouldDrawTextModeMeasurements()
        )
            return null;
        const context = this.getCurrentTextModeKerningContext();
        if (
            context.status !== 'ready' ||
            !context.metrics ||
            !context.secondCluster
        )
            return null;
        // While dragging with the legacy non-overlay fallback, offset the
        // handle by the compile lead. With atomic live kerning overlay,
        // painting waits for the compiled blob so handle & glyphs stay locked.
        const drag = this.textModeKerningHandleDrag;
        const livePreview = this.getActiveLiveKerningSession();
        const lead =
            drag && !livePreview
                ? (drag.target - drag.shaped) * (drag.isRTL ? -1 : 1)
                : 0;
        const x = this.textRunEditor.cursorX + lead;
        if (!Number.isFinite(x)) return null;
        const metricValues = Object.values(context.metrics).filter(
            (metricValue) => Number.isFinite(metricValue)
        );
        const lineY = context.secondCluster.y ?? 0;
        const lowestY = Math.min(...metricValues, 0) + lineY;
        const highestY = Math.max(...metricValues, 0) + lineY;
        const scale = this.viewportManager.scale;
        const panY = this.viewportManager.panY;
        const frame = this.getCanvasContentFrame();
        const visibleBottom = frame.top + frame.height;
        const handleViewportInset = 10;
        const desiredScreenY = -lowestY * scale + panY;
        const highestScreenY = -highestY * scale + panY;
        const clampedScreenY = Math.max(
            highestScreenY,
            Math.min(desiredScreenY, visibleBottom - handleViewportInset)
        );
        return {
            x,
            y: -(clampedScreenY - panY) / scale,
            value: livePreview
                ? livePreview.shapedValue
                : drag
                  ? drag.target
                  : (context.selectedValue ?? 0),
            isRTL: context.isRTL
        };
    }
    private isPointerOverTextModeKerningHandle(): boolean {
        const handle = this.getTextModeKerningHandle();
        if (!handle || !this.viewportManager) return false;
        const { scale, panX, panY } = this.viewportManager;
        return (
            Math.hypot(
                this.mouseX - (handle.x * scale + panX),
                this.mouseY - (-handle.y * scale + panY)
            ) <= TEXT_MODE_KERNING_HANDLE_HIT_RADIUS
        );
    }
    /** Hover feedback for the handle; true when the hover state changed. */
    private updateTextModeKerningHandleHover(): boolean {
        const hovered =
            this.textModeKerningHandleDrag !== null ||
            this.isPointerOverTextModeKerningHandle();
        if (hovered === this.textModeKerningHandleHovered) return false;
        this.textModeKerningHandleHovered = hovered;
        return true;
    }
    private beginTextModeKerningHandleDrag(e: MouseEvent): boolean {
        if (!this.isPointerOverTextModeKerningHandle()) return false;
        const context = this.getCurrentTextModeKerningContext();
        if (!this.isReadyTextModeKerningContext(context)) return false;
        void this.ensureSparseKerningBlockersHydrated(
            context.station.id || '',
            context.selectedFirstKey,
            context.selectedSecondKey,
            context.isRTL
        );
        const startValue = context.selectedValue ?? 0;
        this.textModeKerningHandleDrag = {
            startClientX: e.clientX,
            startValue,
            isRTL: context.isRTL,
            context,
            writeKey: this.getTextModeKerningWriteKey(context),
            target: startValue,
            written: startValue,
            shaped: startValue
        };
        this.textModeKerningHandleHovered = true;
        document.addEventListener(
            'mousemove',
            this.boundTextModeKerningHandleMouseMove
        );
        document.addEventListener(
            'mouseup',
            this.boundTextModeKerningHandleMouseUp
        );
        this.canvas!.style.cursor = 'ew-resize';
        this.render();
        return true;
    }
    private boundTextModeKerningHandleMouseMove = (e: MouseEvent): void => {
        this.kerningHandleMoves.push(e);
    };
    private moveTextModeKerningHandle(e: MouseEvent): void {
        const drag = this.textModeKerningHandleDrag;
        if (!drag || !this.viewportManager) return;
        // The handle follows the pointer: the caret moves right when the
        // value grows in LTR and left when it grows in RTL.
        const travel =
            (e.clientX - drag.startClientX) / this.viewportManager.scale;
        const value = Math.round(
            drag.startValue + (drag.isRTL ? -travel : travel)
        );
        if (value === drag.target) return;
        drag.target = value;
        if (this.canUseLiveKerningOverlay()) {
            // Atomic live kerning overlay: zero pre-compile render; paint once
            // synchronously when the compiled GPOS overlay returns.
            this.pushLiveKerningPreview(drag.writeKey, value, drag.context, {
                isDrag: true,
                focusCanvas: false
            });
            return;
        }
        // Fallback when compile worker is not initialized (e.g. unit tests).
        this.textModeKerningWrites.push(drag.writeKey, {
            value,
            context: drag.context,
            focusCanvas: false
        });
        this.render();
    }
    private boundTextModeKerningHandleMouseUp = (e: MouseEvent): void => {
        this.kerningHandleMoves.flush();
        this.endTextModeKerningHandleDrag();
        this.endParagraphWidthHandleDrag();
        this.updateTextModeKerningHandleHover();
        this.updateCursorStyle(e);
        this.render();
    };
    private endTextModeKerningHandleDrag(): void {
        const drag = this.textModeKerningHandleDrag;
        if (!drag) return;
        this.kerningHandleMoves.cancel();
        if (this._liveKerningPreview.kind !== 'idle')
            this.commitLiveKerningPreview();
        else this.textModeKerningWrites.flush();
        this.textModeKerningHandleDrag = null;
        document.removeEventListener(
            'mousemove',
            this.boundTextModeKerningHandleMouseMove
        );
        document.removeEventListener(
            'mouseup',
            this.boundTextModeKerningHandleMouseUp
        );
    }
    /**
     * Paragraph column width handles sit slightly above each paragraph in text
     * mode and slide down inside the visible viewport margin frame.
     */
    getVisibleParagraphWidthHandles(): VisibleParagraphWidthHandle[] {
        if (
            !this.textRunEditor ||
            !this.viewportManager ||
            this.outlineEditor.active ||
            this.outlineEditor.isPreviewMode ||
            this.featureChangeAnimator?.isActive() ||
            this.measurementTool.shouldDrawTextModeMeasurements() ||
            this.stackPreviewAnimator?.shouldRenderStackPreview()
        ) {
            return [];
        }
        const column = this.textRunEditor.getEffectiveParagraphColumn();
        const metricsBand = this.getTextModeVerticalMetricsBand();
        const frame = this.getCanvasContentFrame();
        return computeVisibleParagraphWidthHandles({
            paragraphs: this.textRunEditor.paragraphLayouts,
            columnLeft: column.left,
            columnRight: column.right,
            usedLineHeight: this.textRunEditor.getUsedLineHeight(),
            highestMetricY: metricsBand.highest,
            lowestMetricY: metricsBand.lowest,
            viewport: this.viewportManager,
            contentFrame: frame,
            isExplicitWidth: column.isExplicit
        });
    }
    private hitTestParagraphWidthHandleAtPointer(): VisibleParagraphWidthHandle | null {
        const handles = this.getVisibleParagraphWidthHandles();
        if (handles.length === 0) return null;
        return hitTestParagraphWidthHandles(handles, this.mouseX, this.mouseY);
    }
    private updateParagraphWidthHandleHover(): boolean {
        const hit = this.paragraphWidthHandleDrag
            ? {
                  paragraphIndex: this.paragraphWidthHandleDrag.paragraphIndex,
                  side: this.paragraphWidthHandleDrag.side
              }
            : this.hitTestParagraphWidthHandleAtPointer();
        const next = hit
            ? { paragraphIndex: hit.paragraphIndex, side: hit.side }
            : null;
        const prev = this.paragraphWidthHandleHovered;
        if (
            prev?.paragraphIndex === next?.paragraphIndex &&
            prev?.side === next?.side
        ) {
            return false;
        }
        this.paragraphWidthHandleHovered = next;
        return true;
    }
    private resetParagraphWidthOnHandleDoubleClick(): boolean {
        const hit = this.hitTestParagraphWidthHandleAtPointer();
        if (!hit || !this.textRunEditor) return false;
        if (this.textRunEditor.paragraphWidth === null) return true;
        this.textRunEditor.setParagraphWidth(null);
        this.updateParagraphWidthHandleHover();
        this.updateCursorStyle();
        this.render();
        return true;
    }
    private beginParagraphWidthHandleDrag(e: MouseEvent): boolean {
        const hit = this.hitTestParagraphWidthHandleAtPointer();
        if (!hit || !this.textRunEditor || !this.viewportManager) return false;
        const column = this.textRunEditor.getEffectiveParagraphColumn();
        if (!(column.width > 0)) return false;
        this.paragraphWidthHandleDrag = {
            paragraphIndex: hit.paragraphIndex,
            side: hit.side,
            startClientX: e.clientX,
            startLeft: column.left,
            startWidth: column.width,
            moved: false
        };
        this.paragraphWidthHandleHovered = {
            paragraphIndex: hit.paragraphIndex,
            side: hit.side
        };
        document.addEventListener(
            'mousemove',
            this.boundParagraphWidthHandleMouseMove
        );
        document.addEventListener(
            'mouseup',
            this.boundParagraphWidthHandleMouseUp
        );
        this.canvas!.style.cursor = 'ew-resize';
        this.render();
        return true;
    }
    private boundParagraphWidthHandleMouseMove = (e: MouseEvent): void => {
        const drag = this.paragraphWidthHandleDrag;
        if (!drag || !this.textRunEditor || !this.viewportManager) return;
        const deltaFontX =
            (e.clientX - drag.startClientX) / this.viewportManager.scale;
        if (!drag.moved && Math.abs(e.clientX - drag.startClientX) < 1) {
            return;
        }
        drag.moved = true;
        const next = computeDraggedParagraphColumn({
            side: drag.side,
            startLeft: drag.startLeft,
            startWidth: drag.startWidth,
            deltaFontX,
            upm: window.currentFontModel?.upm
        });
        this.textRunEditor.setParagraphColumn(next.width, next.left, {
            silent: true
        });
    };
    private boundParagraphWidthHandleMouseUp = (e: MouseEvent): void => {
        const drag = this.paragraphWidthHandleDrag;
        if (!drag) return;
        const didMove = drag.moved;
        this.endParagraphWidthHandleDrag();
        if (didMove) {
            this.textRunEditor?.call('layoutchanged');
        }
        this.updateParagraphWidthHandleHover();
        this.updateCursorStyle(e);
        this.render();
    };
    private endParagraphWidthHandleDrag(): void {
        if (!this.paragraphWidthHandleDrag) return;
        this.paragraphWidthHandleDrag = null;
        document.removeEventListener(
            'mousemove',
            this.boundParagraphWidthHandleMouseMove
        );
        document.removeEventListener(
            'mouseup',
            this.boundParagraphWidthHandleMouseUp
        );
    }
    getTextModeKerningOverlayState(): TextModeKerningOverlay | null {
        const context = this.getCurrentTextModeKerningContext();
        const livePreview = this.getActiveLiveKerningSession();
        const activeValue =
            livePreview &&
            context.status === 'ready' &&
            this.getTextModeKerningWriteKey(context) === livePreview.writeKey
                ? livePreview.shapedValue
                : context.selectedValue;
        if (
            context.status !== 'ready' ||
            !context.firstCluster ||
            !context.secondCluster ||
            !context.metrics ||
            (!livePreview && !context.hasSelectedValue) ||
            activeValue === null ||
            activeValue === 0
        )
            return null;
        return this.buildTextModeKerningOverlay(
            context.secondCluster,
            context.isRTL,
            context.metrics,
            activeValue,
            this.textRunEditor?.cursorX ?? null
        );
    }
    /**
     * Active First/Second keys from the text-mode kerning property panel,
     * including class (`@…`) operands when those chips are selected.
     */
    getActiveTextModeKerningPairSelection(): {
        firstKey: string;
        secondKey: string;
        isRTL: boolean;
    } | null {
        if (this.outlineEditor?.active) return null;
        const context = this.getCurrentTextModeKerningContext();
        if (!context.selectedFirstKey || !context.selectedSecondKey)
            return null;
        return {
            firstKey: context.selectedFirstKey,
            secondKey: context.selectedSecondKey,
            isRTL: context.isRTL
        };
    }
    private renderCurrentGlyphAutoQaWidget(): HTMLElement | null {
        const fontModel = fontManager.currentFont?.fontModel;
        const glyphName = this.getCurrentGlyphName();
        if (!fontModel || !glyphName || glyphName === 'undefined') return null;
        if (!fontModel.findGlyph?.(glyphName)) return null;
        const labels = glyphQaLabels(fontModel, glyphName);
        return renderAutoQaWidget(labels);
    }
    private wirePropertyPanelInput(
        input: HTMLInputElement,
        options: {
            onCommit: (value: string) => Promise<void> | void;
            skipChangeWhileDragging?: boolean;
            arrow?: {
                fieldSelector: string;
                getFallbackValue: () => number;
            };
        }
    ): void {
        const { onCommit, skipChangeWhileDragging = true, arrow } = options;
        const arrowInputController = arrow
            ? new ArrowAdjustableTextInput({
                  input,
                  getValue: () => {
                      const trimmedValue = input.value.trim();
                      return isPlainNumericInputValue(trimmedValue)
                          ? Number(trimmedValue)
                          : arrow.getFallbackValue();
                  },
                  applyValue: async (nextValue) => {
                      input.dataset.skipNextPropertyCommit = 'true';
                      await onCommit(String(nextValue));
                  },
                  findReplacementInput: () =>
                      this.propertyPanel?.querySelector(
                          `.glyph-property-input[data-property-field="${arrow.fieldSelector}"]`
                      ) as HTMLInputElement | null,
                  burstScope: () => this.outlineEditor.selectedDrawingId ?? ''
              })
            : null;
        input.addEventListener('change', () => {
            if (skipChangeWhileDragging && this.outlineEditor.draggingSomething)
                return;
            if (input.dataset.skipNextPropertyCommit === 'true') {
                delete input.dataset.skipNextPropertyCommit;
                return;
            }
            this.trackPropertyCommit(onCommit(input.value));
        });
        input.addEventListener('keydown', (event) => {
            if (this.handlePropertyInputUndoRedo(event)) return;
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                this.outlineEditor.restoreFocus();
                return;
            }
            if (event.key === 'Enter') {
                event.preventDefault();
                this.restoreCanvasFocusAfterPropertyCommit = true;
                input.dataset.skipNextPropertyCommit = 'true';
                this.trackPropertyCommit(onCommit(input.value));
                input.blur();
            }
        });
        input.addEventListener('blur', () => {
            setTimeout(() => {
                if (this.restoreCanvasFocusAfterPropertyCommit) {
                    this.restoreCanvasFocusAfterPropertyCommit = false;
                    if (!arrowInputController?.isApplyingStep)
                        this.outlineEditor.restoreFocus();
                    return;
                }
                const activeElement =
                    document.activeElement as HTMLElement | null;
                if (activeElement && this.isTextInputElement(activeElement))
                    return;
                if (!arrowInputController?.isApplyingStep)
                    this.outlineEditor.restoreFocus();
            }, 0);
        });
    }
    /** A held arrow key in a field is one history item and one cloud send. */
    private runArrowFieldStep(field: string, step: () => void): void {
        const engine = window.patchSyncEngine;
        if (!engine?.runInEditBurst) return step();
        engine.runInEditBurst(
            `arrow-field:${field}:${this.outlineEditor.selectedDrawingId ?? ''}`,
            step
        );
    }
    private createPropertyPanelFieldGrid(): {
        content: HTMLDivElement;
        fieldsRow: HTMLDivElement;
    } {
        this.propertyPanel!.classList.add('component-properties');
        return {
            content: createCanvasEl(
                'div',
                'glyph-component-property-panel-content'
            ),
            fieldsRow: createCanvasEl('div', 'glyph-component-property-grid')
        };
    }
    private createPropertyControlShell<K extends 'div' | 'label'>(options: {
        tag: K;
        className?: string;
        label?: string;
        labelTitle?: string;
    }): {
        control: HTMLElementTagNameMap[K];
        labelEl: HTMLSpanElement | null;
    } {
        const control = createCanvasEl(
            options.tag,
            options.className
                ? `glyph-component-property-control ${options.className}`
                : 'glyph-component-property-control'
        );
        let labelEl: HTMLSpanElement | null = null;
        if (options.label) {
            labelEl = createCanvasEl(
                'span',
                'glyph-property-control-label',
                options.label
            );
            if (options.labelTitle) labelEl.title = options.labelTitle;
        }
        return { control, labelEl };
    }
    private createPropertyTextControl(options: {
        field: string;
        label: string;
        labelTitle: string;
        value: string;
        className?: string;
        onCommit: (value: string) => Promise<void> | void;
    }): HTMLDivElement {
        const { control, labelEl } = this.createPropertyControlShell({
            tag: 'div',
            className: options.className,
            label: options.label,
            labelTitle: options.labelTitle
        });
        const input = createCanvasEl('input', 'glyph-property-input');
        input.type = 'text';
        input.dataset.propertyField = options.field;
        input.value = options.value;
        this.wirePropertyPanelInput(input, { onCommit: options.onCommit });
        control.append(labelEl!, input);
        return control;
    }
    private createPropertyNumericControl(options: {
        field: string;
        value: number | null;
        title?: string;
        label?: string;
        labelTitle?: string;
        disabled?: boolean;
        disabledTitle?: string;
        onCommit: (value: string) => Promise<void> | void;
        getFallbackValue: () => number;
    }): HTMLDivElement {
        const { control: wrapper, labelEl } = this.createPropertyControlShell({
            tag: 'div',
            label: options.label,
            labelTitle: options.labelTitle
        });
        if (labelEl) wrapper.appendChild(labelEl);
        const input = createCanvasEl('input', 'glyph-property-input');
        input.type = 'text';
        input.dataset.propertyField = options.field;
        if (options.title) input.title = options.title;
        if (options.value === null) {
            input.value = '';
            input.placeholder = 'Multiple values';
            input.classList.add('glyph-property-input-mixed');
        } else input.value = String(Number(options.value.toFixed(4)));
        if (options.disabled) {
            input.disabled = true;
            if (options.disabledTitle) input.title = options.disabledTitle;
        }
        this.wirePropertyPanelInput(input, {
            onCommit: options.onCommit,
            arrow: options.disabled
                ? undefined
                : {
                      fieldSelector: options.field,
                      getFallbackValue: options.getFallbackValue
                  }
        });
        wrapper.appendChild(input);
        return wrapper;
    }
    private createPropertyTransformGroup(
        labelText: string,
        controls: HTMLElement[]
    ): HTMLDivElement {
        const group = createCanvasEl(
            'div',
            'glyph-component-property-transform-group'
        );
        group.append(
            createCanvasEl('span', 'glyph-property-control-label', labelText),
            ...controls
        );
        return group;
    }
    private lastUsedStrokeWidth = 60;
    private strokeLockWH: boolean | null = null;
    private strokeLockCaps: boolean | null = null;

    private getSharedValue<TItem, TVal>(
        items: readonly TItem[],
        getter: (item: TItem) => TVal
    ): TVal | null {
        const first = getter(items[0]);
        return items.every((item) => getter(item) === first) ? first : null;
    }

    private createStrokeStyleToggleCellShell(options: {
        cellClassName: string;
        labelText: string;
        propertyField: string;
        checked: boolean;
        indeterminate: boolean;
        title: string;
        onChange: (checkbox: HTMLInputElement) => void;
    }): {
        cell: HTMLDivElement;
        row: HTMLDivElement;
        checkbox: HTMLInputElement;
    } {
        const cell = createCanvasEl(
            'div',
            `glyph-property-control ${options.cellClassName}`
        );
        cell.appendChild(
            createCanvasEl(
                'span',
                'glyph-property-control-label',
                options.labelText
            )
        );
        const row = createCanvasEl('div', 'glyph-path-stroke-row');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'glyph-property-checkbox';
        checkbox.dataset.propertyField = options.propertyField;
        checkbox.checked = options.checked;
        checkbox.indeterminate = options.indeterminate;
        checkbox.title = options.title;
        checkbox.addEventListener('change', () => {
            options.onChange(checkbox);
            this.canvas?.focus();
        });
        row.appendChild(checkbox);
        return { cell, row, checkbox };
    }

    private createPathPenPropertyCell(
        selectedPathIndexes: number[]
    ): HTMLDivElement {
        const status =
            this.outlineEditor.getSelectedPenPathStatus(selectedPathIndexes);
        const { cell, row } = this.createStrokeStyleToggleCellShell({
            cellClassName: 'glyph-path-pen-cell',
            labelText: 'Pen',
            propertyField: 'path-pen-enabled',
            checked: status.allPen,
            indeterminate: status.anyPen && !status.allPen,
            title: status.anyPen
                ? 'Revert selected pen paths to plain skeleton paths'
                : 'Convert selected paths to pen paths',
            onChange: (checkbox) => {
                void this.outlineEditor.setSelectedPathsPen(checkbox.checked);
            }
        });

        const tensionState =
            this.outlineEditor.getSelectedPenPointTensionState();
        if (tensionState.count > 0) {
            const makeTensionField = (
                labelText: string,
                field: string,
                value: number | null,
                enabled: boolean,
                title: string,
                side: 'in' | 'out'
            ): HTMLDivElement => {
                const wrap = createCanvasEl('div', 'glyph-path-stroke-num');
                const lbl = createCanvasEl(
                    'span',
                    'glyph-path-stroke-num-label',
                    labelText
                );
                lbl.title = title;
                const input = document.createElement('input');
                input.type = 'text';
                input.inputMode = 'decimal';
                input.className = 'glyph-property-input';
                input.dataset.propertyField = field;
                input.title = title;
                input.style.width = '42px';
                input.disabled = !enabled;
                input.value = enabled && value !== null ? value.toFixed(2) : '';
                input.placeholder = enabled ? '—' : '';
                let lastCommitted = input.value;

                const commitValue = (raw: string): void => {
                    const parsed = Number.parseFloat(raw);
                    if (!Number.isFinite(parsed)) {
                        input.value = lastCommitted;
                        return;
                    }
                    const clamped = Math.max(
                        0.2,
                        Math.min(2.5, Math.round(parsed * 100) / 100)
                    );
                    const formatted = clamped.toFixed(2);
                    input.value = formatted;
                    if (formatted === lastCommitted) return;
                    lastCommitted = formatted;
                    void this.outlineEditor.setSelectedPenPointTension(
                        side,
                        clamped
                    );
                };

                input.addEventListener('keydown', (e: KeyboardEvent) => {
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        commitValue(input.value);
                        this.canvas?.focus();
                    } else if (e.key === 'Escape') {
                        e.preventDefault();
                        input.value = lastCommitted;
                        this.canvas?.focus();
                    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                        e.preventDefault();
                        const step = e.shiftKey ? 0.2 : 0.05;
                        const cur = Number.parseFloat(input.value);
                        const base = Number.isFinite(cur)
                            ? cur
                            : (value ?? 1.0);
                        const next =
                            Math.round(
                                (base + (e.key === 'ArrowUp' ? step : -step)) *
                                    100
                            ) / 100;
                        this.runArrowFieldStep(field, () =>
                            commitValue(String(next))
                        );
                    }
                });
                input.addEventListener('change', () => {
                    commitValue(input.value);
                });

                wrap.appendChild(lbl);
                wrap.appendChild(input);
                return wrap;
            };

            const sep = createCanvasEl('span', 'glyph-path-stroke-sep');
            row.appendChild(sep);
            row.appendChild(
                makeTensionField(
                    'In',
                    'pen-tension-in',
                    tensionState.tensionIn,
                    tensionState.hasIn,
                    'Incoming curve tension (0.20–2.50, default 1.00)',
                    'in'
                )
            );
            row.appendChild(
                makeTensionField(
                    'Out',
                    'pen-tension-out',
                    tensionState.tensionOut,
                    tensionState.hasOut,
                    'Outgoing curve tension (0.20–2.50, default 1.00)',
                    'out'
                )
            );
            if (tensionState.hasCorner) {
                const cutSep = createCanvasEl('span', 'glyph-path-stroke-sep');
                row.appendChild(cutSep);
                const cutWrap = createCanvasEl(
                    'label',
                    'glyph-path-stroke-num'
                );
                cutWrap.style.cursor = 'pointer';
                cutWrap.title =
                    'Slice off the sharp outer corner with a flat cut edge (or double-click the outer corner diamond)';
                const cutCb = document.createElement('input');
                cutCb.type = 'checkbox';
                cutCb.checked = tensionState.cornerCut === true;
                cutCb.indeterminate = tensionState.cornerCut === null;
                cutCb.addEventListener('change', () => {
                    void this.outlineEditor.setSelectedPenPointCornerCut(
                        cutCb.checked
                    );
                    this.canvas?.focus();
                });
                const cutLbl = createCanvasEl(
                    'span',
                    'glyph-path-stroke-num-label',
                    'Cut'
                );
                cutWrap.appendChild(cutCb);
                cutWrap.appendChild(cutLbl);
                row.appendChild(cutWrap);
            }
        }

        cell.appendChild(row);
        return cell;
    }

    private createPathStrokePropertyCell(
        paths: Array<{
            stroke: { enabled: boolean };
            _hasAnyPenPoints(): boolean;
            _readStrokeSettings(): {
                strokeWidth: number;
                strokeHeight: number;
                strokePos: number;
                lineCapStart: 0 | 1 | 2 | 3;
                lineCapEnd: 0 | 1 | 2 | 3;
                lineJoin: 0 | 1 | 2;
            } | null;
        }>,
        allClosed: boolean
    ): HTMLDivElement {
        const strokedPaths = paths.filter((p) => p.stroke.enabled);
        const anyStroked = strokedPaths.length > 0;
        const allStroked =
            paths.length > 0 && strokedPaths.length === paths.length;

        const { cell, row } = this.createStrokeStyleToggleCellShell({
            cellClassName: 'glyph-path-stroke-cell',
            labelText: 'Stroke',
            propertyField: 'path-stroke-enabled',
            checked: allStroked,
            indeterminate: anyStroked && !allStroked,
            title: anyStroked
                ? 'Clear stroke on selected paths'
                : 'Apply stroke to selected paths',
            onChange: (checkbox) => {
                if (checkbox.checked) {
                    if (this.outlineEditor.hasAnySelectedPenPath()) {
                        void this.outlineEditor
                            .setSelectedPathsPen(false)
                            .then(() => {
                                this.outlineEditor.setSelectedPathsStroke({
                                    strokeWidth: this.lastUsedStrokeWidth
                                });
                            });
                    } else {
                        this.outlineEditor.setSelectedPathsStroke({
                            strokeWidth: this.lastUsedStrokeWidth
                        });
                    }
                } else {
                    this.outlineEditor.setSelectedPathsStroke(null);
                }
            }
        });

        if (!anyStroked) {
            cell.appendChild(row);
            return cell;
        }

        const curW = this.getSharedValue(
            strokedPaths,
            (p) => p._readStrokeSettings()?.strokeWidth ?? null
        );
        const curH = this.getSharedValue(
            strokedPaths,
            (p) => p._readStrokeSettings()?.strokeHeight ?? null
        );
        const curPos = this.getSharedValue(
            strokedPaths,
            (p) => p._readStrokeSettings()?.strokePos ?? 0.5
        );
        const curCS = this.getSharedValue(
            strokedPaths,
            (p) => p._readStrokeSettings()?.lineCapStart ?? 0
        );
        const curCE = this.getSharedValue(
            strokedPaths,
            (p) => p._readStrokeSettings()?.lineCapEnd ?? 0
        );
        const curJoin = this.getSharedValue(
            strokedPaths,
            (p) => p._readStrokeSettings()?.lineJoin ?? 0
        );

        const anyAniso = strokedPaths.some((p) => {
            const s = p._readStrokeSettings();
            return (
                s !== null && Math.abs(s.strokeHeight - s.strokeWidth) > 1e-4
            );
        });
        const lockWH = anyAniso ? false : (this.strokeLockWH ?? true);

        const anyMixedCaps = strokedPaths.some((p) => {
            const s = p._readStrokeSettings();
            return s !== null && s.lineCapStart !== s.lineCapEnd;
        });
        const lockCaps = anyMixedCaps ? false : (this.strokeLockCaps ?? true);

        const details = createCanvasEl('div', 'glyph-path-stroke-details');

        // 1. W / H stacked inputs + vertical link toggle
        const whGroup = createCanvasEl('div', 'glyph-path-stroke-group');
        const whStack = createCanvasEl('div', 'glyph-path-stroke-stack');

        const makeNumRow = (
            tag: string,
            field: string,
            val: number | null,
            disabled: boolean,
            tip: string,
            onCommit: (n: number) => void
        ): HTMLLabelElement => {
            const l = document.createElement('label');
            l.className = 'glyph-path-stroke-mini-row';
            l.title = tip;
            const s = createCanvasEl('span', 'glyph-path-stroke-sublabel', tag);
            s.style.width = '10px';
            const inp = document.createElement('input');
            inp.type = 'number';
            inp.min = '1';
            inp.max = '1000';
            inp.step = '2';
            inp.className = 'glyph-path-stroke-input';
            inp.dataset.propertyField = field;
            inp.value = val !== null ? String(Math.round(val * 100) / 100) : '';
            inp.placeholder = val === null ? '—' : '';
            inp.disabled = disabled;
            let committedText = inp.value;
            const commit = (): void => {
                // The text is rounded, and empty when the values differ.
                if (inp.value === committedText) return;
                const n = Number(inp.value);
                if (!Number.isFinite(n) || n <= 0) return;
                committedText = inp.value;
                onCommit(n);
            };
            inp.addEventListener('change', () => {
                commit();
                this.canvas?.focus();
            });
            inp.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    commit();
                    this.canvas?.focus();
                } else if (e.key === 'Escape') {
                    inp.value = committedText;
                    this.canvas?.focus();
                }
            });
            l.appendChild(s);
            l.appendChild(inp);
            return l;
        };

        whStack.appendChild(
            makeNumRow(
                'W',
                'path-stroke-width',
                curW,
                false,
                'Stroke width (strokeWidth)',
                (n) => {
                    this.lastUsedStrokeWidth = n;
                    this.outlineEditor.setSelectedPathsStroke(
                        lockWH
                            ? { strokeWidth: n, strokeHeight: null }
                            : { strokeWidth: n }
                    );
                }
            )
        );
        whStack.appendChild(
            makeNumRow(
                'H',
                'path-stroke-height',
                curH,
                lockWH,
                'Stroke height (strokeHeight)',
                (n) => {
                    this.outlineEditor.setSelectedPathsStroke({
                        strokeHeight: n
                    });
                }
            )
        );
        whGroup.appendChild(whStack);

        const linkSvg =
            '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>';
        const makeLinkBtn = (
            active: boolean,
            field: string,
            title: string,
            onClick: () => void
        ): HTMLButtonElement => {
            const btn = createCanvasEl(
                'button',
                `glyph-path-stroke-link${active ? ' is-active' : ''}`
            );
            btn.type = 'button';
            btn.dataset.propertyField = field;
            btn.title = title;
            btn.innerHTML = linkSvg;
            btn.addEventListener('click', () => {
                onClick();
                this.canvas?.focus();
            });
            return btn;
        };

        whGroup.appendChild(
            makeLinkBtn(
                lockWH,
                'path-stroke-link-wh',
                lockWH
                    ? 'Width & Height linked (monoline) — click to unlock'
                    : 'Width & Height independent — click to link',
                () => {
                    const next = !lockWH;
                    this.strokeLockWH = next;
                    if (next && curW !== null) {
                        this.outlineEditor.setSelectedPathsStroke({
                            strokeHeight: null
                        });
                    } else {
                        this.updatePropertyPanel();
                    }
                }
            )
        );
        details.appendChild(whGroup);

        const addSep = (): void => {
            details.appendChild(
                createCanvasEl('span', 'glyph-path-stroke-sep')
            );
        };

        const makeIconBtn = (
            svg: string,
            active: boolean,
            field: string,
            tip: string,
            onClick: () => void,
            extraClass = ''
        ): HTMLButtonElement => {
            const btn = createCanvasEl(
                'button',
                `glyph-path-stroke-btn${active ? ' is-active' : ''}${extraClass ? ' ' + extraClass : ''}`
            );
            btn.type = 'button';
            btn.dataset.propertyField = field;
            btn.title = tip;
            btn.setAttribute('aria-label', tip);
            btn.innerHTML = svg;
            btn.addEventListener('click', () => {
                onClick();
                this.canvas?.focus();
            });
            return btn;
        };

        const makeIconRow = <T>(
            label: string,
            labelWidth: string,
            items: Array<[T, string, string]>,
            isActive: (val: T) => boolean,
            fieldFor: (val: T) => string,
            tipFor: (name: string) => string,
            onSelect: (val: T) => void
        ): HTMLDivElement => {
            const row = createCanvasEl('div', 'glyph-path-stroke-mini-row');
            const lbl = createCanvasEl(
                'span',
                'glyph-path-stroke-sublabel',
                label
            );
            lbl.style.width = labelWidth;
            row.appendChild(lbl);
            for (const [val, name, svg] of items) {
                row.appendChild(
                    makeIconBtn(
                        svg,
                        isActive(val),
                        fieldFor(val),
                        tipFor(name),
                        () => onSelect(val)
                    )
                );
            }
            return row;
        };

        // 2. Pos + Join stacked 2-row icon buttons
        addSep();
        const pjStack = createCanvasEl('div', 'glyph-path-stroke-stack');
        const posItems: Array<[number, string, string]> = [
            [
                0,
                'Position: Outside (strokePos = 0)',
                '<svg width="13" height="9" viewBox="0 0 14 10" fill="none"><rect x="1" y="5" width="12" height="4" rx="0.8" fill="currentColor" opacity="0.45"/><line x1="1" y1="4" x2="13" y2="4" stroke="currentColor" stroke-width="1.4"/></svg>'
            ],
            [
                0.5,
                'Position: Center (strokePos = 0.5)',
                '<svg width="13" height="9" viewBox="0 0 14 10" fill="none"><rect x="1" y="1.5" width="12" height="7" rx="0.8" fill="currentColor" opacity="0.45"/><line x1="1" y1="5" x2="13" y2="5" stroke="currentColor" stroke-width="1.4"/></svg>'
            ],
            [
                1,
                'Position: Inside (strokePos = 1)',
                '<svg width="13" height="9" viewBox="0 0 14 10" fill="none"><rect x="1" y="1" width="12" height="4" rx="0.8" fill="currentColor" opacity="0.45"/><line x1="1" y1="6" x2="13" y2="6" stroke="currentColor" stroke-width="1.4"/></svg>'
            ]
        ];
        pjStack.appendChild(
            makeIconRow(
                'Pos',
                '22px',
                posItems,
                (val) => curPos !== null && Math.abs(curPos - val) < 1e-4,
                (val) => `path-stroke-pos-${val}`,
                (tip) => tip,
                (val) =>
                    this.outlineEditor.setSelectedPathsStroke({
                        strokePos: val
                    })
            )
        );

        const joinItems: Array<[0 | 1 | 2, string, string]> = [
            [
                0,
                'Corner Join: Miter (lineJoin = 0)',
                '<svg width="12" height="9" viewBox="0 0 13 10" fill="none"><path d="M1.5 8.5L6.5 2L11.5 8.5" stroke="currentColor" stroke-width="2.4" stroke-linejoin="miter"/></svg>'
            ],
            [
                1,
                'Corner Join: Round (lineJoin = 1)',
                '<svg width="12" height="9" viewBox="0 0 13 10" fill="none"><path d="M1.5 8.5L6.5 2L11.5 8.5" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"/></svg>'
            ],
            [
                2,
                'Corner Join: Bevel (lineJoin = 2)',
                '<svg width="12" height="9" viewBox="0 0 13 10" fill="none"><path d="M1.5 8.5L6.5 2L11.5 8.5" stroke="currentColor" stroke-width="2.4" stroke-linejoin="bevel"/></svg>'
            ]
        ];
        pjStack.appendChild(
            makeIconRow(
                'Join',
                '22px',
                joinItems,
                (val) => curJoin === val,
                (val) => `path-stroke-join-${val}`,
                (tip) => tip,
                (val) =>
                    this.outlineEditor.setSelectedPathsStroke({
                        lineJoin: val
                    })
            )
        );
        details.appendChild(pjStack);

        // 3. Start / End Caps stacked 2-row icon buttons + link (open paths only)
        if (!allClosed) {
            addSep();
            const capGroup = createCanvasEl('div', 'glyph-path-stroke-group');
            const capStack = createCanvasEl('div', 'glyph-path-stroke-stack');
            const capSvgs: Array<[0 | 1 | 2 | 3, string, string]> = [
                [
                    0,
                    'Butt (0)',
                    '<svg width="13" height="9" viewBox="0 0 14 10"><path d="M1 1.5H10V8.5H1Z" fill="currentColor" opacity="0.45"/><line x1="1" y1="5" x2="10" y2="5" stroke="currentColor" stroke-width="1.3"/><circle cx="10" cy="5" r="1.4" fill="currentColor"/></svg>'
                ],
                [
                    1,
                    'Round (1)',
                    '<svg width="13" height="9" viewBox="0 0 14 10"><path d="M1 1.5H9A3.5 3.5 0 0 1 9 8.5H1Z" fill="currentColor" opacity="0.45"/><line x1="1" y1="5" x2="9" y2="5" stroke="currentColor" stroke-width="1.3"/><circle cx="9" cy="5" r="1.4" fill="currentColor"/></svg>'
                ],
                [
                    2,
                    'Round Inside (2)',
                    '<svg width="13" height="9" viewBox="0 0 14 10"><path d="M1 1.5H7.5A3.5 3.5 0 0 1 7.5 8.5H1Z" fill="currentColor" opacity="0.45"/><line x1="1" y1="5" x2="11" y2="5" stroke="currentColor" stroke-width="1.3"/><circle cx="11" cy="5" r="1.4" fill="currentColor"/></svg>'
                ],
                [
                    3,
                    'Square (3)',
                    '<svg width="13" height="9" viewBox="0 0 14 10"><path d="M1 1.5H13V8.5H1Z" fill="currentColor" opacity="0.45"/><line x1="1" y1="5" x2="9.5" y2="5" stroke="currentColor" stroke-width="1.3"/><circle cx="9.5" cy="5" r="1.4" fill="currentColor"/></svg>'
                ]
            ];

            capStack.appendChild(
                makeIconRow(
                    'Start',
                    '28px',
                    capSvgs,
                    (val) => curCS === val,
                    (val) => `path-stroke-cap-start-${val}`,
                    (name) => `Start Cap: ${name}`,
                    (val) =>
                        this.outlineEditor.setSelectedPathsStroke(
                            lockCaps
                                ? { lineCapStart: val, lineCapEnd: val }
                                : { lineCapStart: val }
                        )
                )
            );
            capStack.appendChild(
                makeIconRow(
                    'End',
                    '28px',
                    capSvgs,
                    (val) => curCE === val,
                    (val) => `path-stroke-cap-end-${val}`,
                    (name) => `End Cap: ${name}`,
                    (val) =>
                        this.outlineEditor.setSelectedPathsStroke(
                            lockCaps
                                ? { lineCapStart: val, lineCapEnd: val }
                                : { lineCapEnd: val }
                        )
                )
            );
            capGroup.appendChild(capStack);
            capGroup.appendChild(
                makeLinkBtn(
                    lockCaps,
                    'path-stroke-link-caps',
                    lockCaps
                        ? 'Start & End caps linked — click to unlock'
                        : 'Start & End caps independent — click to link',
                    () => {
                        const next = !lockCaps;
                        this.strokeLockCaps = next;
                        if (next && curCS !== null) {
                            this.outlineEditor.setSelectedPathsStroke({
                                lineCapEnd: curCS
                            });
                        } else {
                            this.updatePropertyPanel();
                        }
                    }
                )
            );
            details.appendChild(capGroup);
        }

        // 4. Expand Stroke button (bake into filled contours; Cmd+Z to undo)
        addSep();
        details.appendChild(
            makeIconBtn(
                '<svg width="16" height="16" viewBox="0 0 16 16" fill="none">' +
                    '<rect x="1.5" y="4.5" width="6" height="7" fill="currentColor"/>' +
                    '<path d="M7.5 5.2 H13.5 V10.8 H7.5" stroke="currentColor" stroke-width="1.4"/>' +
                    '<rect x="12" y="3.7" width="3" height="3" fill="currentColor"/>' +
                    '<rect x="12" y="9.3" width="3" height="3" fill="currentColor"/>' +
                    '</svg>',
                false,
                'path-stroke-expand',
                'Expand stroke into editable filled contours',
                () => this.outlineEditor.expandSelectedPathsStroke(),
                'glyph-path-stroke-expand'
            )
        );

        row.appendChild(details);
        cell.appendChild(row);
        return cell;
    }

    private createPenPointPropertyCell(
        penPoints: Array<{
            width: number | null;
            height: number | null;
            angle: number;
            position: number | null;
            progIn: number;
            progOut: number;
        } | null>,
        fallbackWidth: number
    ): HTMLDivElement {
        const withPp = penPoints.filter(
            (pp): pp is NonNullable<typeof pp> => pp !== null
        );
        const anyPp = withPp.length > 0;
        const allPp =
            penPoints.length > 0 && withPp.length === penPoints.length;

        const { cell, row } = this.createStrokeStyleToggleCellShell({
            cellClassName: 'glyph-path-stroke-cell',
            labelText: 'Pen Point',
            propertyField: 'node-pen-point-enabled',
            checked: allPp,
            indeterminate: anyPp && !allPp,
            title: anyPp
                ? 'Clear pen point (Option+click any stroked segment to add anywhere)'
                : 'Add pen point at selected node (or Option+click any stroked segment)',
            onChange: (checkbox) => {
                if (checkbox.checked) {
                    this.outlineEditor.setSelectedNodesPenPoint({
                        width: fallbackWidth
                    });
                } else {
                    this.outlineEditor.setSelectedNodesPenPoint(null);
                }
            }
        });

        if (!anyPp) {
            cell.appendChild(row);
            return cell;
        }

        const curW = this.getSharedValue(withPp, (pp) => pp.width ?? null);
        const curH = this.getSharedValue(withPp, (pp) => pp.height ?? null);
        const curA = this.getSharedValue(withPp, (pp) => pp.angle ?? 0);
        const curPos = this.getSharedValue(withPp, (pp) => pp.position ?? 0.5);
        const curProgIn = this.getSharedValue(withPp, (pp) => pp.progIn ?? 1);
        const curProgOut = this.getSharedValue(withPp, (pp) => pp.progOut ?? 1);

        const details = createCanvasEl('div', 'glyph-path-stroke-details');
        const makeNumInput = (
            field: string,
            val: number | null,
            placeholder: string,
            title: string,
            min: number | null,
            max: number | null,
            onCommit: (v: number | null) => void
        ): HTMLInputElement => {
            const inp = document.createElement('input');
            inp.type = 'text';
            inp.inputMode = 'decimal';
            inp.className = 'glyph-path-stroke-input';
            inp.dataset.propertyField = field;
            inp.value =
                val === null ? '' : String(Math.round(val * 1000) / 1000);
            inp.placeholder = placeholder;
            inp.title = title;
            let committedText = inp.value;
            const commit = () => {
                // The text is rounded, and empty when the values differ, so
                // write only what the user typed.
                if (inp.value === committedText) return;
                committedText = inp.value;
                const trimmed = inp.value.trim();
                if (!trimmed) {
                    onCommit(null);
                    return;
                }
                const n = Number(trimmed);
                if (!Number.isFinite(n)) return;
                const clamped =
                    min !== null && n < min
                        ? min
                        : max !== null && n > max
                          ? max
                          : n;
                onCommit(clamped);
            };
            inp.addEventListener('keydown', (ev) => {
                if (ev.key === 'Enter') {
                    ev.preventDefault();
                    commit();
                    this.canvas?.focus();
                } else if (ev.key === 'Escape') {
                    ev.preventDefault();
                    // Removing the focused input blurs it.
                    inp.value = committedText;
                    this.updatePropertyPanel();
                    this.canvas?.focus();
                } else if (ev.key === 'ArrowUp' || ev.key === 'ArrowDown') {
                    ev.preventDefault();
                    const step = ev.shiftKey ? 10 : 1;
                    const base = Number(inp.value.trim()) || 0;
                    let next = base + (ev.key === 'ArrowUp' ? step : -step);
                    if (min !== null) next = Math.max(min, next);
                    if (max !== null) next = Math.min(max, next);
                    inp.value = String(next);
                    committedText = inp.value;
                    this.runArrowFieldStep(field, () => onCommit(next));
                }
            });
            inp.addEventListener('blur', commit);
            return inp;
        };

        const penPointGroups: Array<
            Array<{
                label: string;
                field: string;
                value: number | null;
                placeholder: string;
                title: string;
                min: number | null;
                max: number | null;
                onCommit: (v: number | null) => void;
            }>
        > = [
            [
                {
                    label: 'W',
                    field: 'pen-point-width',
                    value: curW,
                    placeholder: String(Math.round(fallbackWidth)),
                    title: 'Pen point width (font units)',
                    min: 1,
                    max: null,
                    onCommit: (v) =>
                        this.outlineEditor.setSelectedNodesPenPoint({
                            width: v
                        })
                },
                {
                    label: 'H',
                    field: 'pen-point-height',
                    value: curH,
                    placeholder: curW !== null ? String(Math.round(curW)) : '—',
                    title: 'Pen point height (empty inherits width)',
                    min: 1,
                    max: null,
                    onCommit: (v) =>
                        this.outlineEditor.setSelectedNodesPenPoint({
                            height: v
                        })
                }
            ],
            [
                {
                    label: 'A',
                    field: 'pen-point-angle',
                    value: curA,
                    placeholder: '0°',
                    title: 'Calligraphic nib angle (degrees)',
                    min: -180,
                    max: 180,
                    onCommit: (v) =>
                        this.outlineEditor.setSelectedNodesPenPoint({
                            angle: v ?? 0
                        })
                },
                {
                    label: 'P',
                    field: 'pen-point-pos',
                    value: curPos,
                    placeholder: '0.5',
                    title: 'Stroke position (0 outside, 0.5 center, 1 inside)',
                    min: 0,
                    max: 1,
                    onCommit: (v) =>
                        this.outlineEditor.setSelectedNodesPenPoint({
                            position: v
                        })
                }
            ],
            [
                {
                    label: 'In',
                    field: 'pen-point-prog-in',
                    value: curProgIn,
                    placeholder: '1',
                    title: 'Incoming transition progression (0 linear, 1 smooth)',
                    min: 0,
                    max: 4,
                    onCommit: (v) =>
                        this.outlineEditor.setSelectedNodesPenPoint({
                            progIn: v ?? 1
                        })
                },
                {
                    label: 'Out',
                    field: 'pen-point-prog-out',
                    value: curProgOut,
                    placeholder: '1',
                    title: 'Outgoing transition progression (0 linear, 1 smooth)',
                    min: 0,
                    max: 4,
                    onCommit: (v) =>
                        this.outlineEditor.setSelectedNodesPenPoint({
                            progOut: v ?? 1
                        })
                }
            ]
        ];
        penPointGroups.forEach((group, groupIndex) => {
            if (groupIndex > 0) {
                details.appendChild(
                    createCanvasEl('div', 'glyph-path-stroke-sep')
                );
            }
            const col = createCanvasEl('div', 'glyph-path-stroke-stack');
            for (const spec of group) {
                const miniRow = createCanvasEl(
                    'div',
                    'glyph-path-stroke-mini-row'
                );
                miniRow.appendChild(
                    createCanvasEl(
                        'span',
                        'glyph-path-stroke-sublabel',
                        spec.label
                    )
                );
                miniRow.appendChild(
                    makeNumInput(
                        spec.field,
                        spec.value,
                        spec.placeholder,
                        spec.title,
                        spec.min,
                        spec.max,
                        spec.onCommit
                    )
                );
                col.appendChild(miniRow);
            }
            details.appendChild(col);
        });

        row.appendChild(details);
        cell.appendChild(row);
        return cell;
    }

    private createPropertyCheckboxControl(options: {
        field: string;
        label: string;
        labelTitle: string;
        checked: boolean;
        indeterminate?: boolean;
        className?: string;
        controlTitle?: string;
        onChange: (checked: boolean) => void;
    }): HTMLLabelElement {
        const { control, labelEl } = this.createPropertyControlShell({
            tag: 'label',
            className: options.className
                ? `glyph-component-property-checkbox ${options.className}`
                : 'glyph-component-property-checkbox',
            label: options.label,
            labelTitle: options.labelTitle
        });
        if (options.controlTitle) {
            control.dataset.propertyField = options.field;
            control.title = options.controlTitle;
        }
        const input = createCanvasEl(
            'input',
            'glyph-component-property-checkbox-input'
        );
        input.type = 'checkbox';
        input.dataset.propertyField = options.field;
        input.checked = options.checked;
        if (options.indeterminate) input.indeterminate = true;
        input.addEventListener('change', () => options.onChange(input.checked));
        control.append(labelEl!, input);
        return control;
    }
    private _computeOutlinePropertyPanelSignature(): string | null {
        if (
            !this.outlineEditor.active ||
            (this.outlineEditor.draggingSomething &&
                this.outlineEditor.hasMovedDuringDrag) ||
            this.outlineEditor.hasPendingKeyboardPreviewCommit?.() ||
            (this.outlineEditor.isLiveSidebearingInteractionActive?.() &&
                this.outlineEditor.hasMovedDuringDrag)
        )
            return null;
        const docHandle = getRustDocHandle(
            fontManager.currentFont?.babelfontData
        );
        if (docHandle === null) return null;
        let docRevision: number;
        try {
            docRevision = getRustDocBackend().doc_revision(docHandle);
        } catch {
            return null;
        }
        const oe = this.outlineEditor;
        const pts = oe.selectedPoints;
        const ptsKey =
            pts && pts.length
                ? pts.map((p) => `${p.contourIndex}:${p.nodeIndex}`).join(',')
                : '';
        const compsKey = oe.selectedComponents?.length
            ? oe.selectedComponents.join(',')
            : '';
        const anchorsKey = oe.selectedAnchors?.length
            ? oe.selectedAnchors.join(',')
            : '';
        const guideKey = oe.selectedGuideHandle
            ? `${oe.selectedGuideHandle.scope}:${oe.selectedGuideHandle.index}`
            : '';
        const penPt = oe.selectedPenPoint;
        const penKey = penPt
            ? `${penPt.contourIndex}:${penPt.nodeIndex}:${penPt.t}`
            : '';
        const penPointIdsKey =
            oe.selectedPenPointIds?.size > 0
                ? [...oe.selectedPenPointIds].sort().join(',')
                : '';
        const sbKey = oe.selectedSidebearingHandle ?? '';
        return [
            docHandle,
            docRevision,
            this.getCurrentGlyphName() ?? '',
            oe.selectedDrawingId ?? '',
            oe.isEditingBackgroundDrawing() ? 1 : 0,
            ptsKey,
            compsKey,
            anchorsKey,
            guideKey,
            penKey,
            penPointIdsKey,
            sbKey,
            this.lastUsedStrokeWidth,
            window.patchSyncEngine?.isReadOnly?.() ? 1 : 0
        ].join('|');
    }
    updatePropertyPanel(): void {
        if (!this.propertyPanel) return;
        const nextSignature = this._computeOutlinePropertyPanelSignature();
        if (
            nextSignature !== null &&
            nextSignature === this._lastPropertyPanelSignature &&
            this.propertyPanel.childNodes.length > 0
        ) {
            return;
        }
        this._lastPropertyPanelSignature = nextSignature;
        if (this.tryFastUpdateMetricsPropertyPanelDuringDrag()) {
            return;
        }
        destroyAutoQaTippy();
        const activeInputState = this.getActivePropertyInputState();
        this.propertyPanel.classList.remove(
            'component-properties',
            'text-mode-kerning-panel',
            'glyph-kerning-groups-panel',
            'glyph-kerning-groups-rtl',
            'positioning-panel'
        );
        this.propertyPanel.textContent = '';
        if (!this.outlineEditor.active) {
            this.renderTextModePropertyPanel(activeInputState);
            return;
        }
        this.propertyPanel.classList.remove('hidden');
        if (this.hasExclusiveSelection('anchor')) {
            const currentDrawing = this.getCurrentEditingDrawingModel();
            if (!currentDrawing) return;
            const selectedAnchors =
                this.getSelectedAnchorModels(currentDrawing);
            if (selectedAnchors.length === 0) return;
            const { content, fieldsRow } = this.createPropertyPanelFieldGrid();
            if (selectedAnchors.length === 1) {
                fieldsRow.appendChild(
                    this.createPropertyTextControl({
                        field: 'anchor-name',
                        label: 'Name',
                        labelTitle: 'Anchor name',
                        value: selectedAnchors[0].name || '',
                        className: 'glyph-anchor-property-name',
                        onCommit: (value) =>
                            this.commitAnchorNamePropertyPanelValue(value)
                    })
                );
            }
            const createAnchorPositionControl = (
                field: AnchorPositionField
            ) => {
                const sharedValue = getSharedNumericValue(
                    selectedAnchors.map((anchor) =>
                        field === 'x' ? anchor.x : anchor.y
                    )
                );
                return this.createPropertyNumericControl({
                    field: `anchor-${field}`,
                    value: sharedValue,
                    title:
                        field === 'x'
                            ? 'Anchor position on X axis'
                            : 'Anchor position on Y axis',
                    onCommit: (value) =>
                        this.commitAnchorPositionPropertyPanelValue(
                            field,
                            value
                        ),
                    getFallbackValue: () =>
                        sharedValue ??
                        (field === 'x'
                            ? selectedAnchors[0].x
                            : selectedAnchors[0].y)
                });
            };
            fieldsRow.appendChild(
                this.createPropertyTransformGroup('Position X/Y', [
                    createAnchorPositionControl('x'),
                    createAnchorPositionControl('y')
                ])
            );
            content.appendChild(fieldsRow);
            this.propertyPanel.appendChild(content);
            this.restoreActivePropertyInput(activeInputState);
            return;
        }
        if (this.hasExclusiveSelection('guide')) {
            const guide = this.getSelectedGuideModel();
            if (!guide) return;
            const guideHandle = this.outlineEditor.selectedGuideHandle!;
            const { content, fieldsRow } = this.createPropertyPanelFieldGrid();
            fieldsRow.appendChild(
                this.createPropertyTextControl({
                    field: 'guide-name',
                    label: 'Name',
                    labelTitle: 'Guideline name',
                    value: guide.name || '',
                    className: 'glyph-anchor-property-name',
                    onCommit: (value) =>
                        this.commitGuideNamePropertyPanelValue(value)
                })
            );
            const createGuideNumericControl = (
                field: GuidePositionField,
                label?: string
            ) => {
                const fieldTitle =
                    field === 'x'
                        ? 'Guideline position on X axis'
                        : field === 'y'
                          ? 'Guideline position on Y axis'
                          : 'Guideline angle in degrees';
                const getGuideValue = () =>
                    field === 'angle'
                        ? (guide.pos.angle ?? 0)
                        : guide.pos[field];
                return this.createPropertyNumericControl({
                    field: `guide-${field}`,
                    value: getGuideValue(),
                    title: fieldTitle,
                    label,
                    labelTitle: label ? fieldTitle : undefined,
                    onCommit: (value) =>
                        this.commitGuidePositionPropertyPanelValue(
                            field,
                            value
                        ),
                    getFallbackValue: getGuideValue
                });
            };
            fieldsRow.appendChild(
                this.createPropertyTransformGroup('Position X/Y', [
                    createGuideNumericControl('x'),
                    createGuideNumericControl('y')
                ])
            );
            fieldsRow.appendChild(createGuideNumericControl('angle', 'Angle'));
            fieldsRow.appendChild(
                this.createPropertyCheckboxControl({
                    field: 'guide-global',
                    label: 'Global',
                    labelTitle:
                        'Station-level guideline (shared across glyphs for this station)',
                    checked: guideHandle.scope === 'station',
                    onChange: (checked) => {
                        if (this.outlineEditor.draggingSomething) {
                            this.updatePropertyPanel();
                            return;
                        }
                        this.trackPropertyCommit(
                            this.commitGuideGlobalPropertyPanelValue(checked)
                        );
                    }
                })
            );
            content.appendChild(fieldsRow);
            this.propertyPanel.appendChild(content);
            this.restoreActivePropertyInput(activeInputState);
            return;
        }
        const isComponentOnlySelection =
            this.hasExclusiveSelection('component');
        if (this.hasInspectableSelection() && !isComponentOnlySelection) {
            const placeholder = createCanvasEl(
                'div',
                'glyph-property-panel-placeholder'
            );
            const content = createCanvasEl(
                'div',
                'glyph-component-property-panel-content'
            );
            const currentDrawing = this.getCurrentEditingDrawingModel();
            const selectedPathIndexSet = new Set<number>(
                currentDrawing
                    ? this.outlineEditor.selectedPoints
                          .map((point) => point.contourIndex)
                          .filter((index) =>
                              Boolean(
                                  currentDrawing.shapes?.[index]?.isPath?.()
                              )
                          )
                    : []
            );
            if (
                currentDrawing &&
                this.outlineEditor.selectedPenPoint &&
                currentDrawing.shapes?.[
                    this.outlineEditor.selectedPenPoint.contourIndex
                ]?.isPath?.()
            ) {
                selectedPathIndexSet.add(
                    this.outlineEditor.selectedPenPoint.contourIndex
                );
            }
            if (
                currentDrawing &&
                this.outlineEditor.selectedPenPointIds.size > 0
            ) {
                for (const key of this.outlineEditor.selectedPenPointIds) {
                    const sep = key.indexOf(':');
                    if (sep <= 0) continue;
                    const ci = Number(key.slice(0, sep));
                    if (currentDrawing.shapes?.[ci]?.isPath?.()) {
                        selectedPathIndexSet.add(ci);
                    }
                }
            }
            const selectedPathIndexes = [...selectedPathIndexSet];
            if (
                selectedPathIndexes.length > 0 &&
                currentDrawing &&
                !this.outlineEditor.getCurrentDrawingDataFromStack()
                    ?.isInterpolated
            ) {
                const allSubtracting = selectedPathIndexes.every((index) =>
                    Boolean(
                        currentDrawing.shapes?.[index]?.asPath?.().boolean
                            .isSubtraction
                    )
                );
                content.appendChild(
                    this.createPropertyCheckboxControl({
                        field: 'path-subtraction',
                        label: 'Subtract',
                        labelTitle:
                            'Subtract selected paths from shapes below them',
                        controlTitle:
                            'Subtract selected paths from shapes below them',
                        checked: allSubtracting,
                        onChange: (checked) => {
                            this.outlineEditor.setSelectedPathsSubtraction(
                                checked
                            );
                            this.canvas!.focus();
                        }
                    })
                );
                const allClosed = selectedPathIndexes.every(
                    (index) =>
                        currentDrawing.shapes?.[index]?.asPath?.().closed !==
                        false
                );
                if (
                    shouldShowPathBooleanButtons({
                        selectedPathCount: selectedPathIndexes.length,
                        allSelectedPathsClosed: allClosed,
                        isInterpolated: false
                    })
                ) {
                    const actions = createCanvasEl(
                        'div',
                        'glyph-path-boolean-actions'
                    );
                    for (const operation of PATH_BOOLEAN_OPERATIONS) {
                        const button = createCanvasEl(
                            'button',
                            `glyph-path-boolean-button${operation.fill ? ' is-filled' : ''}`
                        );
                        button.type = 'button';
                        button.dataset.propertyField = `path-boolean-${operation.op}`;
                        button.title = operation.label;
                        button.setAttribute('aria-label', operation.label);
                        button.appendChild(
                            createCanvasEl(
                                'span',
                                'material-symbols-outlined',
                                operation.icon
                            )
                        );
                        button.addEventListener('click', () => {
                            void this.outlineEditor.applySelectedPathBoolean(
                                operation.op
                            );
                            this.canvas?.focus();
                        });
                        actions.appendChild(button);
                    }
                    content.appendChild(actions);
                }
                const selectedPathModels = selectedPathIndexes
                    .map((index) => currentDrawing.shapes?.[index]?.asPath?.())
                    .filter((p): p is NonNullable<typeof p> => Boolean(p));
                if (!isProduction()) {
                    content.appendChild(
                        this.createPathPenPropertyCell(selectedPathIndexes)
                    );
                }
                content.appendChild(
                    this.createPathStrokePropertyCell(
                        selectedPathModels,
                        allClosed
                    )
                );
                const anyStrokedSelected = selectedPathModels.some(
                    (p) => p.stroke.enabled
                );
                if (anyStrokedSelected) {
                    const resolvedPenPoints: Array<{
                        width: number | null;
                        height: number | null;
                        angle: number;
                        position: number | null;
                        progIn: number;
                        progOut: number;
                    } | null> = [];
                    const selPp = this.outlineEditor.selectedPenPoint;
                    if (selPp) {
                        const path =
                            currentDrawing.shapes?.[
                                selPp.contourIndex
                            ]?.asPath?.();
                        const node = path?.nodes?.[selPp.nodeIndex];
                        const match =
                            node?.penPoints.find(
                                (pp: { t: number }) =>
                                    Math.abs(pp.t - selPp.t) < 1e-4
                            ) ?? null;
                        resolvedPenPoints.push(match);
                    } else {
                        for (const { contourIndex, nodeIndex } of this
                            .outlineEditor.selectedPoints) {
                            const path =
                                currentDrawing.shapes?.[
                                    contourIndex
                                ]?.asPath?.();
                            if (!path || !path.stroke.enabled) continue;
                            const anchor =
                                this.outlineEditor.resolveNodePenPointAnchor(
                                    path,
                                    nodeIndex
                                );
                            if (!anchor) continue;
                            const ownerNode =
                                path.nodes?.[anchor.ownerNodeIndex];
                            const match =
                                ownerNode?.penPoints.find(
                                    (pp: { t: number }) =>
                                        Math.abs(pp.t - anchor.t) < 1e-4
                                ) ?? null;
                            resolvedPenPoints.push(match);
                        }
                    }
                    if (resolvedPenPoints.length > 0) {
                        const fallbackW =
                            selectedPathModels.find((p) => p.stroke.enabled)
                                ?.stroke.width ?? this.lastUsedStrokeWidth;
                        content.appendChild(
                            this.createPenPointPropertyCell(
                                resolvedPenPoints,
                                fallbackW
                            )
                        );
                    }
                }
            }
            if (content.childNodes.length === 0) return;
            placeholder.appendChild(content);
            this.propertyPanel.appendChild(placeholder);
            return;
        }
        if (isComponentOnlySelection) {
            const currentDrawing = this.getCurrentEditingDrawingModel();
            if (!currentDrawing) return;
            const selectedComponents =
                this.getSelectedComponentModels(currentDrawing);
            if (selectedComponents.length === 0) return;
            const { content, fieldsRow } = this.createPropertyPanelFieldGrid();
            const translationLocked = !this.canEditSelectedComponentTranslation(
                currentDrawing,
                selectedComponents
            );
            const anchorOverrideOptions =
                this.getAutomaticComponentAnchorOverrideOptions(
                    currentDrawing,
                    selectedComponents
                );
            const labelTooltips: Record<ComponentTransformField, string> = {
                translateX: 'Component translation on X axis',
                translateY: 'Component translation on Y axis',
                rotation: 'Component rotation in degrees',
                scaleX: 'Component scale on X axis',
                scaleY: 'Component scale on Y axis',
                skewX: 'Component skew on X axis in degrees',
                skewY: 'Component skew on Y axis in degrees'
            };
            const createComponentFieldControl = (
                field: ComponentTransformField,
                labelText?: string
            ) => {
                const sharedValue = getSharedNumericValue(
                    selectedComponents.map((component) =>
                        this.getComponentTransformFieldValue(component, field)
                    )
                );
                const isLockedTranslation =
                    translationLocked &&
                    (field === 'translateX' || field === 'translateY');
                return this.createPropertyNumericControl({
                    field: `component-${field}`,
                    value: sharedValue,
                    label: labelText,
                    labelTitle: labelText ? labelTooltips[field] : undefined,
                    disabled: isLockedTranslation,
                    disabledTitle:
                        'Automatic component translation is derived from anchor alignment',
                    onCommit: (value) =>
                        this.commitComponentTransformPropertyPanelValue(
                            field,
                            value
                        ),
                    getFallbackValue: () =>
                        sharedValue ??
                        this.getComponentTransformFieldValue(
                            selectedComponents[0],
                            field
                        )
                });
            };
            if (selectedComponents.length === 1) {
                const component = selectedComponents[0];
                const referenceControl = createCanvasEl(
                    'div',
                    'glyph-component-property-control glyph-component-property-reference'
                );
                const referenceBox = createCanvasEl(
                    'div',
                    'glyph-component-reference-box'
                );
                const referenceName = createCanvasEl(
                    'span',
                    'glyph-component-reference-name',
                    abbreviateGlyphNameMiddle(component.reference)
                );
                referenceName.title = component.reference;
                const replaceButton = createCanvasEl(
                    'button',
                    'glyph-component-reference-replace'
                );
                replaceButton.type = 'button';
                replaceButton.title = 'Replace component reference';
                replaceButton.setAttribute(
                    'aria-label',
                    'Replace component reference'
                );
                replaceButton.innerHTML =
                    '<span class="material-symbols-outlined">swap_horiz</span>';
                replaceButton.addEventListener('click', () =>
                    this.openComponentReferencePicker(currentDrawing, component)
                );
                referenceBox.append(referenceName, replaceButton);
                referenceControl.append(
                    createCanvasEl(
                        'span',
                        'glyph-property-control-label',
                        'Reference'
                    ),
                    referenceBox
                );
                fieldsRow.appendChild(referenceControl);
            }
            const alignmentState =
                this.getComponentAutoAlignmentState(selectedComponents);
            fieldsRow.appendChild(
                this.createPropertyCheckboxControl({
                    field: 'component-auto-alignment',
                    label: 'Auto Align',
                    labelTitle:
                        'Enable automatic component alignment for selected components',
                    className: 'glyph-component-property-auto-align',
                    checked: alignmentState === true,
                    indeterminate: alignmentState === 'mixed',
                    onChange: (checked) => {
                        this.trackPropertyCommit(
                            this.commitComponentAutoAlignmentPropertyPanelValue(
                                checked
                            )
                        );
                        this.canvas!.focus();
                    }
                })
            );
            fieldsRow.appendChild(
                this.createPropertyTransformGroup('Translate X/Y', [
                    createComponentFieldControl('translateX'),
                    createComponentFieldControl('translateY')
                ])
            );
            fieldsRow.appendChild(
                createComponentFieldControl('rotation', 'Rotate')
            );
            fieldsRow.appendChild(
                this.createPropertyTransformGroup('Scale X/Y', [
                    createComponentFieldControl('scaleX'),
                    createComponentFieldControl('scaleY')
                ])
            );
            fieldsRow.appendChild(
                this.createPropertyTransformGroup('Skew X/Y', [
                    createComponentFieldControl('skewX'),
                    createComponentFieldControl('skewY')
                ])
            );
            content.appendChild(fieldsRow);
            if (anchorOverrideOptions.length > 1) {
                const anchorWrapper = createCanvasEl(
                    'div',
                    'glyph-component-property-control'
                );
                const anchorLabel = createCanvasEl(
                    'span',
                    'glyph-property-control-label',
                    'Anchor'
                );
                anchorLabel.title =
                    'Choose which eligible target anchor this automatic component attaches to';
                const anchorSelect = createCanvasEl(
                    'select',
                    'glyph-property-input'
                );
                anchorSelect.dataset.propertyField = 'component-anchor';
                anchorSelect.append(
                    new Option('Automatic', ''),
                    ...anchorOverrideOptions.map(
                        (anchorName) => new Option(anchorName, anchorName)
                    )
                );
                anchorSelect.value = selectedComponents[0].anchor || '';
                anchorSelect.addEventListener('change', () => {
                    this.trackPropertyCommit(
                        this.commitComponentAnchorPropertyPanelValue(
                            anchorSelect.value
                        )
                    );
                });
                anchorWrapper.append(anchorLabel, anchorSelect);
                content.appendChild(anchorWrapper);
            }
            this.propertyPanel.appendChild(content);
            this.restoreActivePropertyInput(activeInputState);
            return;
        }
        if (this.outlineEditor.isEditingBackgroundDrawing()) {
            this.propertyPanel.classList.add('hidden');
            this.propertyPanel.textContent = '';
            return;
        }
        const drawing = this.getCurrentEditingDrawingModel();
        if (!drawing) return;
        const content = createCanvasEl('div', 'glyph-property-panel-content');
        const automaticDrawing = drawing.isAutomaticAlignedDrawing();
        const createControl = (side: 'left' | 'right', shortLabel: string) => {
            const wrapper = createCanvasEl('div', 'glyph-property-control');
            const label = createCanvasEl(
                'span',
                'glyph-property-control-label',
                shortLabel
            );
            label.dataset.kerningSide = side === 'left' ? 'second' : 'first';
            label.title =
                side === 'left' ? 'Left sidebearing' : 'Right sidebearing';
            const input = createCanvasEl('input', 'glyph-property-input');
            input.type = 'text';
            input.dataset.sidebearingSide = side;
            input.dataset.propertyField = `side-${side}`;
            const resolution = drawing.resolveMetricsKey(side);
            const storedMetricsKey =
                (side === 'left'
                    ? drawing.leftMetricsKey || drawing.parent()?.leftMetricsKey
                    : drawing.rightMetricsKey ||
                      drawing.parent()?.rightMetricsKey) || undefined;
            const metricsKey = resolution.input
                ? storedMetricsKey || resolution.input
                : undefined;
            const showAutoPlaceholder = !metricsKey && automaticDrawing;
            const displayedValue = showAutoPlaceholder
                ? ''
                : (metricsKey ??
                  String(side === 'left' ? drawing.lsb : drawing.rsb));
            input.value = displayedValue;
            if (showAutoPlaceholder) input.placeholder = '=+0 or ==+0';
            if (automaticDrawing) {
                input.title =
                    'Automatic drawings only accept =+/- or ==+/- sidebearing adjustments';
            }
            if (resolution.error) input.classList.add('invalid');
            const getResolvedValue = () =>
                resolution.value ??
                (side === 'left' ? drawing.lsb : drawing.rsb);
            this.wirePropertyPanelInput(input, {
                onCommit: (value) => this.commitPropertyPanelValue(side, value),
                skipChangeWhileDragging: false,
                arrow: automaticDrawing
                    ? undefined
                    : {
                          fieldSelector: `side-${side}`,
                          getFallbackValue: getResolvedValue
                      }
            });
            const valueLabel = createCanvasEl(
                'span',
                'glyph-property-value',
                String(
                    resolution.value ??
                        (side === 'left' ? drawing.lsb : drawing.rsb)
                )
            );
            wrapper.append(label, input, valueLabel);
            return wrapper;
        };
        const createWidthDisplay = () => {
            const wrapper = createCanvasEl('div', 'glyph-property-display');
            const label = createCanvasEl(
                'span',
                'glyph-property-control-label',
                'W'
            );
            label.title = 'Advance width';
            wrapper.append(
                label,
                createCanvasEl(
                    'span',
                    'glyph-property-display-value',
                    String(drawing.width)
                )
            );
            return wrapper;
        };
        content.append(
            createControl('left', 'LSB'),
            createWidthDisplay(),
            createControl('right', 'RSB')
        );
        const rawGlyphName = this.getCurrentGlyphName();
        const fontModel = fontManager.currentFont?.fontModel;
        const glyphName = fontModel?.findGlyph?.(rawGlyphName)
            ? rawGlyphName
            : null;
        const glyphNames = glyphName ? [glyphName] : [];
        this.propertyPanel.classList.add('glyph-kerning-groups-panel');
        this.propertyPanel.dataset.metricsDrawingId = drawing.id || '';
        renderKerningGroupWidget(this.propertyPanel, {
            startSide: buildEditViewKerningGroupSide(
                'second',
                glyphNames,
                fontModel?.second_kern_groups,
                false,
                fontModel
            ),
            endSide: buildEditViewKerningGroupSide(
                'first',
                glyphNames,
                fontModel?.first_kern_groups,
                false,
                fontModel
            ),
            center: content,
            onSelectChip: (chip, anchorEl) => {
                if (!glyphName || chip.kind !== 'group') return;
                this.promptAndAddTextModeKerningGroup(
                    chip.pairSide,
                    glyphName,
                    formatKerningGroupKindLabel(chip.pairSide),
                    anchorEl,
                    chip.name
                );
            },
            onInspectChip: (chip, anchorEl) => {
                if (!glyphName || chip.kind !== 'group') return;
                this.promptAndAddTextModeKerningGroup(
                    chip.pairSide,
                    glyphName,
                    formatKerningGroupKindLabel(chip.pairSide),
                    anchorEl,
                    chip.name
                );
            },
            onRemoveChip: (chip) => {
                if (!glyphName) return;
                this.updateTextModeKerningGroupMembership(
                    chip.pairSide,
                    glyphName,
                    chip.name,
                    false
                );
            },
            onAdd: (pairSide, sideGlyphNames, anchorEl) => {
                this.promptAndAddTextModeKerningGroup(
                    pairSide,
                    sideGlyphNames[0] ?? null,
                    formatKerningGroupKindLabel(pairSide),
                    anchorEl
                );
            }
        });
        const autoQaWidget = this.renderCurrentGlyphAutoQaWidget();
        if (autoQaWidget) {
            const kerningShell = this.propertyPanel.querySelector(
                '.glyph-kerning-panel-shell'
            );
            (kerningShell ?? this.propertyPanel).appendChild(autoQaWidget);
        }
        this.restoreActivePropertyInput(activeInputState);
    }
    private tryFastUpdateMetricsPropertyPanelDuringDrag(): boolean {
        if (
            !this.propertyPanel ||
            !this.outlineEditor.active ||
            !this.outlineEditor.draggingSomething ||
            !this.propertyPanel.classList.contains('glyph-kerning-groups-panel')
        ) {
            return false;
        }
        const oe = this.outlineEditor;
        if (
            this.hasExclusiveSelection('anchor') ||
            this.hasExclusiveSelection('guide') ||
            this.hasExclusiveSelection('component') ||
            oe.selectedPoints.length > 0 ||
            oe.selectedPenPoint !== null ||
            (oe.selectedPenPointIds?.size ?? 0) > 0
        ) {
            return false;
        }
        const drawing = this.getCurrentEditingDrawingModel();
        if (
            !drawing ||
            !drawing.id ||
            this.propertyPanel.dataset.metricsDrawingId !== drawing.id
        ) {
            return false;
        }
        const leftInput = this.propertyPanel.querySelector(
            'input[data-property-field="side-left"]'
        ) as HTMLInputElement | null;
        const rightInput = this.propertyPanel.querySelector(
            'input[data-property-field="side-right"]'
        ) as HTMLInputElement | null;
        const widthDisplay = this.propertyPanel.querySelector(
            '.glyph-property-display-value'
        ) as HTMLElement | null;
        if (!leftInput || !rightInput || !widthDisplay) return false;
        const automaticDrawing = drawing.isAutomaticAlignedDrawing();
        const updateSide = (
            side: 'left' | 'right',
            input: HTMLInputElement
        ) => {
            const resolution = drawing.resolveMetricsKey(side);
            const storedMetricsKey =
                (side === 'left'
                    ? drawing.leftMetricsKey || drawing.parent()?.leftMetricsKey
                    : drawing.rightMetricsKey ||
                      drawing.parent()?.rightMetricsKey) || undefined;
            const metricsKey = resolution.input
                ? storedMetricsKey || resolution.input
                : undefined;
            const showAutoPlaceholder = !metricsKey && automaticDrawing;
            const numericValue = side === 'left' ? drawing.lsb : drawing.rsb;
            const displayedValue = showAutoPlaceholder
                ? ''
                : (metricsKey ?? String(numericValue));
            if (document.activeElement !== input) {
                input.value = displayedValue;
            }
            const valueLabel = input.parentElement?.querySelector(
                '.glyph-property-value'
            );
            if (valueLabel) {
                valueLabel.textContent = String(
                    resolution.value ?? numericValue
                );
            }
        };
        updateSide('left', leftInput);
        updateSide('right', rightInput);
        widthDisplay.textContent = String(drawing.width);
        return true;
    }
    private renderTextModePropertyPanel(
        activeInputState: ActivePropertyInputState | null
    ): void {
        if (!this.propertyPanel || !this.textRunEditor) return;
        if (this.contextualPositioning?.renderPanel(this.propertyPanel)) {
            this.restoreActivePropertyInput(activeInputState);
            return;
        }
        this.propertyPanel.classList.remove('hidden');
        this.propertyPanel.classList.add('text-mode-kerning-panel');
        this.propertyPanel.classList.add('glyph-kerning-groups-panel');
        const context = this.getCurrentTextModeKerningContext();
        if (
            context.status === 'no-pair' ||
            context.status === 'bidi-boundary'
        ) {
            const placeholder = createCanvasEl(
                'div',
                'glyph-property-panel-placeholder'
            );
            placeholder.appendChild(
                createCanvasEl('span', 'glyph-property-value', context.message)
            );
            this.propertyPanel.appendChild(placeholder);
            this.appendAddContextButton();
            return;
        }
        this.propertyPanel.classList.toggle(
            'glyph-kerning-groups-rtl',
            context.isRTL
        );
        const toChip = (option: TextModeKerningOperand): KerningGroupChip => ({
            pairSide: option.side,
            kind: option.kind,
            name: option.name,
            key: option.key,
            label: option.label,
            removable: option.removable,
            participates: option.participates,
            compatible: option.compatible,
            active: option.active
        });
        const center = document.createElement('div');
        if (context.status === 'off-station') {
            center.appendChild(
                createCanvasEl('span', 'glyph-property-value', context.message)
            );
        } else {
            const code = createCanvasEl('div', 'glyph-kerning-code');
            const pairLine = createCanvasEl('div', 'glyph-kerning-code-line');
            const valueLine = createCanvasEl('div', 'glyph-kerning-code-line');
            const addCodeToken = (
                parent: HTMLElement,
                text: string,
                className = 'glyph-property-value'
            ) => parent.appendChild(createCanvasEl('span', className, text));
            const pairKey =
                context.selectedFirstKey && context.selectedSecondKey
                    ? `${context.selectedFirstKey}\u0000${context.selectedSecondKey}`
                    : null;
            const draftScopeKey = this.getTextModeKerningDraftScopeKey(
                context.station?.id || null,
                context.isRTL
            );
            const initialValue =
                pairKey &&
                this.textModeKerningDraftPairKey === pairKey &&
                this.textModeKerningDraftScopeKey === draftScopeKey
                    ? this.textModeKerningDraftValue || ''
                    : context.hasSelectedValue && context.selectedValue !== null
                      ? String(context.selectedValue)
                      : '';
            const input = createCanvasEl(
                'input',
                'glyph-property-input glyph-kerning-value-input'
            );
            input.type = 'text';
            input.dataset.propertyField = 'text-mode-kerning-value';
            input.value = initialValue;
            input.placeholder = '0';
            const arrowInputController = new ArrowAdjustableTextInput({
                input,
                getValue: () => {
                    const trimmedValue = input.value.trim();
                    if (isPlainNumericInputValue(trimmedValue))
                        return Number(trimmedValue);
                    return context.selectedValue ?? 0;
                },
                applyValue: async (nextValue) => {
                    input.dataset.skipNextPropertyCommit = 'true';
                    if (pairKey) {
                        this.textModeKerningDraftPairKey = pairKey;
                        this.textModeKerningDraftScopeKey = draftScopeKey;
                        this.textModeKerningDraftValue = String(nextValue);
                    }
                    await this.commitTextModeKerningValue(
                        String(nextValue),
                        context,
                        false
                    );
                },
                findReplacementInput: () =>
                    this.propertyPanel?.querySelector(
                        '.glyph-property-input[data-property-field="text-mode-kerning-value"]'
                    ) as HTMLInputElement | null,
                // The pair write runs its own kerning burst.
                burstScope: false
            });
            input.addEventListener('input', () => {
                if (pairKey) {
                    this.textModeKerningDraftPairKey = pairKey;
                    this.textModeKerningDraftScopeKey = draftScopeKey;
                    this.textModeKerningDraftValue = input.value;
                }
            });
            const commitIfNotSkipped = () => {
                if (input.dataset.skipNextPropertyCommit === 'true') {
                    delete input.dataset.skipNextPropertyCommit;
                    return;
                }
                this.trackPropertyCommit(
                    this.commitTextModeKerningValue(
                        input.value,
                        context,
                        true,
                        { flushImmediately: true }
                    )
                );
            };
            input.addEventListener('change', commitIfNotSkipped);
            input.addEventListener('keydown', (event) => {
                if (this.handlePropertyInputUndoRedo(event)) return;
                if (event.key === 'Enter') {
                    event.preventDefault();
                    input.dataset.skipNextPropertyCommit = 'true';
                    this.trackPropertyCommit(
                        this.commitTextModeKerningValue(
                            input.value,
                            context,
                            true
                        )
                    );
                    input.blur();
                }
            });
            addCodeToken(pairLine, 'pos\u00A0');
            addCodeToken(
                pairLine,
                `${context.selectedFirstLabel || ''}\u00A0`,
                'glyph-property-value glyph-kerning-code-first'
            );
            addCodeToken(
                pairLine,
                `${context.selectedSecondLabel || ''}\u00A0`,
                'glyph-property-value glyph-kerning-code-second'
            );
            if (context.isRTL) {
                addCodeToken(valueLine, '<0\u00A00\u00A0');
                valueLine.appendChild(input);
                addCodeToken(valueLine, '\u00A00>;');
            } else {
                valueLine.appendChild(input);
                addCodeToken(valueLine, ';');
            }
            code.appendChild(pairLine);
            code.appendChild(valueLine);
            input.addEventListener('blur', () => {
                setTimeout(() => {
                    const activeElement =
                        document.activeElement as HTMLElement | null;
                    if (activeElement && this.isTextInputElement(activeElement))
                        return;
                    if (arrowInputController.isApplyingStep) return;
                    commitIfNotSkipped();
                }, 0);
            });
            center.appendChild(code);
        }
        const buildKerningSide = (
            pairSide: 'first' | 'second',
            glyphName: string | null,
            options: typeof context.firstOptions
        ) => {
            const glyphNames = glyphName ? [glyphName] : [];
            const hasGroup = options.some((option) => option.kind === 'group');
            const listSide = kerningGroupListSide(pairSide, context.isRTL);
            const fontModel = fontManager.currentFont?.fontModel;
            const groupMap =
                listSide === 'first'
                    ? fontModel?.first_kern_groups
                    : fontModel?.second_kern_groups;
            const inspection = inspectGlyphKerningGroupStatus(
                fontModel,
                glyphName,
                listSide
            );
            return {
                pairSide,
                title: formatTextModeKerningSideTitle(pairSide, context.isRTL),
                glyphNames,
                missingGlyphNames: hasGroup ? [] : glyphNames,
                hasManualOverride: inspection.isManualOverride,
                chips: options.map((option) => {
                    const chip = toChip(option);
                    if (option.kind === 'group') {
                        const members = Array.isArray(groupMap?.[option.name])
                            ? [...groupMap![option.name]!]
                            : undefined;
                        if (members) chip.members = members;
                        if (inspection.managed) {
                            chip.autoStatus = inspection.status;
                            chip.sourceLabel = inspection.sourceLabel;
                        }
                    }
                    return chip;
                })
            };
        };
        const firstSide = buildKerningSide(
            'first',
            context.firstGlyphName,
            context.firstOptions
        );
        const secondSide = buildKerningSide(
            'second',
            context.secondGlyphName,
            context.secondOptions
        );
        renderKerningGroupWidget(this.propertyPanel, {
            // The columns sit where the glyphs are: in right-to-left text the
            // first glyph is on the right, so its column is too. Either way
            // the left column is a right group (RKG) and the right column a
            // left group (LKG), facing the value between them.
            startSide: context.isRTL ? secondSide : firstSide,
            endSide: context.isRTL ? firstSide : secondSide,
            center,
            isRTL: context.isRTL,
            onSelectChip: (chip) => {
                this.setTextModeKerningSelection(chip.pairSide, chip.key);
            },
            onInspectChip: (chip, anchorEl) => {
                const glyphName =
                    chip.pairSide === 'first'
                        ? context.firstGlyphName
                        : context.secondGlyphName;
                if (!glyphName || chip.kind !== 'group') return;
                this.promptAndAddTextModeKerningGroup(
                    kerningGroupListSide(chip.pairSide, context.isRTL),
                    glyphName,
                    formatKerningGroupKindLabel(chip.pairSide, context.isRTL),
                    anchorEl,
                    chip.name
                );
            },
            // Chips sit on a pair side; the group list they name follows
            // the reading direction (an RTL pair's first glyph shows LKG).
            onRemoveChip: (chip) => {
                const glyphName =
                    chip.pairSide === 'first'
                        ? context.firstGlyphName
                        : context.secondGlyphName;
                if (!glyphName) return;
                this.updateTextModeKerningGroupMembership(
                    kerningGroupListSide(chip.pairSide, context.isRTL),
                    glyphName,
                    chip.name,
                    false
                );
            },
            onAdd: (pairSide, glyphNames, anchorEl) => {
                this.promptAndAddTextModeKerningGroup(
                    kerningGroupListSide(pairSide, context.isRTL),
                    glyphNames[0] ?? null,
                    formatKerningGroupKindLabel(pairSide, context.isRTL),
                    anchorEl
                );
            }
        });
        this.appendAddContextButton();
        this.restoreActivePropertyInput(activeInputState);
    }
    private appendAddContextButton(): void {
        if (!this.contextualPositioning) return;
        const button = createAddContextButton(this.contextualPositioning);
        if (button) this.propertyPanel?.appendChild(button);
    }
    getSortedDrawings(
        drawings: any[] | undefined = this.fontData?.layers
    ): any[] {
        if (!this.fontData || !drawings || drawings.length === 0) return [];
        // Get sorted drawings by station order.
        // Within one station, keep default drawings first, then free drawings.
        const sortedDrawings = [...drawings].sort((a, b) => {
            const stationIndexA = this.fontData.masters.findIndex(
                (m: any) => m.id === a._station
            );
            const stationIndexB = this.fontData.masters.findIndex(
                (m: any) => m.id === b._station
            );
            const posA =
                stationIndexA === -1
                    ? this.fontData.masters.length
                    : stationIndexA;
            const posB =
                stationIndexB === -1
                    ? this.fontData.masters.length
                    : stationIndexB;
            if (posA !== posB) return posA - posB;
            // Within same station: default drawings (no location) before free drawings
            const isBraceA = !!a.location && Object.keys(a.location).length > 0;
            const isBraceB = !!b.location && Object.keys(b.location).length > 0;
            if (isBraceA !== isBraceB) return isBraceA ? 1 : -1;
            if (isBraceA && isBraceB) {
                const axesOrder =
                    (fontManager.currentFont?.fontModel as any)?.axesOrder ||
                    Object.keys({
                        ...(a.location || {}),
                        ...(b.location || {})
                    }).sort();
                return compareLocationMaps(
                    a.location || {},
                    b.location || {},
                    axesOrder
                );
            }
            return 0;
        });
        return sortedDrawings;
    }
    doubleClickOnGlyph(index: number): void {
        if (
            this.outlineEditor.active &&
            index === this.textRunEditor!.selectedGlyphIndex
        )
            return;
        void this.textRunEditor!.selectGlyphByIndex(index);
    }
    frameCurrentGlyph(margin: number | null = null): void {
        // Pan and zoom to show the current glyph with margin around it
        // Delegates to ViewportManager.frameGlyph
        if (
            !this.outlineEditor.active ||
            this.textRunEditor!.selectedGlyphIndex < 0
        )
            return;
        const bounds = this.outlineEditor.calculateGlyphBoundingBox();
        if (!bounds) return;
        const rect = this.getCanvasContentFrame();
        const frameMargin =
            margin === null ? this.getCmdZeroFrameMargin(rect) : margin;
        // Get glyph position in text run
        const glyphPosition = this.textRunEditor!._getGlyphPosition(
            this.textRunEditor!.selectedGlyphIndex
        );
        let transformedBounds = bounds;
        if (this.outlineEditor.isEditingComponent()) {
            const mapped = transformBoundsWithAffine(
                bounds,
                this.outlineEditor.getAccumulatedTransform()
            );
            transformedBounds = {
                ...mapped,
                width: mapped.maxX - mapped.minX,
                height: mapped.maxY - mapped.minY
            };
        }
        // Delegate to ViewportManager
        this.viewportManager!.frameGlyph(
            transformedBounds,
            glyphPosition,
            rect,
            this.render.bind(this),
            frameMargin
        );
    }
    getCmdZeroViewportTarget(
        margin: number | null = null
    ): { scale: number; panX: number; panY: number } | null {
        if (
            !this.outlineEditor.active ||
            this.textRunEditor!.selectedGlyphIndex < 0 ||
            !this.viewportManager ||
            !this.canvas
        )
            return null;
        const rootDrawingData = this.outlineEditor.drawingData;
        if (!rootDrawingData) return null;
        // Always frame the root glyph (Cmd+0 behavior), even when editing nested components.
        const bounds = Drawing.calculateBoundingBox(
            rootDrawingData,
            true,
            undefined,
            undefined,
            undefined,
            { coordinatesInRealSpace: true }
        );
        if (!bounds) return null;
        const rect = this.getCanvasContentFrame();
        const glyphPosition = this.textRunEditor!._getGlyphPosition(
            this.textRunEditor!.selectedGlyphIndex
        );
        const effectiveMargin =
            margin === null ? this.getCmdZeroFrameMargin(rect) : margin;
        const fontSpaceMinX =
            glyphPosition.xPosition + glyphPosition.xOffset + bounds.minX;
        const fontSpaceMaxX =
            glyphPosition.xPosition + glyphPosition.xOffset + bounds.maxX;
        const fontSpaceMinY = glyphPosition.yOffset + bounds.minY;
        const fontSpaceMaxY = glyphPosition.yOffset + bounds.maxY;
        const fontSpaceCenterX = (fontSpaceMinX + fontSpaceMaxX) / 2;
        const fontSpaceCenterY = (fontSpaceMinY + fontSpaceMaxY) / 2;
        const scaleX = (rect.width - effectiveMargin * 2) / bounds.width;
        const scaleY = (rect.height - effectiveMargin * 2) / bounds.height;
        const targetScale = Math.min(scaleX, scaleY);
        const clampedScale = Math.max(
            0.01,
            Math.min(
                APP_SETTINGS.OUTLINE_EDITOR.MAX_ZOOM_FOR_CMD_ZERO,
                Number.isFinite(targetScale) ? targetScale : 0.01
            )
        );
        const targetPanX =
            viewportFrameCenterX(rect) - fontSpaceCenterX * clampedScale;
        const targetPanY =
            viewportFrameCenterY(rect) - -fontSpaceCenterY * clampedScale;
        return {
            scale: clampedScale,
            panX: targetPanX,
            panY: targetPanY
        };
    }
    getCmdZeroFrameMargin(frame: ViewportFrame): number {
        const settings = APP_SETTINGS.OUTLINE_EDITOR;
        return Math.max(
            settings.CMD_ZERO_FRAME_MARGIN,
            Math.min(frame.width, frame.height) * 0.12
        );
    }
    getLineOverviewViewportTarget(): {
        scale: number;
        panX: number;
        panY: number;
    } | null {
        if (!this.viewportManager || !this.textRunEditor) return null;
        const rect = this.getCanvasContentFrame();
        if (rect.width <= 0 || rect.height <= 0) return null;
        const scale = APP_SETTINGS.OUTLINE_EDITOR.CMD_ZERO_LINE_SCALE;
        const band = this.getTextModeVerticalMetricsBand();
        const lineCenterY = (band.lowest + band.highest) / 2;
        let lockX = this.textRunEditor.cursorX;
        if (
            this.outlineEditor.active &&
            this.textRunEditor.selectedGlyphIndex >= 0
        ) {
            const position = this.textRunEditor._getGlyphPosition(
                this.textRunEditor.selectedGlyphIndex
            );
            lockX = position.xPosition + position.xOffset;
        }
        const currentScreenX = this.viewportManager.fontToScreenCoordinates(
            lockX,
            lineCenterY
        ).x;
        return {
            scale,
            panX: currentScreenX - lockX * scale,
            panY: viewportFrameCenterY(rect) + lineCenterY * scale
        };
    }
    private viewportMatchesCmdZeroStage1(): boolean {
        if (this.cmdZeroStage1Pending) return true;
        const target = this.cmdZeroStage1Target;
        const viewport = this.viewportManager;
        if (!target || !viewport) return false;
        return (
            Math.abs(viewport.scale - target.scale) < 0.0005 &&
            Math.abs(viewport.panX - target.panX) < 1 &&
            Math.abs(viewport.panY - target.panY) < 1
        );
    }
    private clearCmdZeroStage1(): void {
        this.cmdZeroStage1Target = null;
        this.cmdZeroStage1Pending = false;
    }
    private applyCmdZeroViewportTarget(
        target: { scale: number; panX: number; panY: number },
        rememberAsStage1: boolean
    ): void {
        this.cmdZeroStage1Target = rememberAsStage1 ? target : null;
        this.cmdZeroStage1Pending = rememberAsStage1;
        this.viewportManager!.animateZoomAndPan(
            target.scale,
            target.panX,
            target.panY,
            this.render.bind(this),
            rememberAsStage1
                ? () => {
                      this.cmdZeroStage1Pending = false;
                  }
                : undefined
        );
    }
    handleCmdZeroFit(): void {
        const inEditMode =
            !!this.outlineEditor.active &&
            (this.textRunEditor?.selectedGlyphIndex ?? -1) >= 0;
        if (this.viewportMatchesCmdZeroStage1()) {
            if (inEditMode) {
                const lineTarget = this.getLineOverviewViewportTarget();
                if (lineTarget)
                    this.applyCmdZeroViewportTarget(lineTarget, false);
                return;
            }
            this.cmdZeroStage1Target = null;
            this.cmdZeroStage1Pending = false;
            this.fitViewportToCurrentText(undefined, {
                min: APP_SETTINGS.OUTLINE_EDITOR.CMD_ZERO_TEXT_FIT_MIN,
                max: APP_SETTINGS.OUTLINE_EDITOR.CMD_ZERO_TEXT_FIT_MAX
            });
            return;
        }
        if (inEditMode) {
            const frameTarget = this.getCmdZeroViewportTarget();
            if (frameTarget) this.applyCmdZeroViewportTarget(frameTarget, true);
            return;
        }
        const lineTarget = this.getLineOverviewViewportTarget();
        if (lineTarget) this.applyCmdZeroViewportTarget(lineTarget, true);
    }
    async updatePropertiesUI(options?: {
        skipAutoSelectMatchingDrawing?: boolean;
    }): Promise<void> {
        if (!this.propertiesSection) return;
        const state = this.getPropertiesUiState();
        // Coalesce overlapping calls so updates that arrive mid-run are not dropped
        if (state.kind === 'updating') {
            const nextSkip = Boolean(options?.skipAutoSelectMatchingDrawing);
            const prev = state.pending;
            state.pending = {
                skipAutoSelectMatchingDrawing: prev
                    ? prev.skipAutoSelectMatchingDrawing && nextSkip
                    : nextSkip
            };
            console.log(
                '[GlyphCanvas] updatePropertiesUI already in progress, coalescing'
            );
            editorHealth.notePropertiesUpdateSkipped();
            return;
        }
        const myGeneration = state.generation;
        this._propertiesUiState = {
            kind: 'updating',
            generation: myGeneration,
            pending: null
        };
        const isStale = (): boolean =>
            this.getPropertiesUiState().generation !== myGeneration;
        editorHealth.notePropertiesUpdateStarted();
        try {
            // Check if propertiesSection is still in the DOM
            if (!this.propertiesSection.parentElement) {
                const leftSidebar = document.getElementById(
                    'glyph-properties-sidebar'
                );
                if (leftSidebar) {
                    this.propertiesSection.innerHTML = '';
                    leftSidebar.appendChild(this.propertiesSection);
                } else return;
            }
            // Update editor title bar with glyph name
            this.outlineEditor.updateEditorTitleBar();
            const nextContent = document.createElement('div');
            // Show unified station/drawing list for both text and edit modes
            if (!this.outlineEditor.active) {
                // Text mode
                await this.displayStationsList(nextContent);
                if (isStale()) return;
                this.contextualPositioning?.appendSidebar(nextContent);
                this.propertiesSection.replaceChildren(
                    ...Array.from(nextContent.childNodes)
                );
                return;
            }
            // Edit mode
            if (
                this.textRunEditor!.selectedGlyphIndex >= 0 &&
                this.textRunEditor!.selectedGlyphIndex <
                    this.textRunEditor!.shapedGlyphs.length
            ) {
                await this.displayStationsList(nextContent, false); // Build off-DOM first; select after mount
                if (isStale()) return;
            } else {
                // No glyph selected
                nextContent.appendChild(
                    createCanvasEl(
                        'div',
                        'editor-empty-message',
                        'No glyph selected'
                    )
                );
            }
            this.propertiesSection.replaceChildren(
                ...Array.from(nextContent.childNodes)
            );
            if (
                this.outlineEditor.active &&
                this.textRunEditor!.selectedGlyphIndex >= 0 &&
                this.textRunEditor!.selectedGlyphIndex <
                    this.textRunEditor!.shapedGlyphs.length
            ) {
                if (options?.skipAutoSelectMatchingDrawing) {
                    this.outlineEditor.updateDrawingSelection();
                    if (!this.outlineEditor.isInteractiveEditActive())
                        this.updatePropertyPanel();
                    return;
                }
                if (isOutlineEditorInteractiveEditActive(this.outlineEditor)) {
                    console.log(
                        '[DRAG-DEBUG] Skipping autoSelectMatchingDrawing from updatePropertiesUI during interactive edit'
                    );
                    return;
                }
                await this.outlineEditor.autoSelectMatchingDrawing({
                    skipRender: true
                });
                if (isStale()) return;
                if (
                    this.outlineEditor.active &&
                    this.textRunEditor!.selectedGlyphIndex >= 0
                ) {
                    this.render();
                    this.outlineEditor.performHitDetection(null);
                }
            }
        } finally {
            const current = this.getPropertiesUiState();
            if (current.generation === myGeneration) {
                const pending =
                    current.kind === 'updating' ? current.pending : null;
                this._propertiesUiState = {
                    kind: 'idle',
                    generation: myGeneration
                };
                editorHealth.notePropertiesUpdateFinished();
                if (pending) {
                    void this.updatePropertiesUI(pending);
                }
            }
        }
    }
    onTextChange(): void {
        // shapeText() already updated glyphNameBuffer from current editing-font shaping.
        // Cancel any pending deferred full compile — typing is still active
        if (this.textInputFullCompileTimer) {
            clearTimeout(this.textInputFullCompileTimer);
            this.textInputFullCompileTimer = null;
        }
        // Compile as soon as every committed change has reached the worker:
        // an edit that triggers a text change (adding or deleting glyphs)
        // forwards its packets one after another, and compiling between them
        // would see a half-applied font. With nothing pending this waits for
        // no more than a microtask. Only the newest text change compiles.
        const generation = ++this.textChangeCompileGeneration;
        const compileForText = () => {
            if (generation !== this.textChangeCompileGeneration) return;
            this.compileEditingFontForText();
        };
        void getCommittedChangeRefreshPromise().then(
            compileForText,
            compileForText
        );
    }
    private compileEditingFontForText(): void {
        if (!fontManager || !fontManager.currentFont) return;
        const textBuffer = this.textRunEditor!.textBuffer;
        if (
            !fontManager.needsEditingCompileForText(textBuffer) &&
            Array.isArray(this.textRunEditor!.shapedGlyphs) &&
            this.textRunEditor!.shapedGlyphs.length > 0
        )
            return;
        const subsetGlyphs = fontManager.deriveSubsetGlyphsFromText(textBuffer);
        // Mark as text-input so the pipeline skips the full JSON transfer and
        // compiles the updated subset from the cached worker font.
        fontManager.setEditingCompileContext('text-input', null);
        // compileEditingFont runs one compile at a time and, while one is
        // running, only the newest request after it, so fast typing never
        // queues a backlog.
        fontManager
            .compileEditingFont(
                textBuffer,
                [],
                subsetGlyphs.length > 0 ? subsetGlyphs : undefined
            )
            .then(() => {
                // Schedule a deferred full compile after typing settles
                this.scheduleTextInputFullCompile();
            })
            .catch((error: any) => {
                console.error('Failed to recompile editing font:', error);
            });
    }
    /**
     * Schedule a deferred full compile (with features/kerning) after typing stops.
     * Resets on each call, so rapid typing only triggers one full compile.
     */
    scheduleTextInputFullCompile(): void {
        if (this.textInputFullCompileTimer)
            clearTimeout(this.textInputFullCompileTimer);
        this.textInputFullCompileTimer = setTimeout(() => {
            this.textInputFullCompileTimer = null;
            if (
                this._liveKerningPreview.kind !== 'idle' ||
                this.textModeKerningHandleDrag !== null ||
                this.outlineEditor?.draggingSomething
            )
                return;
            if (
                fontManager &&
                fontManager.isReady() &&
                fontManager.lastCompilationMode !== 'full' &&
                this.fontUsesSmartComponents()
            ) {
                fontManager.clearEditingCompileContext();
                fontManager.currentFont?.requestRecompileWithoutDataChange();
                window.autoCompileManager.checkAndSchedule();
            }
        }, 500);
    }
    private fontUsesSmartComponents(): boolean {
        const glyphs = fontManager?.currentFont?.fontModel?.glyphs;
        if (!Array.isArray(glyphs)) return false;
        for (let i = 0; i < glyphs.length; i++) {
            const drawings = glyphs[i]?.drawings;
            if (!Array.isArray(drawings)) continue;
            for (let j = 0; j < drawings.length; j++) {
                const components = drawings[j]?.components;
                if (!Array.isArray(components)) continue;
                for (let k = 0; k < components.length; k++) {
                    const loc = components[k]?.location;
                    if (loc && Object.keys(loc).length > 0) return true;
                }
            }
        }
        return false;
    }
    /**
     * Zoom so the given printer-point size matches on-screen em height.
     * Locks the same caret/glyph focus point as Cmd/Ctrl +/−.
     */
    setScaleTowardFocus(targetScale: number): void {
        if (!this.viewportManager) return;
        const clamped = Math.min(
            MAX_VIEWPORT_SCALE,
            Math.max(MIN_VIEWPORT_SCALE, targetScale)
        );
        const currentScale = this.viewportManager.scale;
        if (!Number.isFinite(clamped) || clamped === currentScale) return;
        this.clearCmdZeroStage1();
        const rect = this.getCanvasContentFrame();
        const fontPos = this.getKeyboardResizeContentAnchorFontPosition();
        let centerX = viewportFrameCenterX(rect);
        let centerY = viewportFrameCenterY(rect);
        let lockFontPoint = false;
        if (fontPos) {
            const screenPoint = this.viewportManager.fontToScreenCoordinates(
                fontPos.x,
                fontPos.y
            );
            centerX = screenPoint.x;
            centerY = screenPoint.y;
            lockFontPoint = true;
        }
        const zoomFactor = clamped / currentScale;
        this.viewportManager.zoom(zoomFactor, centerX, centerY);
        if (lockFontPoint && fontPos) {
            applyFontPointScreenLock(
                this.viewportManager,
                { x: centerX, y: centerY },
                fontPos.x,
                fontPos.y,
                { lockY: true }
            );
        }
        this.render();
    }
    startKeyboardZoom(zoomIn: boolean): void {
        // Don't start a new animation if one is already in progress
        if (this.zoomAnimation.active) return;
        this.clearCmdZeroStage1();
        const settings = APP_SETTINGS.OUTLINE_EDITOR;
        const zoomFactor = zoomIn
            ? settings.ZOOM_KEYBOARD_FACTOR
            : 1 / settings.ZOOM_KEYBOARD_FACTOR;
        const rect = this.getCanvasContentFrame();
        const fontPos = this.getKeyboardResizeContentAnchorFontPosition();
        let centerX = viewportFrameCenterX(rect);
        let centerY = viewportFrameCenterY(rect);
        let lockFontPoint = false;
        if (fontPos && this.viewportManager) {
            const screenPoint = this.viewportManager.fontToScreenCoordinates(
                fontPos.x,
                fontPos.y
            );
            centerX = screenPoint.x;
            centerY = screenPoint.y;
            lockFontPoint = true;
        }
        this.zoomAnimation.active = true;
        this.zoomAnimation.currentFrame = 0;
        this.zoomAnimation.totalFrames = 10;
        this.zoomAnimation.startScale = this.viewportManager!.scale;
        this.zoomAnimation.endScale = this.viewportManager!.scale * zoomFactor;
        this.zoomAnimation.centerX = centerX;
        this.zoomAnimation.centerY = centerY;
        this.zoomAnimation.fontX = fontPos?.x ?? 0;
        this.zoomAnimation.fontY = fontPos?.y ?? 0;
        this.zoomAnimation.lockFontPoint = lockFontPoint;
        this.animateKeyboardZoom();
    }
    animateKeyboardZoom(): void {
        if (!this.zoomAnimation.active) return;
        this.zoomAnimation.currentFrame++;
        const progress =
            this.zoomAnimation.currentFrame / this.zoomAnimation.totalFrames;
        const easedProgress =
            progress < 0.5
                ? 2 * progress * progress
                : 1 - Math.pow(-2 * progress + 2, 2) / 2;
        const currentScale =
            this.zoomAnimation.startScale +
            (this.zoomAnimation.endScale - this.zoomAnimation.startScale) *
                easedProgress;
        const zoomFactor = currentScale / this.viewportManager!.scale;
        const screen = {
            x: this.zoomAnimation.centerX,
            y: this.zoomAnimation.centerY
        };
        this.viewportManager!.zoom(zoomFactor, screen.x, screen.y);
        if (this.zoomAnimation.lockFontPoint) {
            applyFontPointScreenLock(
                this.viewportManager!,
                screen,
                this.zoomAnimation.fontX,
                this.zoomAnimation.fontY,
                { lockY: true }
            );
        }
        this.render();
        if (this.zoomAnimation.currentFrame < this.zoomAnimation.totalFrames)
            requestAnimationFrame(() => this.animateKeyboardZoom());
        else this.zoomAnimation.active = false;
    }
    render(): void {
        this.contextualPositioning?.syncPreview();
        if (this.shouldDeferCanvasPaint()) {
            this.hasDeferredRenderRequest = true;
            const deferReason = this.renderSuppressed
                ? 'renderSuppressed'
                : 'pendingIdleViewLock';
            timelineMark(
                this.renderSuppressed
                    ? 'canvas.render.deferredSuppressed'
                    : 'canvas.render.deferredIdleViewLock'
            );
            recordLiveTextDiagnostic(
                'canvas.render.deferred',
                this.textRunEditor,
                {
                    reason: deferReason,
                    ...this.buildRenderDiagnosticViewportState()
                }
            );
            return;
        }
        this.hasDeferredRenderRequest = false;
        this.hasPendingCommittedRepaint = false;
        this.renderGeneration += 1;
        if (this.pendingCanvasBackingStoreSync) this.syncCanvasBackingStore();
        this.featureChangeAnimator?.applyViewportAnchor(this.viewportManager);
        // Update glyph_stack label if it exists (development mode only, not in test mode)
        if (window.isDevelopment?.() && !window.isTestMode?.()) {
            // If we don't have a reference, try to find it in the DOM (in case it was created asynchronously)
            if (!this.glyphStackLabel) {
                this.glyphStackLabel = this.propertiesSection?.querySelector(
                    '.glyph-stack-debug'
                ) as HTMLElement | null;
            }
            if (this.glyphStackLabel) {
                this.glyphStackLabel.textContent = `Stack: ${this.outlineEditor.glyphStack || '(none)'}`;
            }
        }
        this.renderer!.render();
        this.previewSplit?.render();
        const renderVerticalMetrics =
            this.outlineEditor.renderVerticalMetrics ?? {};
        const renderVerticalMetricEntries = Object.entries(
            renderVerticalMetrics
        );
        const lastRenderState =
            ((window as any).__glyphCanvasRenderState as
                { sequence?: number } | undefined) ?? undefined;
        const nextRenderState = {
            sequence: (lastRenderState?.sequence ?? 0) + 1,
            mode: this.outlineEditor.active ? 'edit' : 'text',
            selectedGlyphIndex: this.textRunEditor?.selectedGlyphIndex ?? -1,
            selectedDrawingId: this.outlineEditor.selectedDrawingId ?? null,
            glyphStack: this.outlineEditor.glyphStack || '',
            hasDrawingData: Boolean(this.outlineEditor.drawingData),
            isInterpolated: Boolean(
                this.outlineEditor.drawingData?.isInterpolated
            ),
            isPreviewMode: this.outlineEditor.isPreviewMode,
            hasRenderVerticalMetrics: renderVerticalMetricEntries.length > 0,
            renderVerticalMetricCount: renderVerticalMetricEntries.length,
            renderVerticalMetrics
        };
        (window as any).__glyphCanvasRenderState = nextRenderState;
        recordLiveTextDiagnostic('canvas.render', this.textRunEditor, {
            render: nextRenderState,
            ...this.buildRenderDiagnosticViewportState()
        });
        window.dispatchEvent(
            new CustomEvent('glyphCanvasRendered', {
                detail: nextRenderState
            })
        );
    }
    private buildRenderDiagnosticViewportState() {
        return {
            viewport: {
                panX: this.viewportManager?.panX ?? null,
                panY: this.viewportManager?.panY ?? null,
                scale: this.viewportManager?.scale ?? null
            },
            pendingIdleViewLock: this.hasPendingIdleViewLock(),
            idleViewLockUsesBbox: this.idleViewLockUsesBbox,
            idleViewLockUsesRightEdge: this.idleViewLockUsesRightEdge,
            renderSuppressed: this.renderSuppressed
        };
    }
    requestRepaintAfterCompile(options?: { immediate?: boolean }): void {
        this.hasDeferredRenderRequest = true;
        timelineMark('canvas.compileRepaint.requested');
        recordLiveTextDiagnostic(
            'canvas.compileRepaint.requested',
            this.textRunEditor
        );
        let attempts = 0;
        const maxAttempts = 180;
        const tryRepaint = () => {
            if (!this.hasDeferredRenderRequest) return;
            if (this.shouldDeferCanvasPaint()) {
                attempts += 1;
                timelineMark(
                    this.renderSuppressed
                        ? 'canvas.compileRepaint.waitingForUnsuppress'
                        : 'canvas.compileRepaint.waitingForIdleViewLock'
                );
                if (attempts >= maxAttempts) {
                    timelineMark('canvas.compileRepaint.timeout');
                    this.releaseDeferredPaintAfterFailedCompile();
                    this.render();
                    return;
                }
                requestAnimationFrame(tryRepaint);
                return;
            }
            timelineMark('canvas.compileRepaint.executingRender');
            recordLiveTextDiagnostic(
                'canvas.compileRepaint.executingRender',
                this.textRunEditor
            );
            this.render();
            if (
                this.outlineEditor.active &&
                !this.outlineEditor.draggingSomething
            )
                this.outlineEditor.performHitDetection(null);
            timelineMark('canvas.compileRepaint.completed');
        };
        if (options?.immediate && !this.shouldDeferCanvasPaint()) {
            tryRepaint();
            return;
        }
        requestAnimationFrame(tryRepaint);
    }
    destroy(): void {
        this.listenerAbortController.abort();
        if (this._fontModelSyncRafId !== null) {
            cancelAnimationFrame(this._fontModelSyncRafId);
            this._fontModelSyncRafId = null;
        }
        document.removeEventListener(
            'mousemove',
            this.boundTextSelectionMouseMove
        );
        document.removeEventListener('mouseup', this.boundTextSelectionMouseUp);
        this.featureChangeAnimator?.cancel();
        window.removeEventListener(
            'drawingFingerprintChanged',
            this.handleDrawingFingerprintChanged
        );
        window.removeEventListener('fontModelSync', this.handleFontModelSync);
        window.removeEventListener(
            'editorPreviewAreaChanged',
            this.handlePreviewAreaChanged
        );
        window.removeEventListener(
            QA_CORPUS_READY_EVENT,
            this.handleQaCorpusReady
        );
        window.removeEventListener(
            PATH_FILL_OPACITY_CHANGED_EVENT,
            this.handlePathFillOpacityChanged
        );
        window.removeEventListener(
            'previewSplitChanged',
            this.handlePreviewSplitChanged
        );
        window.removeEventListener(
            'glyphCanvasViewportChanged',
            this.handleGlyphCanvasViewportChanged
        );
        this.contextualPositioning?.destroy();
        this.contextualPositioning = null;
        this.editorTabs?.reset();
        this.editorTabs = null;
        (this.renderer as { destroy?: () => void } | null)?.destroy?.();
        this.endTextModeKerningHandleDrag();
        this.endParagraphWidthHandleDrag();
        this.pointerMoves.cancel();
        this.textModeKerningWrites.cancel();
        this.cancelLiveKerningPreview();
        void window.patchSyncEngine?.flushPendingCloudSends?.();
        // Clear any pending blur timeout
        if (this.blurTimeoutId) {
            clearTimeout(this.blurTimeoutId);
            this.blurTimeoutId = null;
        }
        // Disconnect resize observer
        if (this.resizeObserver) {
            this.resizeObserver.disconnect();
            this.resizeObserver = null;
        }
        if (this.propertyPanelClassObserver) {
            this.propertyPanelClassObserver.disconnect();
            this.propertyPanelClassObserver = null;
        }
        // Clean up HarfBuzz resources
        this.textRunEditor!.destroyHarfbuzz();
        // Remove canvas
        document.body.classList.remove(
            'has-full-window-glyph-canvas',
            'preview-mode-chrome',
            'preview-area-small',
            'preview-area-medium',
            'preview-area-full'
        );
        document.documentElement.style.removeProperty(
            '--preview-chrome-opacity'
        );
        this.previewSplit?.destroy();
        this.previewSplit = null;
        if (this.canvas && this.canvas.parentNode)
            this.canvas.parentNode.removeChild(this.canvas);
        if (this.propertyPanel && this.propertyPanel.parentNode)
            this.propertyPanel.parentNode.removeChild(this.propertyPanel);
        if (this.primarySlot && this.primarySlot.parentNode)
            this.primarySlot.parentNode.removeChild(this.primarySlot);
    }
    // ==================== Cursor Methods ====================
    onFocus(): void {
        // Cancel any pending blur timeout to prevent flicker
        if (this.blurTimeoutId) {
            clearTimeout(this.blurTimeoutId);
            this.blurTimeoutId = null;
        }
        this.isFocused = true;
        this.cursorVisible = true;
        // Don't render on focus change if in preview mode (no cursor visible)
        if (!this.outlineEditor.isPreviewMode) this.render();
    }
    onBlur(): void {
        // Delay blur to prevent cursor flicker when clicking sidebar elements
        // Focus is typically restored within a few ms, so 100ms is plenty
        this.blurTimeoutId = setTimeout(() => {
            this.blurTimeoutId = null;
            this.isFocused = false;
            // Don't render on blur if in preview mode (no cursor visible)
            if (!this.outlineEditor.isPreviewMode) this.render();
        }, 100);
    }
    onKeyDown(e: KeyboardEvent): void {
        if (this.mouseUpFinalization) {
            e.preventDefault();
            const finalization = this.mouseUpFinalization;
            void finalization.then(() => {
                if (this.mouseUpFinalization !== null) return;
                this.onKeyDown(e);
            });
            return;
        }
        // Handle Cmd+Plus/Minus for zoom in/out
        if (
            (e.metaKey || e.ctrlKey) &&
            (e.key === '=' || e.key === '+' || e.key === '-')
        ) {
            e.preventDefault();
            const zoomIn = e.key === '=' || e.key === '+';
            this.startKeyboardZoom(zoomIn);
            return;
        }
        // Handle Cmd+Up/Down to cycle through stations in text mode
        if (
            (e.metaKey || e.ctrlKey) &&
            !this.outlineEditor.active &&
            (e.key === 'ArrowUp' || e.key === 'ArrowDown')
        ) {
            e.preventDefault();
            this.cycleStations(e.key === 'ArrowUp');
            return;
        }
        if (this.contextualPositioning?.onKeyDown(e)) return;
        if (
            !this.outlineEditor.active &&
            e.altKey &&
            (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
        ) {
            e.preventDefault();
            const magnitude =
                e.metaKey || e.ctrlKey ? 100 : e.shiftKey ? 10 : 1;
            const delta = e.key === 'ArrowLeft' ? -magnitude : magnitude;
            void this.nudgeTextModeKerningValue(delta);
            return;
        }
        // Handle arrow keys and spacebar in outline editor.
        // onKeyDown is async and not awaited: tool shortcuts such as T may
        // exit edit mode synchronously before the first await yields, so
        // remember whether we started in edit mode for this keystroke.
        const wasInEditMode = this.outlineEditor.active;
        this.outlineEditor.onKeyDown(e);
        // Handle Cmd+Enter to enter glyph edit mode at cursor position (text editing mode only)
        if (
            (e.metaKey || e.ctrlKey) &&
            e.key === 'Enter' &&
            !this.outlineEditor.active
        ) {
            e.preventDefault();
            this.enterGlyphEditModeAtCursor();
            return;
        }
        // Handle cursor navigation and text editing
        // Note: Escape key is handled globally in constructor for better focus handling
        // Cmd+0 / Ctrl+0 — two-stage zoom-to-fit
        if ((e.metaKey || e.ctrlKey) && e.key === '0') {
            e.preventDefault();
            this.handleCmdZeroFit();
            return;
        }
        // In glyph edit mode: only prevent default for keys we handle
        // Let browser shortcuts (Cmd+R, Cmd+T, Cmd+W, etc.) pass through
        if (this.outlineEditor.active) {
            // Only prevent default for non-modifier keys and arrow keys that we handle
            if (!e.metaKey && !e.ctrlKey) e.preventDefault();
            return;
        }
        // Edit-mode shortcuts (e.g. T → text) preventDefault and exit before
        // the async outline handler resumes; do not also insert that key.
        if (wasInEditMode && e.defaultPrevented) return;
        // Text run selection and editing shortcuts
        this.textRunEditor!.handleKeyDown(e);
    }
    getClickedCursorPosition(
        e: MouseEvent,
        options: {
            ignoreVerticalBounds?: boolean;
        } = {}
    ): number | null {
        // Convert click position to cursor position
        const rect = this.canvas!.getBoundingClientRect();
        const mouseX = e.clientX - rect.left;
        const mouseY = e.clientY - rect.top;
        // Transform to glyph space
        const { x: glyphX, y: glyphY } =
            this.viewportManager!.getFontSpaceCoordinates(mouseX, mouseY);
        // Vertical band gates caret placement / selection start. Drag updates
        // may ignore it so the selection can keep growing when the pointer
        // leaves the line. Horizontal position is unbounded: far left/right
        // snaps to the run ends.
        if (
            !options.ignoreVerticalBounds &&
            !this.isFontYInTextInteractionBand(glyphY)
        )
            return null;
        return this.textRunEditor!.getGlyphIndexAtClick(glyphX, glyphY);
    }
    private isFontYInTextInteractionBand(glyphY: number): boolean {
        const textRun = this.textRunEditor;
        const lineCount = textRun?.getLineCount?.() ?? 1;
        const usedLineHeight = textRun?.getUsedLineHeight?.() ?? 0;
        for (let i = 0; i < Math.max(1, lineCount); i++) {
            const baseline = lineBaselineY(i, usedLineHeight);
            if (
                glyphY <= baseline + TEXT_INTERACTION_Y_MAX &&
                glyphY >= baseline + TEXT_INTERACTION_Y_MIN
            )
                return true;
        }
        return false;
    }
    /**
     * True when the pointer (or given canvas-local coords) sits in the text
     * interaction band used for caret / selection / I-beam cursor.
     */
    private isPointerInTextInteractionBand(
        canvasX: number = this.mouseX,
        canvasY: number = this.mouseY
    ): boolean {
        if (!this.viewportManager) return false;
        const { y: glyphY } = this.viewportManager.getFontSpaceCoordinates(
            canvasX,
            canvasY
        );
        return this.isFontYInTextInteractionBand(glyphY);
    }
    private boundTextSelectionMouseMove = (e: MouseEvent): void => {
        this.updateTextSelectionDrag(e);
    };
    private boundTextSelectionMouseUp = (_e: MouseEvent): void => {
        this.endTextSelectionDrag();
        this.updateCursorStyle();
        this.render();
    };
    private startTextSelectionDrag(
        position: number,
        extendExisting: boolean
    ): void {
        this.isSelectingText = true;
        this.textRunEditor!.beginMouseSelection(position, extendExisting);
        document.addEventListener(
            'mousemove',
            this.boundTextSelectionMouseMove
        );
        document.addEventListener('mouseup', this.boundTextSelectionMouseUp);
    }
    private updateTextSelectionDrag(e: MouseEvent): void {
        if (!this.isSelectingText || !this.textRunEditor) return;
        const position = this.getClickedCursorPosition(e, {
            ignoreVerticalBounds: true
        });
        if (position === null) return;
        this.textRunEditor.extendMouseSelection(position);
        this.canvas!.style.cursor = 'text';
        this.render();
    }
    private endTextSelectionDrag(): void {
        if (!this.isSelectingText) return;
        this.isSelectingText = false;
        document.removeEventListener(
            'mousemove',
            this.boundTextSelectionMouseMove
        );
        document.removeEventListener('mouseup', this.boundTextSelectionMouseUp);
        this.textRunEditor?.finishMouseSelection();
    }
    isCursorVisible(
        leftMargin: number = CURSOR_VIEW_MARGIN,
        rightMargin: number = CURSOR_VIEW_MARGIN,
        topMargin: number = CURSOR_VIEW_MARGIN,
        bottomMargin: number = CURSOR_VIEW_MARGIN
    ): boolean {
        const rect = this.getCanvasContentFrame();
        const screen = this.viewportManager!.fontToScreenCoordinates(
            this.textRunEditor!.cursorX,
            this.textRunEditor!.cursorY || 0
        );
        return (
            screen.x >= rect.left + leftMargin &&
            screen.x <= viewportFrameRight(rect) - rightMargin &&
            screen.y >= rect.top + topMargin &&
            screen.y <= viewportFrameBottom(rect) - bottomMargin
        );
    }
    /**
     * Combined advance of up to `count` shaped glyphs immediately on one
     * visual side of the caret.
     */
    getGlyphAdvancesAdjacentToCursor(
        side: 'left' | 'right',
        count: number
    ): number {
        const editor = this.textRunEditor;
        if (!editor?.clusterMap?.length || !editor.shapedGlyphs?.length)
            return 0;
        const spans: { x: number; width: number }[] = [];
        for (const cluster of editor.clusterMap as TextRunClusterInfo[]) {
            let glyphX = cluster.x;
            for (let i = 0; i < cluster.glyphCount; i++) {
                const glyph = editor.shapedGlyphs[cluster.glyphIndex + i];
                const width = glyph?.ax || 0;
                spans.push({ x: glyphX, width });
                glyphX += width;
            }
        }
        const cursorX = editor.cursorX;
        const epsilon = 0.5;
        const adjacent =
            side === 'left'
                ? spans.filter(
                      (span) => span.x + span.width <= cursorX + epsilon
                  )
                : spans.filter((span) => span.x >= cursorX - epsilon);
        adjacent.sort((a, b) => a.x - b.x);
        const picked =
            side === 'left' ? adjacent.slice(-count) : adjacent.slice(0, count);
        return picked.reduce((sum, span) => sum + span.width, 0);
    }
    panToCursor(fromBackspace: boolean = false): boolean {
        // Pan viewport to show cursor with smooth animation
        // Never pan to cursor in edit mode — the cursor position tracks the
        // selected glyph's text-run position and has no relation to what the
        // user is focusing on during outline editing. Spurious pans happen when
        // shapeText dispatches cursormoved after a compile completes post-edit.
        if (this.outlineEditor.active) return false;
        const rect = this.getCanvasContentFrame();
        const scale = this.viewportManager!.scale;
        let leftMargin = CURSOR_VIEW_MARGIN;
        let rightMargin = CURSOR_VIEW_MARGIN;
        if (fromBackspace) {
            const maxSafe = rect.width * BACKSPACE_SAFE_VIEWPORT_FRACTION;
            leftMargin = Math.max(
                CURSOR_VIEW_MARGIN,
                Math.min(
                    this.getGlyphAdvancesAdjacentToCursor(
                        'left',
                        BACKSPACE_PRECEDING_GLYPH_COUNT
                    ) * scale,
                    maxSafe
                )
            );
            rightMargin = Math.max(
                CURSOR_VIEW_MARGIN,
                Math.min(
                    this.getGlyphAdvancesAdjacentToCursor(
                        'right',
                        BACKSPACE_PRECEDING_GLYPH_COUNT
                    ) * scale,
                    maxSafe
                )
            );
        }
        if (this.isCursorVisible(leftMargin, rightMargin)) return false;
        const screen = this.viewportManager!.fontToScreenCoordinates(
            this.textRunEditor!.cursorX,
            this.textRunEditor!.cursorY || 0
        );
        const topMargin = CURSOR_VIEW_MARGIN;
        const bottomMargin = CURSOR_VIEW_MARGIN;
        let targetPanX = this.viewportManager!.panX;
        let targetPanY = this.viewportManager!.panY;
        if (screen.x < rect.left + leftMargin)
            targetPanX += rect.left + leftMargin - screen.x;
        else if (screen.x > viewportFrameRight(rect) - rightMargin)
            targetPanX += viewportFrameRight(rect) - rightMargin - screen.x;
        if (screen.y < rect.top + topMargin)
            targetPanY += rect.top + topMargin - screen.y;
        else if (screen.y > viewportFrameBottom(rect) - bottomMargin)
            targetPanY += viewportFrameBottom(rect) - bottomMargin - screen.y;
        this.viewportManager!.animatePan(
            targetPanX,
            targetPanY,
            this.render.bind(this)
        );
        return true;
    }
    /**
     * Center the text-mode caret (horizontally at `cursorX`, vertically at the
     * midpoint of the caret line's metrics band) inside the visible editing
     * content frame synchronously so pasted text stays in view at any zoom.
     */
    centerCursorInViewport(options?: { skipRender?: boolean }): boolean {
        if (
            this.outlineEditor.active ||
            !this.viewportManager ||
            !this.textRunEditor
        ) {
            return false;
        }
        this.viewportManager.cancelAnimation();
        const rect = this.getCanvasContentFrame();
        const scale = this.viewportManager.scale;
        const band = this.getTextModeVerticalMetricsBand();
        const cursorFontX = this.textRunEditor.cursorX;
        const cursorFontY =
            (this.textRunEditor.cursorY || 0) +
            (band.highest + band.lowest) / 2;
        const targetCenterX = rect.left + rect.width / 2;
        const targetCenterY = rect.top + rect.height / 2;
        this.viewportManager.panX = targetCenterX - scale * cursorFontX;
        this.viewportManager.panY = targetCenterY + scale * cursorFontY;
        if (isStartupStateReady()) {
            this.editorTabs?.onUserViewportChanged();
        }
        if (!options?.skipRender) {
            this.render();
        }
        return true;
    }
    /**
     * Font-space lock point for text-mode cursor auto-pan and OT feature
     * clips. Edit-mode feature clips use the selected glyph origin (not
     * outline bbox center — that is drawing-switch / interpolation).
     */
    private getViewportAnchorFontPosition(): { x: number; y: number } {
        const textRun = this.textRunEditor;
        if (
            this.outlineEditor.active &&
            textRun &&
            textRun.selectedGlyphIndex >= 0
        ) {
            const position = textRun._getGlyphPosition(
                textRun.selectedGlyphIndex
            );
            return {
                x: position.xPosition + position.xOffset,
                y: position.yOffset
            };
        }
        return { x: textRun?.cursorX ?? 0, y: 0 };
    }
    private cancelFeatureChangeAnimation(): void {
        if (!this.featureChangeAnimator?.isActive()) return;
        this.featureChangeAnimator.applyViewportAnchor(this.viewportManager, 1);
        this.featureChangeAnimator.cancel();
    }
    captureTextModeAutoPanAnchor(): void {
        if (!this.textRunEditor || !this.viewportManager) {
            this.textModeAutoPanAnchorScreen = null;
            return;
        }
        this.textModeAutoPanAnchorScreen =
            this.viewportManager.fontToScreenCoordinates(
                this.textRunEditor.cursorX,
                0
            );
    }
    applyTextModeAutoPanAdjustment(): void {
        if (
            !this.textModeAutoPanAnchorScreen ||
            !this.textRunEditor ||
            !this.viewportManager
        )
            return;
        applyFontPointScreenLock(
            this.viewportManager,
            this.textModeAutoPanAnchorScreen,
            this.textRunEditor.cursorX,
            0
        );
    }
    /** Visual font-space X of a cluster's first glyph (advance pen + dx). */
    private getTextModeClusterVisualFontX(cluster: TextRunClusterInfo): number {
        const glyph =
            this.textRunEditor?.shapedGlyphs?.[cluster.glyphIndex] ?? null;
        return cluster.x + (glyph?.dx || 0);
    }
    captureTextModeKerningPanAnchor(): void {
        const context = this.getCurrentTextModeKerningContext();
        if (
            !this.viewportManager ||
            context.status !== 'ready' ||
            !context.firstCluster
        ) {
            this.textModeKerningPanAnchor = null;
            return;
        }
        const fontX = this.getTextModeClusterVisualFontX(context.firstCluster);
        this.textModeKerningPanAnchor = {
            screenX: this.viewportManager.fontToScreenCoordinates(fontX, 0).x,
            clusterStart: context.firstCluster.start
        };
    }
    applyTextModeKerningPanAdjustment(): void {
        const anchor = this.textModeKerningPanAnchor;
        if (!anchor || !this.viewportManager) return;
        const cluster = (
            this.textRunEditor?.clusterMap as TextRunClusterInfo[] | undefined
        )?.find((entry) => entry.start === anchor.clusterStart);
        if (!cluster) return;
        applyFontPointScreenLock(
            this.viewportManager,
            { x: anchor.screenX, y: 0 },
            this.getTextModeClusterVisualFontX(cluster),
            0
        );
    }
    clearTextModeKerningPanAnchor(): void {
        this.textModeKerningPanAnchor = null;
    }
    /**
     * Frame the current text run (or the caret when the buffer is empty).
     * Used after startup URL restore and for Cmd+0 in text mode.
     */
    fitViewportToCurrentText(
        onComplete?: () => void,
        scaleLimits?: { min: number; max: number }
    ): number | undefined {
        if (!this.canvas || !this.viewportManager || !this.textRunEditor) {
            onComplete?.();
            return;
        }
        const rect = this.getCanvasContentFrame();
        if (rect.width <= 0 || rect.height <= 0) {
            onComplete?.();
            return;
        }
        const band = this.getTextModeVerticalMetricsBand();
        const extraLines = Math.max(
            0,
            (this.textRunEditor.getLineCount?.() ?? 1) - 1
        );
        const usedLineHeight = this.textRunEditor.getUsedLineHeight?.() ?? 0;
        const verticalBounds = {
            minY: band.lowest - extraLines * usedLineHeight,
            maxY: band.highest
        };
        const glyphs = this.textRunEditor.shapedGlyphs;
        if (glyphs && glyphs.length > 0) {
            return this.viewportManager.zoomToFitText(
                glyphs,
                rect,
                this.render.bind(this),
                null,
                onComplete,
                verticalBounds,
                scaleLimits
            );
        }
        return this.viewportManager.zoomToFitCursor(
            this.textRunEditor.cursorX || 0,
            rect,
            this.render.bind(this),
            verticalBounds,
            null,
            onComplete,
            scaleLimits
        );
    }
    /**
     * After URL/state restore has applied the real text buffer, zoom to fit
     * that rendered run. Empty text centers the caret instead.
     */
    applyInitialViewportFit(): Promise<void> {
        return new Promise((resolve) => {
            let settled = false;
            const finish = () => {
                if (settled) return;
                settled = true;
                const snapshot = this.snapshotCurrentViewport();
                if (snapshot) this.lastStableViewportSnapshot = snapshot;
                resolve();
            };
            this.textRunEditor?.updateCursorVisualPosition();
            const zoom = this.fitViewportToCurrentText(finish);
            if (zoom === undefined) finish();
        });
    }
    resetZoomAndPosition(): void {
        this.fitViewportToCurrentText();
    }
    toGlyphLocal(x: number, y: number): { glyphX: number; glyphY: number } {
        return this.viewportManager!.getGlyphLocalCoordinates(
            x,
            y,
            this.textRunEditor!.shapedGlyphs,
            this.textRunEditor!.selectedGlyphIndex
        );
    }
}

function initCanvas() {
    const editorContent = document.querySelector('#view-editor .view-content');
    if (editorContent) {
        // Create main container with flexbox layout
        const mainContainer = document.createElement('div');
        mainContainer.style.display = 'flex';
        mainContainer.style.width = '100%';
        mainContainer.style.height = '100%';
        mainContainer.style.overflow = 'hidden';
        // Create left sidebar for glyph properties
        const leftSidebar = createCanvasEl(
            'div',
            'view-sidebar view-sidebar-left'
        );
        leftSidebar.id = 'glyph-properties-sidebar';
        // Create right sidebar for axes
        const rightSidebar = createCanvasEl(
            'div',
            'view-sidebar view-sidebar-right'
        );
        rightSidebar.id = 'glyph-editor-sidebar';
        const rightSidebarScrollContent = document.createElement('div');
        rightSidebarScrollContent.id = 'glyph-editor-scroll-content';
        rightSidebar.appendChild(rightSidebarScrollContent);
        // Create canvas container
        const canvasContainer = document.createElement('div');
        canvasContainer.id = 'glyph-canvas-container';
        canvasContainer.style.flex = '1';
        canvasContainer.style.height = '100%';
        canvasContainer.style.position = 'relative';
        // Assemble layout (left sidebar, canvas, right sidebar)
        mainContainer.append(leftSidebar, canvasContainer, rightSidebar);
        editorContent.appendChild(mainContainer);
        const responsiveEditorView = document.getElementById('view-editor');
        if (responsiveEditorView)
            attachTopRowSidebarInterpolation(responsiveEditorView);
        // Initialize canvas
        window.glyphCanvas = new GlyphCanvas('glyph-canvas-container');
        // Create glyph properties container (initially empty)
        const propertiesSection = document.createElement('div');
        propertiesSection.id = 'glyph-properties-section';
        leftSidebar.appendChild(propertiesSection);
        // Text layout controls in the Editor title bar (left of tools)
        textLayoutControls.createSection();
        // Create variable axes container (initially empty)
        const axesSection = window.glyphCanvas.axesManager!.createAxesSection();
        rightSidebarScrollContent.appendChild(axesSection);
        // Create OpenType features container (initially empty)
        const featuresSection =
            window.glyphCanvas.featuresManager!.createFeaturesSection();
        rightSidebarScrollContent.appendChild(featuresSection);
        // Store reference to sidebars for later updates
        window.glyphCanvas.leftSidebar = leftSidebar;
        window.glyphCanvas.propertiesSection = propertiesSection;
        window.glyphCanvas.rightSidebar = rightSidebar;
        window.glyphCanvas.axesSection = axesSection;
        // Observe when the editor view gains/loses focus (via 'focused' class)
        // CSS handles sidebar background color changes based on .view.focused
        const editorView = document.querySelector('#view-editor');
        if (editorView) {
            const observer = new MutationObserver((mutations) => {
                mutations.forEach((mutation) => {
                    if (
                        mutation.type === 'attributes' &&
                        mutation.attributeName === 'class'
                    ) {
                        // Render when focused class changes
                        window.glyphCanvas.render();
                    }
                });
            });
            observer.observe(editorView, {
                attributes: true,
                attributeFilter: ['class']
            });
        }
        // Listen for font compilation events
        setupFontLoadingListener();
        // Set up editor shortcuts modal
        setupEditorShortcutsModal();
        console.log('Glyph canvas initialized');
    } else setTimeout(initCanvas, 100);
}

if (typeof document !== 'undefined' && document.addEventListener) {
    const startInitCanvas = () => {
        initCanvas();
    };
    if (document.readyState === 'loading')
        document.addEventListener('DOMContentLoaded', startInitCanvas);
    else startInitCanvas();
}

window.addEventListener(
    'fontOpenLifecycle',
    syncLatestOpenSessionIdFromLifecycle
);
window.addEventListener('fontReady', syncLatestOpenSessionId);

// Event handlers stored to prevent duplicate listeners
let editingFontCompiledHandler: ((e: Event) => void) | null = null;
let fontCompiledHandler: ((e: Event) => void) | null = null;
let editingFontApplyQueue: Promise<void> = Promise.resolve();
let latestAppliedEditingRevision: number = -1;
let pendingDeferredFeaturesUiRaf = false;
let pendingDeferredPropertiesUiRaf = false;

function scheduleDeferredFeaturesUiUpdate(): void {
    if (pendingDeferredFeaturesUiRaf) return;
    pendingDeferredFeaturesUiRaf = true;
    requestAnimationFrame(() => {
        setTimeout(() => {
            pendingDeferredFeaturesUiRaf = false;
            void window.glyphCanvas?.featuresManager?.updateFeaturesUI?.();
        }, 0);
    });
}

let pendingDeferredPropertiesUiDrawingContentOnly = false;

function isGlyphLocalCompileDetail(
    detail:
        | { editType?: string | null; changeSource?: string | null }
        | null
        | undefined
): boolean {
    const editType = detail?.editType ?? '';
    const changeSource = detail?.changeSource ?? '';
    return (
        editType === 'outline' ||
        editType === 'anchor' ||
        editType === 'sidebearing' ||
        editType === 'kerning-value' ||
        changeSource.startsWith('mouse-drag-') ||
        changeSource.startsWith('keyboard-')
    );
}

function isDrawingContentOnlyCompileDetail(
    detail:
        | { editType?: string | null; changeSource?: string | null }
        | null
        | undefined
): boolean {
    const editType = detail?.editType ?? '';
    const changeSource = detail?.changeSource ?? '';
    if (
        editType === 'kerning-value' ||
        changeSource === 'keyboard-kerning-value'
    )
        return false;
    return (
        editType === 'anchor' ||
        editType === 'sidebearing' ||
        changeSource.startsWith('mouse-drag-') ||
        changeSource.startsWith('keyboard-')
    );
}

function scheduleDeferredPropertiesUiUpdate(options?: {
    isDrawingContentOnly?: boolean;
}): void {
    const isDrawingContentOnly = options?.isDrawingContentOnly === true;
    if (pendingDeferredPropertiesUiRaf) {
        if (!isDrawingContentOnly)
            pendingDeferredPropertiesUiDrawingContentOnly = false;
        return;
    }
    pendingDeferredPropertiesUiRaf = true;
    pendingDeferredPropertiesUiDrawingContentOnly = isDrawingContentOnly;
    requestAnimationFrame(() => {
        setTimeout(() => {
            const lightweight = pendingDeferredPropertiesUiDrawingContentOnly;
            pendingDeferredPropertiesUiRaf = false;
            pendingDeferredPropertiesUiDrawingContentOnly = false;
            const currentGc = window.glyphCanvas;
            if (!currentGc) return;
            const oe = currentGc.outlineEditor;
            if (
                lightweight &&
                oe?.active &&
                oe.selectedDrawingId &&
                oe.drawingData
            ) {
                currentGc.updatePropertyPanel();
                return;
            }
            const skipAutoSelectMatchingDrawing = Boolean(
                isOutlineEditorInteractiveEditActive(oe) ||
                (oe?.active &&
                    oe.selectedDrawingId &&
                    oe.drawingData &&
                    oe.findMatchingDrawingForActiveEdit?.()?.id ===
                        oe.selectedDrawingId)
            );
            void currentGc.updatePropertiesUI({
                skipAutoSelectMatchingDrawing
            });
        }, 0);
    });
}

function arrayBufferFromOwnedBytes(bytes: Uint8Array): ArrayBuffer {
    if (bytes.buffer instanceof ArrayBuffer) return bytes.buffer;
    return bytes.slice().buffer;
}

function clearStuckIdleViewLock(): void {
    window.glyphCanvas?.releaseDeferredPaintAfterFailedCompile?.();
}

// Set up listener for compiled fonts
function setupFontLoadingListener() {
    console.log('🔧 Setting up font loading listeners...');
    pendingDeferredFeaturesUiRaf = false;
    pendingDeferredPropertiesUiRaf = false;
    pendingDeferredPropertiesUiDrawingContentOnly = false;
    // Remove any existing listeners to prevent duplicates
    if (editingFontCompiledHandler) {
        window.removeEventListener(
            'editingFontCompiled',
            editingFontCompiledHandler
        );
    }
    if (fontCompiledHandler)
        window.removeEventListener('fontCompiled', fontCompiledHandler);
    // Listen for editing font compiled by font manager (primary)
    editingFontCompiledHandler = async (e: Event) => {
        const detail = (e as CustomEvent).detail;
        let deferredCommittedSidebearingRender = false;
        let deferredIdleViewLock = false;
        timelineMark('canvas.editingFontCompiled.received');
        editingFontApplyQueue = editingFontApplyQueue
            .then(async () => {
                const currentFontPath = window.fontManager?.currentFont?.path;
                if (
                    typeof detail?.fontPath === 'string' &&
                    typeof currentFontPath === 'string' &&
                    detail.fontPath !== currentFontPath
                ) {
                    timelineMark(
                        'canvas.editingFontCompiled.skippedMismatchedFontPath'
                    );
                    clearStuckIdleViewLock();
                    return;
                }
                const incomingRevision = Number(detail?.fontRevisionKey);
                const latestRequestedRevision = Number(
                    window.fontManager?.currentFont?.compileRequestVersion
                );
                const isLivePreview =
                    detail?.dataFreshnessMode === 'live-drag-worker-preview';
                // A kerning-only result is newer than what is shown (the
                // out-of-order check below still guards that), so it renders
                // even when a later kerning tick is already queued.
                const isKerningProgress =
                    detail?.compilationMode === 'kerning-only';
                if (
                    !isLivePreview &&
                    !isKerningProgress &&
                    Number.isFinite(incomingRevision) &&
                    Number.isFinite(latestRequestedRevision) &&
                    incomingRevision < latestRequestedRevision
                ) {
                    // PM-27: A newer compile is already in flight and owns
                    // the idle view lock; do not clear it prematurely.
                    timelineMark(
                        'canvas.editingFontCompiled.skippedSupersededRevision'
                    );
                    return;
                }
                if (
                    Number.isFinite(incomingRevision) &&
                    incomingRevision < latestAppliedEditingRevision
                ) {
                    // PM-27: Do not clear idle view lock on out-of-order result.
                    timelineMark(
                        'canvas.editingFontCompiled.skippedOutOfOrderRevision'
                    );
                    return;
                }
                if (window.glyphCanvas && detail && detail.fontBytes) {
                    const isDragActive = !!detail.dragActive;
                    const compilationMode = detail.compilationMode || 'full';
                    const fontBytesArray = adoptTransferredUint8Array(
                        detail.fontBytes
                    );
                    const gc = window.glyphCanvas;
                    const isSidebearingSession =
                        isLivePreview &&
                        gc.outlineEditor.isLiveSidebearingInteractionActive();
                    deferredCommittedSidebearingRender =
                        !isLivePreview &&
                        !gc.hasPendingIdleViewLock() &&
                        gc.outlineEditor.hasPendingSidebearingBboxCenterAnchor();
                    deferredIdleViewLock =
                        !isLivePreview && gc.hasPendingIdleViewLock();
                    const swapCompiledFontBytes = (
                        bytes: Uint8Array,
                        swapOptions?: {
                            skipRebuildNameToGid?: boolean;
                            dirtyGlyphNames?: Iterable<string> | null;
                        }
                    ) => {
                        gc.fontBytes = bytes;
                        gc.axesManager!.fontBytes = bytes;
                        gc.textRunEditor!.swapFontBlob(bytes, swapOptions);
                    };
                    const recordAppliedRevision = (revision: number) => {
                        if (Number.isFinite(revision))
                            latestAppliedEditingRevision = revision;
                    };
                    // Live outline previews skip reshaping: the preview font
                    // omits features/kerning for speed, so a reshape would
                    // jump the canvas wherever kerning precedes the active
                    // glyphs. Local preview-backed outline/component/anchor
                    // commits now stamp editType null and compile as full, so
                    // they do not take this incomplete authoritative path.
                    // Remote/inferred outline-only packets may still reshape
                    // here; that path must not become the local commit contract.
                    if (compilationMode === 'outline-only') {
                        const liveDirtyGlyphNames = isLivePreview
                            ? (gc.outlineEditor.getLiveDragPreviewGlyphNames?.() ??
                              null)
                            : null;
                        swapCompiledFontBytes(fontBytesArray, {
                            skipRebuildNameToGid: true,
                            dirtyGlyphNames: liveDirtyGlyphNames
                        });
                        const didReshapeOutlineOnly =
                            detail?.dataFreshnessMode ===
                            'authoritative-worker-yjs';
                        if (didReshapeOutlineOnly) {
                            gc.textRunEditor!.shapeText(true);
                            timelineMark(
                                'canvas.editingFontCompiled.outlineOnlyCommittedShaped'
                            );
                        }
                        timelineMark(
                            isLivePreview
                                ? isSidebearingSession
                                    ? 'canvas.editingFontCompiled.outlineOnlySwappedSidebearing'
                                    : 'canvas.editingFontCompiled.outlineOnlySwappedLive'
                                : 'canvas.editingFontCompiled.outlineOnlySwapped'
                        );
                        recordAppliedRevision(incomingRevision);
                        if (isSidebearingSession) {
                            // Keep live-patched advances; do not reshape or
                            // race the interaction frame with an independent
                            // compile repaint. Present immediately on blob swap
                            // (no extra rAF hop) so outlines, advances, and pan
                            // update in one atomic frame.
                            gc.outlineEditor.reapplyLastLiveSidebearingAdvances();
                            gc.outlineEditor.reapplyPendingSidebearingBboxCenterAnchor();
                            gc.outlineEditor.scheduleSidebearingOwnedRepaint({
                                immediate: true,
                                incomingRevision: incomingRevision ?? undefined
                            });
                        } else {
                            if (deferredIdleViewLock && didReshapeOutlineOnly)
                                gc.consumeIdleViewLockAfterReshape();
                            if (isLivePreview) {
                                // Apply deferred cascading outline advance
                                // deltas atomically right after swapFontBlob
                                // and before painting, scoped to incomingRevision
                                // so a lagging preview never steals deltas queued
                                // for a newer in-flight revision.
                                gc.outlineEditor.applyPendingLiveOutlineAdvanceSync(
                                    Number.isFinite(incomingRevision)
                                        ? incomingRevision
                                        : undefined
                                );
                            } else
                                gc.outlineEditor.clearPendingLiveOutlineAdvanceSync();
                            gc.requestRepaintAfterCompile({
                                immediate:
                                    isLivePreview ||
                                    !gc.shouldDeferCanvasPaint()
                            });
                            if (isLivePreview)
                                gc.outlineEditor.markLiveOutlinePreviewPresented(
                                    incomingRevision ?? undefined
                                );
                        }
                        return;
                    }
                    // Anchor-only compilation — swap blob + reshape for GPOS mark positions
                    if (compilationMode === 'anchor-only') {
                        swapCompiledFontBytes(fontBytesArray, {
                            skipRebuildNameToGid: true
                        });
                        gc.textRunEditor!.shapeText(true);
                        timelineMark(
                            'canvas.editingFontCompiled.anchorOnlySwapped'
                        );
                        recordAppliedRevision(incomingRevision);
                        if (deferredIdleViewLock)
                            gc.consumeIdleViewLockAfterReshape();
                        gc.requestRepaintAfterCompile({
                            immediate:
                                isLivePreview || !gc.shouldDeferCanvasPaint()
                        });
                        if (isLivePreview)
                            gc.outlineEditor.markLiveAnchorPreviewPresented(
                                incomingRevision ?? undefined
                            );
                        return;
                    }
                    if (compilationMode === 'kerning-only') {
                        if (!deferredIdleViewLock)
                            gc.captureTextModeKerningPanAnchor();
                        gc.textRunEditor!.setShapingFontBlob(fontBytesArray);
                        gc.textRunEditor!.shapeText(true);
                        if (deferredIdleViewLock)
                            gc.consumeIdleViewLockAfterReshape();
                        else {
                            gc.applyTextModeKerningPanAdjustment();
                            gc.clearTextModeKerningPanAnchor();
                        }
                        timelineMark(
                            'canvas.editingFontCompiled.kerningOnlyShaped'
                        );
                        recordAppliedRevision(incomingRevision);
                        gc.markLiveKerningPreviewPresented();
                        gc.requestRepaintAfterCompile({
                            immediate: true
                        });
                        gc.drainCoalescedLiveKerningPreview();
                        return;
                    }
                    // Fast path for text-input compiles: swap HarfBuzz blob,
                    // shape once, and paint immediately without blocking on
                    // sidebar DOM rebuilds (axes/stations never change on typing;
                    // features UI updates asynchronously after paint).
                    const forceShapeWithAnchors = (
                        consumeIdleViewLock: boolean
                    ) => {
                        const spanId = timelineSpanStart(
                            'canvas.editingFontCompiled.forceShapeText'
                        );
                        if (
                            gc.pendingTextModeKerningCursorAnchor &&
                            !deferredIdleViewLock
                        )
                            gc.captureTextModeKerningPanAnchor();
                        gc.textRunEditor!.shapeText(true);
                        let didCenterPasteCursor = false;
                        if (gc.textRunEditor!.pendingCenterCursorAfterCompile) {
                            gc.textRunEditor!.pendingCenterCursorAfterCompile = false;
                            gc.textRunEditor!.pendingPanToCursorAfterCompile = false;
                            didCenterPasteCursor = gc.centerCursorInViewport({
                                skipRender: true
                            });
                        } else if (
                            gc.textRunEditor!.pendingPanToCursorAfterCompile
                        ) {
                            gc.textRunEditor!.pendingPanToCursorAfterCompile = false;
                            gc.panToCursor();
                        }
                        if (deferredIdleViewLock) {
                            if (!didCenterPasteCursor) {
                                gc.reapplyIdleViewLock();
                            }
                            if (consumeIdleViewLock)
                                gc.consumeIdleViewLockAfterReshape();
                            gc.pendingTextModeKerningCursorAnchor = false;
                        } else if (gc.pendingTextModeKerningCursorAnchor) {
                            if (!didCenterPasteCursor) {
                                gc.applyTextModeKerningPanAdjustment();
                            }
                            gc.clearTextModeKerningPanAnchor();
                            gc.pendingTextModeKerningCursorAnchor = false;
                        }
                        timelineSpanEnd(spanId);
                        recordAppliedRevision(incomingRevision);
                    };
                    if (
                        compilationMode === 'text-input' &&
                        gc.initialFontLoaded &&
                        !deferredCommittedSidebearingRender
                    ) {
                        const setFontSpanId = timelineSpanStart(
                            'canvas.editingFontCompiled.setFont'
                        );
                        swapCompiledFontBytes(fontBytesArray);
                        gc.outlineEditor.clearPendingLiveOutlineAdvanceSync();
                        gc.renderer?.clearDecomposedPlaceholderCache?.();
                        timelineSpanEnd(setFontSpanId);
                        forceShapeWithAnchors(true);
                        gc.requestRepaintAfterCompile({
                            immediate: !gc.shouldDeferCanvasPaint()
                        });
                        gc.renderSuppressed = false;
                        if (gc.featuresManager) {
                            gc.featuresManager.editingFontBytes =
                                detail.fontBytes;
                            const rawIncSubsetKey =
                                typeof detail?.subsetKey === 'string'
                                    ? detail.subsetKey
                                    : Array.isArray(detail?.subsetGlyphs)
                                      ? detail.subsetGlyphs.join('\u001f')
                                      : null;
                            const incSubsetKey =
                                rawIncSubsetKey !== null
                                    ? `${typeof detail?.sparseTopologyVersion === 'number' ? detail.sparseTopologyVersion : ''}\0${rawIncSubsetKey}`
                                    : null;
                            const incSubsetUnchanged =
                                incSubsetKey !== null &&
                                gc._lastCompiledSubsetKey === incSubsetKey;
                            if (incSubsetKey !== null) {
                                gc._lastCompiledSubsetKey = incSubsetKey;
                            }
                            if (
                                detail?.editType === 'feature' ||
                                detail?.changeSource === 'feature-code' ||
                                !incSubsetUnchanged
                            ) {
                                scheduleDeferredFeaturesUiUpdate();
                            }
                        }
                        return;
                    }
                    // Full compilation path — defer features UI parsing until
                    // after canvas paint except on initial load or feature edits.
                    const deferFeaturesUiUpdate =
                        !isDragActive &&
                        gc.initialFontLoaded &&
                        detail?.editType !== 'feature' &&
                        detail?.changeSource !== 'feature-code';
                    if (gc.featuresManager) {
                        gc.featuresManager.editingFontBytes = detail.fontBytes;
                        if (!isDragActive && !deferFeaturesUiUpdate) {
                            const featuresUiSpanId = timelineSpanStart(
                                'canvas.editingFontCompiled.updateFeaturesUI'
                            );
                            await gc.featuresManager.updateFeaturesUI();
                            timelineSpanEnd(featuresUiSpanId);
                        }
                    }
                    if (
                        deferredCommittedSidebearingRender ||
                        deferredIdleViewLock
                    ) {
                        gc.renderSuppressed = true;
                        timelineMark(
                            'canvas.editingFontCompiled.committedSidebearingRenderDeferred'
                        );
                    }
                    const deferPropertiesUiUpdate =
                        !isDragActive &&
                        gc.initialFontLoaded &&
                        !deferredCommittedSidebearingRender &&
                        !deferredIdleViewLock;
                    const glyphLocalCompile = isGlyphLocalCompileDetail(detail);
                    const drawingContentOnlyCompile =
                        isDrawingContentOnlyCompileDetail(detail);
                    let skipAxesUIUpdate: boolean;
                    if (
                        glyphLocalCompile &&
                        gc.initialFontLoaded &&
                        gc._lastCompiledAxesSignature !== null
                    ) {
                        skipAxesUIUpdate = true;
                    } else {
                        const axesList =
                            fontManager.currentFont?.fontModel?.axes ?? [];
                        const currentAxesSignature: Array<
                            [string, unknown, unknown, unknown, boolean]
                        > = axesList.map((ax: any) => [
                            String(ax?.tag ?? ax?.id ?? ''),
                            ax?.min,
                            ax?.default,
                            ax?.max,
                            ax?.hidden === true
                        ]);
                        const prevAxesSignature = gc._lastCompiledAxesSignature;
                        const axesSignatureEqual =
                            prevAxesSignature !== null &&
                            prevAxesSignature.length ===
                                currentAxesSignature.length &&
                            prevAxesSignature.every((prev, index) => {
                                const cur = currentAxesSignature[index];
                                return (
                                    prev[0] === cur[0] &&
                                    prev[1] === cur[1] &&
                                    prev[2] === cur[2] &&
                                    prev[3] === cur[3] &&
                                    prev[4] === cur[4]
                                );
                            });
                        skipAxesUIUpdate =
                            gc.initialFontLoaded && axesSignatureEqual;
                        gc._lastCompiledAxesSignature = currentAxesSignature;
                    }
                    const rawSubsetKey =
                        typeof detail?.subsetKey === 'string'
                            ? detail.subsetKey
                            : Array.isArray(detail?.subsetGlyphs)
                              ? detail.subsetGlyphs.join('\u001f')
                              : null;
                    const currentSubsetKey =
                        rawSubsetKey !== null
                            ? `${typeof detail?.sparseTopologyVersion === 'number' ? detail.sparseTopologyVersion : ''}\0${rawSubsetKey}`
                            : null;
                    const subsetKeyUnchanged =
                        currentSubsetKey !== null &&
                        gc._lastCompiledSubsetKey === currentSubsetKey;
                    gc._lastCompiledSubsetKey = currentSubsetKey;
                    const currentTopologyVersion =
                        typeof fontManager.currentFont?.fontModel
                            ?.topologyVersion === 'number'
                            ? fontManager.currentFont.fontModel.topologyVersion
                            : null;
                    const topologyVersionUnchanged =
                        currentTopologyVersion !== null &&
                        gc._lastCompiledTopologyVersion ===
                            currentTopologyVersion;
                    gc._lastCompiledTopologyVersion = currentTopologyVersion;
                    const sameCompiledBytes = (() => {
                        const prev = gc.fontBytes;
                        if (!prev) return false;
                        if (prev === fontBytesArray) return true;
                        if (prev.byteLength !== fontBytesArray.byteLength)
                            return false;
                        for (let i = 0; i < prev.byteLength; i++) {
                            if (prev[i] !== fontBytesArray[i]) return false;
                        }
                        return true;
                    })();
                    const setFontSpanId = timelineSpanStart(
                        'canvas.editingFontCompiled.setFont'
                    );
                    // PM-39: Steady-state full compiles with unchanged axes can
                    // swap HarfBuzz bytes synchronously without awaiting
                    // setFont(). Only skip re-parsing the TTF `post` table when
                    // the compiled TTF bytes are identical (cache hit) or a
                    // glyph-local fast-TTF patch kept the same subset (which
                    // never alters `post` / GID order); full compiles with new
                    // bytes can change GIDs via `exported` toggles or GSUB closure.
                    if (
                        gc.initialFontLoaded &&
                        skipAxesUIUpdate &&
                        gc.textRunEditor?.hb &&
                        isStartupStateReady()
                    ) {
                        gc.textChangeLastSubsetKey = '';
                        swapCompiledFontBytes(fontBytesArray, {
                            skipRebuildNameToGid:
                                gc.textRunEditor.editingFontNameToGid.size >
                                    0 &&
                                (sameCompiledBytes ||
                                    (subsetKeyUnchanged && glyphLocalCompile))
                        });
                    } else {
                        await window.glyphCanvas.setFont(
                            arrayBufferFromOwnedBytes(fontBytesArray),
                            {
                                skipInitialShape: true,
                                skipInitialShapeRender: true,
                                skipAxesUIUpdate,
                                // The deferred sidebearing path owns the one final
                                // anchored render after recomposition, and post-load
                                // full compiles defer properties UI until post-paint
                                // rAF so shaping and painting land first.
                                skipPropertiesUIUpdate:
                                    isDragActive ||
                                    deferredCommittedSidebearingRender ||
                                    deferredIdleViewLock ||
                                    deferPropertiesUiUpdate
                            }
                        );
                    }
                    gc.renderer?.clearDecomposedPlaceholderCache?.();
                    timelineSpanEnd(setFontSpanId);
                    timelineMark('canvas.editingFontCompiled.fontApplied');
                    const prevSuppressCursorPanel =
                        gc._suppressCursorMovedPropertyPanelUpdate;
                    // Every one of these updates the properties itself, after
                    // the paint.
                    if (
                        deferPropertiesUiUpdate ||
                        deferredCommittedSidebearingRender ||
                        deferredIdleViewLock
                    )
                        gc._suppressCursorMovedPropertyPanelUpdate = true;
                    try {
                        forceShapeWithAnchors(false);
                    } finally {
                        gc._suppressCursorMovedPropertyPanelUpdate =
                            prevSuppressCursorPanel;
                    }
                    timelineMark('canvas.editingFontCompiled.shapeTextForced');
                    if (
                        deferredCommittedSidebearingRender ||
                        deferredIdleViewLock
                    ) {
                        gc.renderSuppressed = false;
                        if (deferredCommittedSidebearingRender)
                            gc.outlineEditor.reapplyPendingSidebearingBboxCenterAnchor();
                        if (deferredIdleViewLock)
                            gc.consumeIdleViewLockAfterReshape();
                        gc.render();
                        if (deferredCommittedSidebearingRender) {
                            gc.outlineEditor.clearPendingSidebearingBboxCenterAnchor();
                            void gc.updatePropertiesUI({
                                skipAutoSelectMatchingDrawing: true
                            });
                        } else {
                            scheduleDeferredPropertiesUiUpdate({
                                isDrawingContentOnly: drawingContentOnlyCompile
                            });
                        }
                        timelineMark(
                            'canvas.editingFontCompiled.committedSidebearingRenderCompleted'
                        );
                    } else
                        gc.requestRepaintAfterCompile({
                            immediate: !gc.shouldDeferCanvasPaint()
                        });
                    if (!isSidebearingSession && gc.hasPendingIdleViewLock())
                        gc.consumeIdleViewLockAfterReshape();
                    gc.renderSuppressed = false;
                    if (
                        deferFeaturesUiUpdate &&
                        gc.featuresManager &&
                        !subsetKeyUnchanged
                    )
                        scheduleDeferredFeaturesUiUpdate();
                    if (deferPropertiesUiUpdate)
                        scheduleDeferredPropertiesUiUpdate({
                            isDrawingContentOnly: drawingContentOnlyCompile
                        });
                } else {
                    console.warn(
                        '[GlyphCanvas]',
                        '   ⚠️ Cannot load font - missing canvas or fontBytes'
                    );
                    timelineMark(
                        'canvas.editingFontCompiled.skippedMissingData'
                    );
                    clearStuckIdleViewLock();
                }
            })
            .catch((error) => {
                const gc = window.glyphCanvas;
                if (deferredCommittedSidebearingRender && gc) {
                    gc.renderSuppressed = false;
                    gc.outlineEditor.clearPendingSidebearingBboxCenterAnchor();
                }
                if (deferredIdleViewLock && gc) {
                    gc.renderSuppressed = false;
                    gc.clearIdleViewLock();
                } else if (gc?.hasPendingIdleViewLock?.())
                    gc.releaseDeferredPaintAfterFailedCompile();
                console.error(
                    '[GlyphCanvas] Failed to apply editing font update:',
                    error
                );
                timelineMark('canvas.editingFontCompiled.applyFailed');
            });
    };
    // Legacy: Custom event when font is compiled via compile button
    fontCompiledHandler = async (e: Event) => {
        const detail = (e as CustomEvent).detail;
        console.log('[GlyphCanvas]', 'Font compiled event received (legacy)');
        timelineMark('canvas.fontCompiledLegacy.received');
        if (window.glyphCanvas && detail && detail.ttfBytes) {
            const fontBytesArray = adoptTransferredUint8Array(detail.ttfBytes);
            await window.glyphCanvas.setFont(
                arrayBufferFromOwnedBytes(fontBytesArray)
            );
            window.glyphCanvas.requestRepaintAfterCompile();
            timelineMark('canvas.fontCompiledLegacy.fontApplied');
        } else timelineMark('canvas.fontCompiledLegacy.skippedMissingData');
    };
    window.addEventListener('editingFontCompiled', editingFontCompiledHandler);
    window.addEventListener('fontCompiled', fontCompiledHandler);
}

// Set up editor keyboard shortcuts docs entry
function setupEditorShortcutsModal() {
    const infoButton = document.getElementById('editor-info-btn');
    if (!infoButton) return;
    infoButton.addEventListener('click', (event: Event) => {
        event.stopPropagation();
        window.openDocs?.('editor/glyph-editor');
    });
}

export { GlyphCanvas, setupFontLoadingListener };
