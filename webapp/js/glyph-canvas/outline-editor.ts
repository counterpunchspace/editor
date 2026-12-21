import { DrawingDataNormalizer } from '../drawing-data-normalizer';
import {
    GLYPHS_USER_DATA_KEY,
    PEN_POINTS_KEY,
    type PathStrokePatch,
    type PenPointHandleGeometry,
    evaluatePathPenPointHandles,
    expandedContourToPathData,
    expandStrokedPathContours,
    pathHasStrokeFlag,
    readNodePenPoints
} from '../path-stroke';
import {
    commitTransientAnchor,
    queryTransientAnchors
} from '../compile-filter-host';
import {
    applyRestingShapeGeometryToEditorDrawing,
    stripInterpolatorRequestId
} from '../resting-drawing-json';
import {
    resolveWorkingDrawingWritePolicy,
    type WorkingDrawingWritePolicy
} from './drawing-writeback-policy';
import {
    alignHandleAlongDirection,
    canOnCurvePointBeSmooth,
    canSlideSmoothOnCurveFromContour,
    constrainOffsetToAxis,
    createAffineScaleAboutPoint,
    createContourLookup,
    findSmoothHandleTriplet,
    getAdjacentNodeIndices,
    getAltAnchorMoveDelta,
    getAngleBetweenVectors,
    getAxisAlignedHandleDirection,
    getEditableContour,
    getNearestAxisDirectionWithinThreshold,
    getNeighborNodeIndex,
    getOffCurveDragConstraintReference,
    getPathShapeData,
    getSmoothAnchorConstraintDirection,
    moveNodeByDelta,
    projectAltDragDelta,
    projectDeltaOntoDirection,
    projectPointOntoLine,
    realignOppositeSmoothHandle,
    realignSmoothHandles,
    realignSmoothHandlesForToggle,
    resolveSmoothAnchorHandles,
    snapOffCurveHandleToAnchorAxis,
    snapSmoothHandlePairToAxis,
    snapSmoothHandleTripletToAxis,
    snapToggleSmoothedTripletToAxisWhenEligible,
    splitPreviewSegment,
    TOGGLE_SMOOTH_AXIS_SNAP_MAX_ANGLE_RADIANS,
    type EditableContour
} from './contour-handle-geometry';
import { fontInterpolation } from '../font-interpolation';
import { GlyphCanvas } from '../glyph-canvas';
import fontManager from '../font-manager';
import type { Babelfont } from '../babelfont';
import { Transform } from './viewport';
import { Logger } from '../logger';
import { isViewFocused } from '../undo-redo-context';
import { parseGlyphStackSegment } from '../rename-glyphs-ui-context';
import { isPointerCommandModifier } from '../keyboard-shortcut-display';
import { normalizeWorkerReplayTargets } from '../change-log';
import {
    computeRustDocDrawingFingerprint,
    getRustDocHandle,
    getRustDocRevision,
    getRustDocTopologyRevision
} from '../rust-doc-store';
import { recordLiveTextDiagnostic } from '../live-text-diagnostics';
import {
    Drawing,
    FeatureVariationGlyph,
    Glyph,
    Path,
    DecomposedAffineTransform,
    formatFeatureVariationGlyphName,
    generateStableId,
    getDrawingStationMatchPriority,
    hasDrawingLocation,
    parseFeatureVariationGlyphName,
    applyWorkerGeneratedYjsUpdate,
    buildInterpolationRustBatchOperations,
    cloneJsonValue,
    cloneSerializableHistoryValue,
    withSuppressedModelRecording,
    withSuppressedMetricsKeyRecompute,
    workerBatchHasEdits,
    runStationReinterpolateWorkerBatch,
    StationEditRefusedError,
    type ShapeZOrderCommand
} from '../babelfont-model';
import {
    installReadOnlyRefusalNotices,
    reportRefusedEdit
} from './edit-refusal-notice';
import { CascadePreviewGate } from './cascade-preview-gate';
import {
    type PathPenData,
    type PenEvaluatedHandle,
    type PenNode,
    type PenNudgeSegmentSnapshot,
    type PenPointData,
    MAX_PEN_ANGLE_DEG,
    PEN_TENSION_BASE_SCREEN_PX,
    applyInterpolatedNudgeSegment,
    captureAdjacentCurveNudgeSegment,
    clampPenTension,
    computeCenterTripletShift,
    computeCornerCutDrag,
    computeCornerHandleDrag,
    computeInterpolatedNudgeHandles,
    computeOuterHandleDrag,
    computePenThicknessAdjust,
    estimateLocalInnerFoldLimit,
    evaluatePenPath,
    expandPenPathContours,
    extractSkeletonSegments,
    findNearestSkeletonNode,
    generatePenId,
    getPenTensionKnobPositions,
    getSkeletonNodeIndexForPenPoint,
    inferDefaultPenWidth,
    isOffCurveNodeType,
    pathHasPenFlag,
    readPathPenData,
    remapPenPointsToSkeleton,
    resolveEffectivePenPoints,
    seedPenPointsForSkeleton,
    snapPenTension,
    writePathPenDataToFormatSpecific
} from '../pen-engine';
import {
    applyInktrapsToContours,
    getInktrapConfig,
    type InktrapContour
} from '../inktrap-engine';
import type {
    GlyphModelRebuildEvent,
    GlyphModelRebuildSource
} from './glyph-model-rebuild';
import {
    installHistoryReplayNotices,
    showNotice
} from '../font-windows/dialogs';
import {
    canonicalDrawing,
    describeDrawingDifference,
    drawingFingerprint,
    recordCollabTrace
} from '../collab-trace';
import { pushCollabIntegrityEvent } from '../cloud-collab-integrity-debug';
import { beginLoadingCursor, endLoadingCursor } from '../loading-cursor';
import {
    booleanResultsMatch,
    pathBooleanLabel,
    type BooleanPathJson,
    type PathBooleanOp
} from '../path-boolean';
import { showProceedDialog } from '../ui/confirm-dialog';
import {
    chooseDefaultStickyEditTool,
    ensureStickyEditToolAvailable,
    resolveHighlightedEditTool,
    resolvePointerBadge,
    shortcutKeyToStickyEditTool,
    type EditToolAvailability,
    type EditToolId,
    type EditToolUiSnapshot,
    type StickyEditTool
} from './edit-tools';
import { clearToolCursorBadge } from '../tool-cursor-badge';
import {
    beginStartupInteractionLock,
    endStartupInteractionLock
} from '../startup-interaction-lock';
import type { PatchSyncEngine } from '../patch-sync-engine';
import {
    getHighestVisibleVerticalMetricValue,
    getLowestVisibleVerticalMetricValue,
    getSnappableVerticalMetricValues,
    getVisibleVerticalMetricValues,
    glyphsScriptForGlyph,
    resolveVerticalMetricsForScript
} from './vertical-metrics';
import { isShowAllMetricsEnabled } from '../window-ui-state';
import {
    isGuidelinesVisible,
    setGuidelinesVisible as persistGuidelinesVisible
} from '../window-ui-state';
import { isNodeSnappingEnabled } from '../node-snapping-pref';
import {
    applyPasteFragment,
    applyReplaceSelectedPaths,
    buildSelectionClipboardDocument,
    describePasteResult,
    parseClipboardPayloads,
    readClipboardPayloadsAsync,
    serializeAnchorForClipboard,
    serializeComponentForClipboard,
    serializeGuideForClipboard,
    serializeMasterGuideForClipboard,
    serializePathForClipboard,
    summarizeClipboardDocument,
    writeClipboardDocumentAsync,
    writeClipboardDocumentToDataTransfer,
    type CounterpunchSelectionClipboard,
    type ParsedClipboard
} from '../clipboard';
import APP_SETTINGS, { interpolateOutlineChromeScreenSize } from '../settings';
import { applyFontPointScreenLock } from './viewport';
import {
    userspaceToDesignspace,
    designspaceToUserspace,
    designspaceLocationsMatch
} from '../locations';
import type { DesignspaceLocation, UserspaceLocation } from '../locations';
import { SavedVariationState } from '../saved-variation-state';
import {
    boundsFromMinMax,
    clampUnitInterval,
    invertAffine,
    invertLinearAffine,
    isCurveNode,
    isOffCurveNode,
    isOnCurveNode,
    lerpPoint,
    multiplyAffineTransforms,
    normalizeAffineTransform,
    transformPointWithAffine
} from '../glyph-path-geometry';
import { placeholderContoursForReference } from '../skills/placeholder-outlines';
import {
    applyLiveSidebearingVisualSync,
    formatSidebearingHistoryValue,
    getSidebearingTransactionLabel,
    refreshLiveGlyphAdvancesWithSelectedGlyphAnchor,
    type SidebearingSide
} from '../sidebearing-utils';
import { LiveDragEditFunnel } from '../live-drag-edit-funnel';
import { LiveDragEditFunnel as KeyboardPreviewEditFunnel } from '../live-drag-edit-funnel';
import {
    computeDrawingRecompositionClosure,
    deriveEditKindsFromDrag,
    resolveDrawingSyncTargetsFromClosure
} from '../recomposition-closure';
import { translateDrawingContentsX } from '../x-translation-utils';
import { queueCanvasRefreshFromCommittedModel } from '../change-bridge-init';
import { Bezier } from 'bezier-js';
import type { Instance as TippyInstance } from 'tippy.js';
import {
    createBackdropTippyMenu,
    getTheme,
    pluginMenuSubmenuHtml,
    setupMenuKeyboardNav
} from '../tippy-utils';

let console: Logger = new Logger('OutlineEditor');

export function notifyGuidePositionCommitted(
    guide:
        | { name?: string; pos?: { x?: number; y?: number; angle?: number } }
        | null
        | undefined,
    handle: { scope?: string } | null | undefined,
    stationId: string | undefined
): void {
    if (!guide || !handle || !window.compileFilterHost) return;
    void window.compileFilterHost.onGuideCommitted({
        kind: 'position',
        scope: handle.scope === 'drawing' ? 'drawing' : 'station',
        stationId,
        name: guide.name,
        pos: {
            x: guide.pos?.x,
            y: guide.pos?.y,
            angle: guide.pos?.angle
        }
    });
}

function drawingStationRef(drawing: unknown): Babelfont.LayerType | undefined {
    if (!drawing || typeof drawing !== 'object') return undefined;
    const record = drawing as {
        station?: Babelfont.LayerType;
        master?: Babelfont.LayerType;
    };
    return 'station' in record ? record.station : record.master;
}

type Point = { contourIndex: number; nodeIndex: number };

type SyncTransactionOptions = {
    reuseTransaction?: boolean;
    onlyIfNotInTransaction?: boolean;
    compileChangeSource?: string | null;
    compileEditType?: string | null;
    extraAbortGlyphNames?: string[];
};
type SnapCandidate = {
    x: number;
    y: number;
    source:
        'active' | 'paired' | 'left' | 'right' | 'origin' | 'metric' | 'edge';
    allowAxisSnap?: boolean;
};
type ActiveSnapTarget = {
    xSource: SnapCandidate | null;
    ySource: SnapCandidate | null;
    snappedX: number;
    snappedY: number;
};
type CloseTargetMarker = {
    x: number;
    y: number;
    contourIndex: number;
    nodeIndex: number;
    role: 'drawing-start' | 'other-end';
    active: boolean;
};
type SnapVisualizationState = {
    debugCandidates: SnapCandidate[];
    snapTarget: ActiveSnapTarget | null;
    naturalPos: { x: number; y: number } | null;
    originPos: { x: number; y: number } | null;
    closeTargets: CloseTargetMarker[];
};
type SnapCandidateCache = {
    activeOnlyDragCandidates: SnapCandidate[];
    allDragCandidates: SnapCandidate[];
    debugCandidates: SnapCandidate[];
    snapDistFontUnits: number;
    edgeXValues: number[];
    metricsYValues: number[];
};
export type GuideHandle = { scope: 'station' | 'drawing'; index: number };

export function sameGuideHandle(
    left: GuideHandle | null,
    right: GuideHandle | null
): boolean {
    if (!left || !right) return left === right;
    return left.scope === right.scope && left.index === right.index;
}
type SidebearingHandle = { side: SidebearingSide; editable?: boolean };
type DrawingSelectionState = {
    points: Point[];
    anchors: number[];
    anchorNames: string[];
    components: number[];
    guideHandle: GuideHandle | null;
};
type VisibleGuide = GuideHandle & {
    guide: Babelfont.Guide;
    rootX: number;
    rootY: number;
    rootAngle: number;
};
type VisibleSidebearingHandle = SidebearingHandle & {
    x: number;
    y: number;
    /** Unclamped font-space Y of the metric line the handle belongs to. */
    metricY: number;
    editable: boolean;
};
type ExplicitDrawingCacheInput = {
    glyphName: string;
    layerId: string;
    layerData: Babelfont.Layer;
};

type PreviewSegment = {
    type: 'line' | 'quadratic' | 'cubic';
    points: Array<{ x: number; y: number }>;
};

type HoveredSegmentPreview = {
    shapeIndex: number;
    pathIndex: number;
    segmentId: number;
    segments: PreviewSegment[];
};

type HoveredAddPointPreview = HoveredSegmentPreview & {
    t: number;
    point: { x: number; y: number };
};

type HoveredPathSegment = {
    shapeIndex: number;
    segmentId: number;
    type: 'line' | 'quadratic' | 'cubic';
    startNodeIndex: number;
    endNodeIndex: number;
    controlNodeIndices: number[];
};

function pointsEqual(a: Point | null, b: Point | null): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.contourIndex === b.contourIndex && a.nodeIndex === b.nodeIndex;
}

function hoveredPathSegmentsEqual(
    a: HoveredPathSegment | null,
    b: HoveredPathSegment | null
): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    if (
        a.shapeIndex !== b.shapeIndex ||
        a.segmentId !== b.segmentId ||
        a.type !== b.type ||
        a.startNodeIndex !== b.startNodeIndex ||
        a.endNodeIndex !== b.endNodeIndex ||
        a.controlNodeIndices.length !== b.controlNodeIndices.length
    )
        return false;
    for (let i = 0; i < a.controlNodeIndices.length; i++) {
        if (a.controlNodeIndices[i] !== b.controlNodeIndices[i]) return false;
    }
    return true;
}

function hoveredSegmentPreviewsEqual(
    a: HoveredSegmentPreview | null,
    b: HoveredSegmentPreview | null
): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    if (
        a.shapeIndex !== b.shapeIndex ||
        a.pathIndex !== b.pathIndex ||
        a.segmentId !== b.segmentId ||
        a.segments.length !== b.segments.length
    )
        return false;
    for (let i = 0; i < a.segments.length; i++) {
        const sa = a.segments[i];
        const sb = b.segments[i];
        if (sa.type !== sb.type || sa.points.length !== sb.points.length)
            return false;
        for (let j = 0; j < sa.points.length; j++) {
            if (
                sa.points[j].x !== sb.points[j].x ||
                sa.points[j].y !== sb.points[j].y
            )
                return false;
        }
    }
    return true;
}

function hoveredAddPointPreviewsEqual(
    a: HoveredAddPointPreview | null,
    b: HoveredAddPointPreview | null
): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    return (
        a.t === b.t &&
        a.point.x === b.point.x &&
        a.point.y === b.point.y &&
        hoveredSegmentPreviewsEqual(a, b)
    );
}

type PathSegmentHit = {
    shapeIndex: number;
    pathIndex: number;
    descriptor: ReturnType<typeof Drawing.getPathSegmentDescriptors>[number];
    projection: { x: number; y: number; t: number; distance: number };
};

type PendingCommandPathEdit = {
    didDraw: boolean;
    didConvertLine: boolean;
};

type ActivePathDrawingSession = {
    shapeIndex: number;
    pathIndex: number;
    edge: 'start' | 'end';
    startedFromExistingPath: boolean;
    originNodeIndex: number;
    segmentCount: number;
};

type OpenPathEndpointRef = {
    shapeIndex: number;
    pathIndex: number;
    nodeIndex: number;
    edge: 'start' | 'end';
};

type CanvasPathContextTarget = {
    shapeIndex: number;
    pathIndex: number | null;
    nodeIndex: number | null;
    onCurveOrdinal: number | null;
    nodeType: Babelfont.NodeType | null;
    intendedPoint: CanvasPoint | null;
    canSetStartNode: boolean;
    isComponent: boolean;
};

type CanvasPoint = { x: number; y: number };

type ResizeHandleAxisRole = -1 | 0 | 1;

type SelectionTransformBounds = {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    width: number;
    height: number;
    centerX: number;
    centerY: number;
};

type SelectionResizeHandle = {
    key: string;
    x: number;
    y: number;
    actualX: number;
    actualY: number;
    xRole: ResizeHandleAxisRole;
    yRole: ResizeHandleAxisRole;
    cursor: string;
};

type SelectionResizePointSnapshot = {
    contourIndex: number;
    nodeIndex: number;
    x: number;
    y: number;
};

type SelectionResizeAnchorSnapshot = {
    anchorIndex: number;
    x: number;
    y: number;
};

type SelectionResizeComponentSnapshot = {
    componentIndex: number;
    transform: Transform;
    usesArrayTransform: boolean;
};

type SelectionResizeSnapshot = {
    bounds: SelectionTransformBounds;
    handle: SelectionResizeHandle;
    points: SelectionResizePointSnapshot[];
    anchors: SelectionResizeAnchorSnapshot[];
    components: SelectionResizeComponentSnapshot[];
    includesGeometry: boolean;
    includesAnchors: boolean;
};

function affineToDecomposed(affine: number[]): Babelfont.DecomposedAffine {
    return DecomposedAffineTransform.fromAffine(affine);
}

function identityDecomposed(): Babelfont.DecomposedAffine {
    return DecomposedAffineTransform.identity();
}

const getComponentShapeData = (shape: any): any => {
    if (
        shape &&
        typeof shape === 'object' &&
        typeof shape.isComponent === 'function' &&
        typeof shape.asComponent === 'function' &&
        shape.isComponent()
    )
        return shape.asComponent().toJSON();
    if (shape && typeof shape === 'object' && 'Component' in shape)
        return shape.Component;
    return shape;
};

const DRAWING_LOCATION_MATCH_EPSILON = 0.01;

export type PendingKeyboardPreviewCommit = {
    preMoveDesc?: string;
    affectedGlyphNames?: Set<string>;
};

export type PreviewEditGuard = {
    glyphName: string;
    drawingId: string;
    /** The model drawing object the edit started on. */
    modelDrawing: object | null;
    modelBaseline: string;
    editorBaseline: string;
    editorExpected: string | null;
};

export type InterpolationRequestState =
    | {
          kind: 'idle';
          generation: number;
          bboxCenterAnchorScreen: { x: number; y: number } | null;
      }
    | {
          kind: 'in-flight';
          generation: number;
          bboxCenterAnchorScreen: { x: number; y: number } | null;
          queued: { force: boolean } | null;
      };

export type KeyboardPreviewCommitState =
    | {
          kind: 'idle';
          guard: PreviewEditGuard | null;
          sidebearingActive: boolean;
      }
    | {
          kind: 'pending';
          commit: PendingKeyboardPreviewCommit;
          guard: PreviewEditGuard | null;
          sidebearingActive: boolean;
          refreshAfterCommit: boolean;
      }
    | {
          kind: 'committing';
          commit: PendingKeyboardPreviewCommit;
          guard: PreviewEditGuard | null;
          sidebearingActive: boolean;
          refreshAfterCommit: boolean;
          inFlight: Promise<void>;
          followUpCommit?: PendingKeyboardPreviewCommit | null;
      }
    | {
          kind: 'writing';
          commit: PendingKeyboardPreviewCommit;
          guard: PreviewEditGuard | null;
          sidebearingActive: boolean;
          refreshAfterCommit: boolean;
          inFlight: Promise<void> | null;
      };

export type OutlineInteractionKind =
    | 'idle'
    | 'dragging-point'
    | 'dragging-component'
    | 'dragging-anchor'
    | 'dragging-sidebearing'
    | 'dragging-guide'
    | 'dragging-transient-anchor'
    | 'resizing-selection'
    | 'marquee-selecting';

export type OutlineInteractionState = { kind: OutlineInteractionKind };

export type TransientAnchor = {
    pluginId: string;
    name: string;
    x: number;
    y: number;
    defaultX: number;
};

export type PendingTransientKeyboardCommit = TransientAnchor & {
    glyphName: string;
    drawingId: string;
    stationId: string;
    expectedFont?: unknown;
    expectedBridge?: unknown;
};

export type TransientKeyboardCommitState =
    | { kind: 'idle'; generation: number }
    | {
          kind: 'scheduled';
          generation: number;
          timer: number;
          pending: PendingTransientKeyboardCommit;
      }
    | {
          kind: 'committing';
          generation: number;
          pending: PendingTransientKeyboardCommit;
      };

const MAX_DRAWING_SELECTION_STATE_CACHE = 64;

export function resolveDrawingStationId(
    drawing: Drawing | null | undefined
): string | null {
    if (!drawing) return null;
    const stationId =
        typeof drawing.getStation === 'function'
            ? drawing.getStation()?.id
            : undefined;
    if (typeof stationId === 'string' && stationId.length > 0) {
        return stationId;
    }
    const master = (drawing as unknown as { master?: unknown }).master;
    if (master && typeof master === 'object' && 'master' in master) {
        const id = (master as { master?: string | null }).master;
        return typeof id === 'string' && id.length > 0 ? id : null;
    }
    return null;
}

export class OutlineEditor {
    active: boolean = false;
    isPreviewMode: boolean = false;
    previewModeBeforeSlider: boolean = false;
    spaceKeyPressed: boolean = false;
    cursorStyleBeforePreview: string | null = null;
    private _interactionState: OutlineInteractionState = { kind: 'idle' };
    isSlidingSmoothPointAlongCurve: boolean = false;
    /** Set when a remote change arrives during an active drag. After the drag ends, a full Rust cache + canvas refresh is triggered. */
    pendingRemoteRefreshAfterDrag: boolean = false;
    isSnappedToCloseOpenPath: boolean = false;
    private _dragStartEndpointsCoincident: boolean = false;
    private _dragConnectionSourcePoint: Point | null = null;
    private _dragStartPointPosition: { x: number; y: number } | null = null;
    private _dragSeparatedFromCoincidentEndpointPair: boolean = false;
    private _snappedOpenPathEndpointTarget: OpenPathEndpointRef | null = null;
    /** Active snap target during a point drag – includes the snapped point and the source node it snapped from. */
    activeSnapTarget: ActiveSnapTarget | null = null;
    /** Natural (unsnapped) position the dragged primary node would be at this frame. Used for snap highlight rendering. */
    snapDraggedNaturalPos: { x: number; y: number } | null = null;
    private _snapDragStartMouseX: number | null = null;
    private _snapDragStartMouseY: number | null = null;
    private _snapDragStartNodePos: { x: number; y: number } | null = null;
    /** The dragged handle's actual position at the moment dragging began. Used by the renderer to draw origin guides. */
    get snapDragStartNodePos(): { x: number; y: number } | null {
        return this._snapDragStartNodePos;
    }
    private _snapCandidateCache: SnapCandidateCache | null = null;
    private static readonly MAX_ADJACENT_SNAP_CACHE = 32;
    private _adjacentSnapInterpolatedDrawingCache: Map<
        string,
        Babelfont.Layer | null
    > = new Map();
    private _pendingAdjacentSnapInterpolatedDrawingRequests: Set<string> =
        new Set();
    private _adjacentSnapInterpolationSessionId: number = 0;
    private _lastDragSaveTime: number = 0;
    /** One mutate→anchor→paint frame for mouse sidebearing drag. */
    private _sidebearingDragFrame: number | null = null;
    /** First pointer sample seeds lastGlyphX without mutating. */
    private _sidebearingPointerBaselineReady: boolean = false;
    activeSidebearingDragLayout: { width: number } | null = null;
    /** Keyboard bbox-center screen anchor to re-apply after preview blob swaps. */
    private _pendingSidebearingBboxCenterAnchorScreen: {
        x: number;
        y: number;
    } | null = null;
    private _lastPropertyPanelUpdateTime: number = 0;
    private _pendingDragMetricsUpdate: boolean = false;
    private _dragMetricsFlushTimer: number | null = null;
    private _pointDragDeltaX: number = 0;
    private _componentDragDeltaX: number = 0;
    private _pendingSidebearingBackgroundDeltaX: number = 0;
    private _sidebearingAffectedGlyphNames: Set<string> = new Set();
    /** Last live-refreshed model widths (not shaped ax) for width→width deltas. */
    private _lastLiveSidebearingAdvances: Record<string, number> = {};
    private _liveSidebearingSessionStartWidths: Record<string, number> = {};
    private _liveSidebearingSessionStartShapedAx: number[] | null = null;
    private _lastLiveSidebearingPreviewTargets: Array<{
        glyphName: string;
        layerId: string;
    }> = [];
    private _lastLiveSidebearingRecomposeTargets: Array<{
        glyphName: string;
        layerId: string;
    }> = [];
    /** rAF handle for paint-only frames owned by a returning preview compile. */
    private _sidebearingPaintFrame: number | null = null;
    private readonly _sidebearingPreviewGate = new CascadePreviewGate<void>();
    /** True when the active anchor drag has visible dependent glyphs. */
    private _anchorDragHasCascadeDependents: boolean = false;
    private readonly _anchorPreviewGate = new CascadePreviewGate<MouseEvent>();
    private _pendingLiveOutlineAdvanceSync: {
        glyphName: string;
        glyphAdvanceDeltas: Record<string, number>;
        editedSide: SidebearingSide | null;
        previousWidth: number;
        nextWidth: number;
        rightEdgeAnchorScreen: { x: number; y: number } | null;
    } | null = null;
    /** Cached per-drag check for whether the edited glyph has visible cascade dependents. */
    private _outlineDragHasCascadeDependents: boolean | null = null;
    private readonly _outlinePreviewGate = new CascadePreviewGate<MouseEvent>();
    private static readonly CASCADE_PREVIEW_FALLBACK_TIMEOUT_MS = 150;
    /** Glyphs whose stored width changed (source ∪ recompose) for live advances. */
    private _lastLiveSidebearingWidthGlyphNames: Set<string> = new Set();
    private _pendingSidebearingCommitSync: {
        changedDrawingTargets: Array<{ glyphName: string; layerId: string }>;
        workerReplayTargets: Array<{ glyphName: string; layerId: string }>;
        affectedGlyphNames: Set<string>;
        recomposeTargets: Array<{ glyphName: string; layerId: string }>;
    } | null = null;
    private _lastLiveAnchorPreviewTargets: Array<{
        glyphName: string;
        layerId: string;
    }> = [];
    private _lastLiveAnchorRecomposeTargets: Array<{
        glyphName: string;
        layerId: string;
    }> = [];
    private _anchorAffectedGlyphNames: Set<string> = new Set();
    private livePreviewEditFunnel = new LiveDragEditFunnel();
    private get liveDragEditFunnel(): LiveDragEditFunnel {
        return this.livePreviewEditFunnel;
    }
    private get keyboardPreviewEditFunnel(): KeyboardPreviewEditFunnel {
        return this.livePreviewEditFunnel;
    }
    private _keyboardPreviewCommitState: KeyboardPreviewCommitState = {
        kind: 'idle',
        guard: null,
        sidebearingActive: false
    };
    get keyboardPreviewCommitState(): KeyboardPreviewCommitState {
        return this._keyboardPreviewCommitState;
    }
    private _isKeyboardPreviewCommitBusy(): boolean {
        return (
            this._keyboardPreviewCommitState.kind === 'committing' ||
            this._keyboardPreviewCommitState.kind === 'writing'
        );
    }
    private _keyboardPreviewInFlightPromise(): Promise<void> | null {
        const state = this._keyboardPreviewCommitState;
        return state.kind === 'committing' || state.kind === 'writing'
            ? state.inFlight
            : null;
    }
    private _markRefreshAfterPreviewCommit(): void {
        if (this._keyboardPreviewCommitState.kind !== 'idle')
            this._keyboardPreviewCommitState.refreshAfterCommit = true;
    }
    private _glyphModelRebuildSubscription: {
        engine: GlyphModelRebuildSource;
        unsubscribe: Array<() => void>;
    } | null = null;
    private _cachedAnchorDragScopeSourceGlyphName: string | null = null;
    private _cachedAnchorDragScopeVisibleKey: string = '';
    private _cachedAnchorDragScopeGlyphNames: Set<string> | null = null;
    private _liveOutlineRefreshGlyphNames: Set<string> = new Set();
    private _pointDragPreserveHandlePositions: boolean = false;
    private _offCurveAltDragConstraint: {
        contourIndex: number;
        nodeIndex: number;
        anchorX: number;
        anchorY: number;
        directionX: number;
        directionY: number;
        anchorIsSmooth: boolean;
    } | null = null;
    private _smoothOnCurveAltDragConstraint: {
        contourIndex: number;
        nodeIndex: number;
        linePointX: number;
        linePointY: number;
        directionX: number;
        directionY: number;
    } | null = null;
    private _pendingAltDuplicateDrag: {
        sourceShapeIndices: number[];
        duplicated: boolean;
        totalDeltaX: number;
        totalDeltaY: number;
    } | null = null;
    private _lastResizePointerClient: {
        clientX: number;
        clientY: number;
    } | null = null;
    private _proportionalNudgeDrag: {
        totalDeltaX: number;
        totalDeltaY: number;
        entries: Array<{
            contourIndex: number;
            nodeIndex: number;
            startPos: { x: number; y: number; smooth?: boolean };
            prevSeg: PenNudgeSegmentSnapshot | null;
            nextSeg: PenNudgeSegmentSnapshot | null;
            rigidHandles: Array<{ nodeIndex: number; x: number; y: number }>;
        }>;
    } | null = null;
    hoveredTransientAnchor: TransientAnchor | null = null;
    selectedTransientAnchor: TransientAnchor | null = null;
    private _transientAnchors: TransientAnchor[] = [];
    private _transientAnchorKey = '';
    private _transientAnchorQueryGeneration = 0;
    private _transientDrag: TransientAnchor | null = null;
    private _transientKeyboardCommitState: TransientKeyboardCommitState = {
        kind: 'idle',
        generation: 0
    };
    private _transientKeyboardCommitPromise: Promise<void> | null = null;
    _hasMoved: boolean = false;
    private setInteractionFlag(
        kind: Exclude<OutlineInteractionKind, 'idle'>,
        active: boolean
    ): void {
        if (active) this._interactionState = { kind };
        else if (this._interactionState?.kind === kind)
            this._interactionState = { kind: 'idle' };
    }
    private resetInteractionState(): void {
        this._interactionState = { kind: 'idle' };
    }
    get interactionState(): OutlineInteractionState {
        return this._interactionState ?? { kind: 'idle' };
    }
    get isDraggingPoint(): boolean {
        return this._interactionState?.kind === 'dragging-point';
    }
    set isDraggingPoint(v: boolean) {
        this.setInteractionFlag('dragging-point', v);
    }
    get isDraggingComponent(): boolean {
        return this._interactionState?.kind === 'dragging-component';
    }
    set isDraggingComponent(v: boolean) {
        this.setInteractionFlag('dragging-component', v);
    }
    get isDraggingAnchor(): boolean {
        return this._interactionState?.kind === 'dragging-anchor';
    }
    set isDraggingAnchor(v: boolean) {
        this.setInteractionFlag('dragging-anchor', v);
    }
    get isDraggingSidebearing(): boolean {
        return this._interactionState?.kind === 'dragging-sidebearing';
    }
    set isDraggingSidebearing(v: boolean) {
        this.setInteractionFlag('dragging-sidebearing', v);
    }
    get isDraggingGuide(): boolean {
        return this._interactionState?.kind === 'dragging-guide';
    }
    set isDraggingGuide(v: boolean) {
        this.setInteractionFlag('dragging-guide', v);
    }
    get isDraggingTransientAnchor(): boolean {
        return this._interactionState?.kind === 'dragging-transient-anchor';
    }
    set isDraggingTransientAnchor(v: boolean) {
        this.setInteractionFlag('dragging-transient-anchor', v);
    }
    get isResizingSelection(): boolean {
        return this._interactionState?.kind === 'resizing-selection';
    }
    set isResizingSelection(v: boolean) {
        this.setInteractionFlag('resizing-selection', v);
    }
    get isMarqueeSelecting(): boolean {
        return this._interactionState?.kind === 'marquee-selecting';
    }
    set isMarqueeSelecting(v: boolean) {
        this.setInteractionFlag('marquee-selecting', v);
    }
    _preDragDesc: string | null = null;
    _metricsKeyEditedSide: SidebearingSide | null = null;
    _metricsKeyInteractionSide: SidebearingSide | null = null;
    _dragType:
        | 'anchor'
        | 'point'
        | 'slide-point'
        | 'component'
        | 'transform'
        | 'sidebearing'
        | 'guide'
        | 'transient-anchor'
        | null = null;
    private _hasOpenDragTransaction = false;
    private _dragTransactionGeneration = 0;
    private _pointerReleaseGeneration = 0;
    private _activeDragCommitPromise: Promise<void> | null = null;
    private _deferredSliderChangeAfterDragCommit: {
        axisTag: string;
        value: number;
    } | null = null;
    public get isDragCommitInFlight(): boolean {
        return this._activeDragCommitPromise != null;
    }
    public get hasOpenDragTransaction(): boolean {
        return this._hasOpenDragTransaction;
    }
    currentGlyphName: string | null = null;
    private authoringRootGlyphName: string | null = null;
    private rootFeatureVariationSelection: {
        glyphName: string;
        featureVariationId: string;
    } | null = null;
    glyphCanvas: GlyphCanvas;
    guidelinesVisible: boolean;
    pairedDrawingVisible: boolean;
    selectedAnchors: number[] = [];
    selectedPoints: Point[] = [];
    private pathBooleanInFlight = false;
    selectedComponents: number[] = [];
    selectedSidebearingHandle: SidebearingHandle | null = null;
    selectedGuideHandle: GuideHandle | null = null;
    hoveredPointIndex: Point | null = null;
    hoveredPathSegment: HoveredPathSegment | null = null;
    hoveredAnchorIndex: number | null = null;
    hoveredComponentIndex: number | null = null;
    hoveredSidebearingHandle: SidebearingHandle | null = null;
    hoveredGuideHandle: GuideHandle | null = null;
    hoveredResizeHandle: SelectionResizeHandle | null = null;
    hoveredGlyphIndex: number = -1;
    hoveredAddPointPreview: HoveredAddPointPreview | null = null;
    hoveredCommandCurvePreview: HoveredSegmentPreview | null = null;
    selectedPointIndex: any = null;
    drawingDataDirty: boolean = false;
    escapeState: SavedVariationState = new SavedVariationState();
    freeDrawingNeighborAboveStationId: string | null = null;
    freeDrawingNeighborBelowStationId: string | null = null;
    drawingData: Babelfont.Layer | null = null;
    renderVerticalMetrics: Record<string, number> | null = null;
    targetDrawingData: Babelfont.Layer | null = null;
    selectedDrawingId: string | null = null;
    private _drawingDataFetchGeneration = 0;
    isInterpolating: boolean = false;
    isDrawingSwitchAnimating: boolean = false;
    isPaintingInterpolatedPreview(): boolean {
        if (this.isDrawingSwitchAnimating) return false;
        if (
            this.selectedDrawingId !== null &&
            this.drawingData?.isInterpolated !== true
        )
            return false;
        return (
            this.isInterpolating ||
            (this.selectedDrawingId === null &&
                this.drawingData?.isInterpolated === true)
        );
    }
    suppressAutoDrawingMatching: boolean = false;
    private _interpolationRequestState: InterpolationRequestState = {
        kind: 'idle',
        generation: 0,
        bboxCenterAnchorScreen: null
    };
    get interpolationRequestState(): InterpolationRequestState {
        return this._interpolationRequestState;
    }
    get currentInterpolationId(): number {
        return this._interpolationRequestState.generation;
    }
    get interpolationBboxCenterAnchorScreen(): { x: number; y: number } | null {
        return this._interpolationRequestState.bboxCenterAnchorScreen;
    }
    isDeterministicRefreshActive: boolean = false;
    lastGlyphX: number | null = null;
    lastGlyphY: number | null = null;
    lastPointDragShiftKey: boolean | null = null;
    private _shiftDragOriginX: number | null = null;
    private _shiftDragOriginY: number | null = null;
    altKeyPressed: boolean = false;
    cmdKeyPressed: boolean = false;
    shiftKeyPressed: boolean = false;
    selectedPenPointIds: Set<string> = new Set();
    hoveredPenTarget: {
        contourIndex: number;
        pointId: string;
        part: 'center' | 'left' | 'right' | 'tensionIn' | 'tensionOut';
        handle: PenEvaluatedHandle;
    } | null = null;
    hoveredPenAddPreview: {
        contourIndex: number;
        preview: PenEvaluatedHandle;
        snappedNodeIndex: number | null;
    } | null = null;
    activePenDrag: {
        contourIndex: number;
        pointId: string;
        part: 'center' | 'left' | 'right' | 'tensionIn' | 'tensionOut';
        startHandle: PenEvaluatedHandle;
        skeletonNodeIndex: number | null;
        startNodePos: { x: number; y: number; smooth?: boolean } | null;
        startPrevSeg: PenNudgeSegmentSnapshot | null;
        startNextSeg: PenNudgeSegmentSnapshot | null;
        startInnerFoldLimit: { side: 'left' | 'right'; radius: number } | null;
        moved: boolean;
    } | null = null;
    activePenThicknessDrag: {
        startGlyphX: number;
        startGlyphY: number;
        entries: Array<{
            contourIndex: number;
            pointId: string;
            startHandle: PenEvaluatedHandle;
            isTerminal: boolean;
        }>;
        moved: boolean;
    } | null = null;
    activePenHud: {
        text: string;
        accent: string;
        mouseX: number;
        mouseY: number;
    } | null = null;
    activePenFenceState: {
        contourIndex: number;
        pointId: string;
        hitAngleFence: boolean;
        hitInnerFoldFence: boolean;
        snappedCenter: boolean;
    } | null = null;
    activeEditTool: StickyEditTool = 'select';
    canvas: HTMLCanvasElement | null = null;
    glyphStack: string = '';
    private static readonly MISSING_INTERPOLATION_DRAWING_ID =
        'missing_interpolation';
    marqueeSelectionStart: { glyphX: number; glyphY: number } | null = null;
    marqueeSelectionCurrent: { glyphX: number; glyphY: number } | null = null;
    marqueeToggleMode: boolean = false;
    private clearQueuedInterpolationRequest(): void {
        const nextGeneration = this._interpolationRequestState.generation + 1;
        this._interpolationRequestState =
            this._interpolationRequestState.kind === 'in-flight'
                ? {
                      kind: 'in-flight',
                      generation: nextGeneration,
                      bboxCenterAnchorScreen:
                          this._interpolationRequestState
                              .bboxCenterAnchorScreen,
                      queued: null
                  }
                : {
                      kind: 'idle',
                      generation: nextGeneration,
                      bboxCenterAnchorScreen:
                          this._interpolationRequestState.bboxCenterAnchorScreen
                  };
    }
    private captureInterpolationBboxCenterAnchor(): void {
        this._interpolationRequestState.bboxCenterAnchorScreen =
            this.getBoundingBoxCenterScreenPosition();
    }
    private reapplyInterpolationBboxCenterAnchor(): void {
        this.applyBoundingBoxCenterScreenAnchor(
            this._interpolationRequestState?.bboxCenterAnchorScreen ?? null
        );
    }
    private clearInterpolationBboxCenterAnchor(): void {
        if (this._interpolationRequestState) {
            this._interpolationRequestState.bboxCenterAnchorScreen = null;
        }
    }
    private getSyncTransactionBridge(): any {
        return (window as any).patchSyncEngine ?? (window as any).changeBridge;
    }
    private checkOutlineWriteAllowed(label: string): boolean {
        const bridge = window.patchSyncEngine;
        if (typeof bridge?.assertLocalWriteAllowed === 'function') {
            try {
                bridge.assertLocalWriteAllowed(`edit “${label}”`);
            } catch (error) {
                reportRefusedEdit(error);
                return false;
            }
        }
        return true;
    }
    private beginSyncTransactionIfNeeded(
        label: string,
        options?: SyncTransactionOptions
    ): { bridge: any; shouldStart: boolean } {
        const bridge = this.getSyncTransactionBridge();
        const shouldStart = Boolean(
            bridge &&
            !options?.reuseTransaction &&
            (!options?.onlyIfNotInTransaction || !bridge.inTransaction)
        );
        if (shouldStart) {
            bridge.beginTransaction(label, null, {
                compileChangeSource:
                    options?.compileChangeSource ?? 'keyboard-outline',
                compileEditType: options?.compileEditType ?? null
            });
        }
        return { bridge, shouldStart };
    }
    private getActiveTransactionAbortGlyphNames(
        extraGlyphNames?: Iterable<string | null | undefined>
    ): Set<string> {
        const glyphNames = new Set<string>();
        const addGlyphName = (name: string | null | undefined): void => {
            if (typeof name === 'string' && name.length > 0)
                glyphNames.add(name);
        };
        addGlyphName(this.currentGlyphName);
        try {
            addGlyphName(this.getCurrentGlyphModel?.()?.name);
        } catch {
            // Best-effort collection during transaction abort.
        }
        try {
            const activeTargets = this.getActiveDrawingSourceTargets?.();
            const sourceTargets = Array.isArray(activeTargets)
                ? activeTargets
                : activeTargets?.sourceTargets;
            for (const target of sourceTargets ?? [])
                addGlyphName(target?.glyphName);
        } catch {
            // Best-effort collection during transaction abort.
        }
        for (const name of this._sidebearingAffectedGlyphNames ?? [])
            addGlyphName(name);
        for (const target of this._lastLiveSidebearingRecomposeTargets ?? [])
            addGlyphName(target?.glyphName);
        for (const name of this._lastLiveSidebearingWidthGlyphNames ?? [])
            addGlyphName(name);
        for (const name of this._anchorAffectedGlyphNames ?? [])
            addGlyphName(name);
        for (const target of this._lastLiveAnchorRecomposeTargets ?? [])
            addGlyphName(target?.glyphName);
        if (extraGlyphNames) {
            for (const name of extraGlyphNames) addGlyphName(name);
        }
        return glyphNames;
    }
    private isDragLifecycleBusy(): boolean {
        return Boolean(
            this.isDragCommitInFlight ||
            this.draggingSomething ||
            this._hasOpenDragTransaction ||
            this.draggingPenPoint ||
            this._penLiveCompileInFlight ||
            this.activePenDrag ||
            this.activePenThicknessDrag
        );
    }
    private async settleActiveDragBeforeAction(
        stillValid: () => boolean = () => this.active
    ): Promise<boolean> {
        if (!this.isDragLifecycleBusy()) return true;
        await this.prepareForHistoryUndoRedo();
        return stillValid();
    }
    private settlePendingKeyboardPreviewBeforeAction(reason: string): void {
        if (this._keyboardPreviewCommitState?.kind === 'pending')
            this.commitPendingKeyboardPreviewNow(reason);
        else if (this.hasPendingKeyboardPreviewCommit())
            void this.flushPendingKeyboardPreviewCommit();
    }
    private async flushKeyboardPreviewIfBusy(options?: {
        includeDragCommitInFlight?: boolean;
    }): Promise<boolean> {
        const busy =
            (options?.includeDragCommitInFlight && this.isDragCommitInFlight) ||
            this.hasPendingKeyboardPreviewCommit() ||
            (this._keyboardPreviewCommitState?.kind ?? 'idle') !== 'idle';
        if (!busy) return false;
        await this.flushPendingKeyboardPreviewCommit();
        return true;
    }
    private finishSyncTransactionIfNeeded(
        bridge: any,
        shouldStart: boolean,
        failed: boolean,
        extraGlyphNames?: Iterable<string | null | undefined>
    ): void {
        if (!shouldStart) return;
        if (failed && typeof bridge?.abortTransaction === 'function') {
            bridge.abortTransaction({
                restoreModel: true,
                glyphNames:
                    this.getActiveTransactionAbortGlyphNames(extraGlyphNames)
            });
        } else bridge?.endTransaction?.();
    }
    private withSyncTransaction<T>(
        label: string,
        fn: (bridge: any) => T,
        options?: SyncTransactionOptions
    ): T {
        return this.runSyncTransaction(label, fn, options) as T;
    }
    private withSyncTransactionAsync<T>(
        label: string,
        fn: (bridge: any) => Promise<T>,
        options?: SyncTransactionOptions
    ): Promise<T> {
        return this.runSyncTransaction(label, fn, options) as Promise<T>;
    }
    private runSyncTransaction<T>(
        label: string,
        fn: (bridge: any) => T | Promise<T>,
        options?: SyncTransactionOptions
    ): T | Promise<T> {
        const { bridge, shouldStart } = this.beginSyncTransactionIfNeeded(
            label,
            options
        );
        const finish = (failed: boolean): void => {
            this.finishSyncTransactionIfNeeded(
                bridge,
                shouldStart,
                failed,
                options?.extraAbortGlyphNames
            );
        };
        try {
            const result = fn(bridge);
            if (
                result &&
                typeof (result as PromiseLike<T>).then === 'function'
            ) {
                return Promise.resolve(result).then(
                    (value) => {
                        finish(false);
                        return value;
                    },
                    (error) => {
                        finish(true);
                        throw error;
                    }
                );
            }
            finish(false);
            return result;
        } catch (error) {
            finish(true);
            throw error;
        }
    }
    marqueeInitialPoints: Point[] = [];
    private drawingSelectionStateByKey = new Map<
        string,
        DrawingSelectionState
    >();
    private unlinkedDrawingIdsByGlyphName = new Map<string, Set<string>>();
    private pendingGlyphSwitchSourceDrawingKey: string | null = null;
    private pendingGlyphSwitchSourceDrawing: any | null = null;
    private activePathDrawingSession: ActivePathDrawingSession | null = null;
    private suppressSelectedEndpointCommandSeedUntilCommandRelease: boolean = false;
    private pendingCommandPathEdit: PendingCommandPathEdit | null = null;
    private canvasContextMenuTippy: TippyInstance | null = null;
    private canvasContextMenuTarget: CanvasPathContextTarget | null = null;
    private canvasContextMenuPoint: CanvasPoint | null = null;
    private selectionResizeSnapshot: SelectionResizeSnapshot | null = null;
    /**
     * Preference: show station and drawing guidelines on the canvas.
     * Default false — opt in via Editing View → View menu → Guidelines.
     */
    private readonly PAIRED_DRAWING_VISIBILITY_STORAGE_KEY =
        'editorPairedLayerVisible';
    private readonly CANVAS_CONTEXT_MENU_BACKDROP_CLASS =
        'canvas-context-menu-backdrop';
    constructor(glyphCanvas: GlyphCanvas) {
        this.glyphCanvas = glyphCanvas;
        this.guidelinesVisible = this.loadGuidelinesVisible();
        this.pairedDrawingVisible = this.loadPairedDrawingVisible();
        // An edit refused because the font is read-only shows its reason
        // once, even when it was refused inside a key or pointer handler.
        installReadOnlyRefusalNotices();
        // Undo and redo the engine refused or could not finish are shown.
        installHistoryReplayNotices();
    }
    getDrawingLinkGlyphName(glyphName: string | null = null): string | null {
        const parsed = this.parseGlyphStack();
        const stackGlyphName = parsed.length
            ? parsed[parsed.length - 1].glyphName
            : null;
        const resolvedName =
            glyphName ||
            stackGlyphName ||
            this.currentGlyphName ||
            this.glyphCanvas.getCurrentGlyphName();
        if (!resolvedName || resolvedName === 'undefined') return null;
        return resolvedName;
    }
    private normalizeGlyphStackDrawingId(
        drawingId: string | null | undefined
    ): string {
        if (!drawingId) return OutlineEditor.MISSING_INTERPOLATION_DRAWING_ID;
        return drawingId;
    }
    private isMissingInterpolationDrawingId(
        drawingId: string | null | undefined
    ): boolean {
        return drawingId === OutlineEditor.MISSING_INTERPOLATION_DRAWING_ID;
    }
    private denormalizeGlyphStackDrawingId(
        drawingId: string | null | undefined
    ): string | null {
        if (!drawingId || this.isMissingInterpolationDrawingId(drawingId))
            return null;
        return drawingId;
    }
    private getRootDrawingStackToken(): string | null {
        const parsed = this.parseGlyphStack();
        return (
            parsed[0]?.layerId ??
            (this.isEditingComponent() ? null : this.selectedDrawingId)
        );
    }
    private resolveDrawingLinkGlyphName(
        glyphName: string | null = null
    ): string | null {
        return this.getDrawingLinkGlyphName(glyphName);
    }
    isDrawingLinked(
        drawingId: string | null | undefined,
        glyphName: string | null = null
    ): boolean {
        if (!drawingId) return true;
        const resolvedGlyphName = this.resolveDrawingLinkGlyphName(glyphName);
        if (!resolvedGlyphName) return true;
        return !this.unlinkedDrawingIdsByGlyphName
            .get(resolvedGlyphName)
            ?.has(drawingId);
    }
    areAllDrawingsLinked(
        drawingIds: string[],
        glyphName: string | null = null
    ): boolean {
        return drawingIds.every((drawingId) =>
            this.isDrawingLinked(drawingId, glyphName)
        );
    }
    setDrawingLinked(
        drawingId: string | null | undefined,
        linked: boolean,
        glyphName: string | null = null
    ): void {
        if (!drawingId) return;
        this.setAllDrawingsLinked([drawingId], linked, glyphName);
    }
    setAllDrawingsLinked(
        drawingIds: string[],
        linked: boolean,
        glyphName: string | null = null
    ): void {
        const resolvedGlyphName = this.resolveDrawingLinkGlyphName(glyphName);
        if (!resolvedGlyphName) return;
        const uniqueDrawingIds = Array.from(
            new Set(
                drawingIds.filter(
                    (drawingId): drawingId is string => !!drawingId
                )
            )
        );
        if (uniqueDrawingIds.length === 0) return;
        const unlinkedDrawingIds = new Set(
            this.unlinkedDrawingIdsByGlyphName.get(resolvedGlyphName) || []
        );
        for (const drawingId of uniqueDrawingIds) {
            if (linked) unlinkedDrawingIds.delete(drawingId);
            else unlinkedDrawingIds.add(drawingId);
        }
        if (unlinkedDrawingIds.size === 0) {
            this.unlinkedDrawingIdsByGlyphName.delete(resolvedGlyphName);
            return;
        }
        this.unlinkedDrawingIdsByGlyphName.set(
            resolvedGlyphName,
            unlinkedDrawingIds
        );
    }
    private loadGuidelinesVisible(): boolean {
        return isGuidelinesVisible();
    }
    private loadPairedDrawingVisible(): boolean {
        try {
            return (
                localStorage.getItem(
                    this.PAIRED_DRAWING_VISIBILITY_STORAGE_KEY
                ) === 'true'
            );
        } catch (_error) {
            return false;
        }
    }
    setGuidelinesVisible(visible: boolean): void {
        this.guidelinesVisible = visible;
        if (!visible) {
            this.isDraggingGuide = false;
            this.selectedGuideHandle = null;
            this.hoveredGuideHandle = null;
        }
        persistGuidelinesVisible(visible);
        window.dispatchEvent(
            new CustomEvent('outlineGuidelinesVisibilityChanged', {
                detail: { visible }
            })
        );
        this.glyphCanvas.render();
    }
    toggleGuidelinesVisible(): boolean {
        const nextVisible = !this.guidelinesVisible;
        this.setGuidelinesVisible(nextVisible);
        return nextVisible;
    }
    private getGlyphModelByName(glyphName: string | null): any | null {
        const fontModel = fontManager.currentFont?.fontModel;
        if (!fontModel || !glyphName) return null;
        if (typeof fontModel.findGlyph === 'function')
            return fontModel.findGlyph(glyphName) ?? null;
        return (
            (fontModel.glyphs as any[])?.find(
                (g: any) => g?.name === glyphName
            ) ?? null
        );
    }
    private getGlyphViewByName(
        glyphName: string | null
    ): Glyph | FeatureVariationGlyph | null {
        if (!glyphName) return null;
        return (
            fontManager.currentFont?.fontModel?.resolveGlyphView(glyphName) ||
            null
        );
    }
    private getFeatureVariationDrawingIdsForGlyphName(
        glyphName: string
    ): string[] | undefined {
        const glyph = this.getGlyphViewByName(glyphName);
        if (!(glyph instanceof FeatureVariationGlyph)) return undefined;
        const drawingIds = glyph.drawings
            .map((drawing) => drawing.id)
            .filter((drawingId): drawingId is string => !!drawingId);
        return drawingIds.length ? drawingIds : undefined;
    }
    getAuthoringGlyphName(glyphName: string | null | undefined): string {
        if (!glyphName) return '';
        const featureVariationBaseName =
            parseFeatureVariationGlyphName(glyphName)?.baseName;
        if (
            featureVariationBaseName &&
            this.getGlyphModelByName(featureVariationBaseName)
        )
            return featureVariationBaseName;
        if (this.getGlyphModelByName(glyphName)) return glyphName;
        // Babelfont materializes variations (bracket layers) as *.VAR.n glyphs. That compiled
        // name is never a feature-family selection; it only recovers its source glyph.
        const compiledSourceName = glyphName.replace(/\.VAR\.\d+$/, '');
        if (this.getGlyphModelByName(compiledSourceName))
            return compiledSourceName;
        return glyphName;
    }
    getAuthoringRootGlyphName(): string {
        const stackedGlyphName = this.parseGlyphStack()[0]?.glyphName;
        if (stackedGlyphName) {
            const sourceGlyphName =
                this.getAuthoringGlyphName(stackedGlyphName);
            if (this.getGlyphModelByName(sourceGlyphName)) {
                this.authoringRootGlyphName = sourceGlyphName;
                return sourceGlyphName;
            }
        }
        const sourceGlyphName = this.getAuthoringGlyphName(
            this.glyphCanvas?.getCurrentGlyphName?.()
        );
        if (this.getGlyphModelByName(sourceGlyphName)) {
            this.authoringRootGlyphName = sourceGlyphName;
            return sourceGlyphName;
        }
        return this.authoringRootGlyphName || sourceGlyphName;
    }
    private replaceRootGlyphStackName(rootGlyphName: string): void {
        if (!this.glyphStack) {
            this.buildGlyphStack(rootGlyphName, this.selectedDrawingId, []);
            return;
        }
        const segments = this.glyphStack.split('>');
        const parsedRoot = parseGlyphStackSegment(segments[0]);
        const drawingToken = parsedRoot
            ? `@${parsedRoot.drawingId}`
            : '@undefined';
        segments[0] = `${rootGlyphName}${drawingToken}`;
        this.glyphStack = segments.join('>');
        this.notifyGlyphStackChanged();
    }
    setRootFeatureVariationSelection(
        featureVariationId: string | null,
        options?: {
            clearDrawingSelection?: boolean;
        }
    ): void {
        const glyph = this.getRootGlyphModel();
        const featureVariationIndex = featureVariationId
            ? glyph?.featureVariations?.findIndex(
                  (candidate: any) => candidate.id === featureVariationId
              )
            : -1;
        const rootGlyphName = this.getAuthoringRootGlyphName();
        const stackGlyphName =
            featureVariationIndex !== undefined && featureVariationIndex >= 0
                ? formatFeatureVariationGlyphName(
                      rootGlyphName,
                      featureVariationIndex
                  )
                : rootGlyphName;
        this.rootFeatureVariationSelection =
            featureVariationId &&
            featureVariationIndex !== undefined &&
            featureVariationIndex >= 0
                ? { glyphName: rootGlyphName, featureVariationId }
                : null;
        this.replaceRootGlyphStackName(stackGlyphName);
        if (options?.clearDrawingSelection) {
            this.selectedDrawingId = null;
            this.rebuildGlyphStackWithNewDrawing(
                OutlineEditor.MISSING_INTERPOLATION_DRAWING_ID,
                { rootDrawingId: null }
            );
        }
    }
    selectRootFeatureVariationForDrawing(
        drawingId: string | null | undefined
    ): void {
        const glyph = this.getRootGlyphModel();
        const featureVariation = glyph?.featureVariations?.find(
            (candidate: any) =>
                !!drawingId && candidate.findDrawingById(drawingId)
        );
        this.setRootFeatureVariationSelection(featureVariation?.id || null);
    }
    getSelectedRootFeatureVariationId(): string | null {
        const rootStackGlyphName = this.parseGlyphStack()[0]?.glyphName;
        const rootGlyphName = this.getAuthoringRootGlyphName();
        if (!parseFeatureVariationGlyphName(rootStackGlyphName)) {
            if (this.rootFeatureVariationSelection?.glyphName === rootGlyphName)
                this.rootFeatureVariationSelection = null;
            return null;
        }
        if (this.rootFeatureVariationSelection?.glyphName === rootGlyphName)
            return this.rootFeatureVariationSelection.featureVariationId;
        return this.getRootFeatureVariation()?.id || null;
    }
    private getRootGlyphModel(): any | null {
        return this.getGlyphModelByName(this.getAuthoringRootGlyphName());
    }
    private getCurrentGlyphModel(): any | null {
        const parsed = this.parseGlyphStack();
        const glyphName =
            parsed.length > 0
                ? parsed.length === 1
                    ? this.getAuthoringRootGlyphName()
                    : parsed[parsed.length - 1].glyphName
                : this.getAuthoringRootGlyphName();
        return this.getGlyphModelByName(glyphName);
    }
    private resolveOwningGlyphForDrawing(
        drawingId: string,
        preferredGlyphName?: string | null
    ): { glyphName: string; glyph: any } | null {
        if (!drawingId) return null;
        const parsed = this.parseGlyphStack();
        const currentGlyphName =
            parsed.length > 0
                ? parsed[parsed.length - 1].glyphName
                : this.currentGlyphName ||
                  this.glyphCanvas.getCurrentGlyphName();
        const rootGlyphName =
            parsed[0]?.glyphName ?? this.glyphCanvas.getCurrentGlyphName();
        const candidateGlyphNames = [
            preferredGlyphName,
            currentGlyphName,
            rootGlyphName
        ].filter(
            (glyphName, index, glyphNames): glyphName is string =>
                !!glyphName && glyphNames.indexOf(glyphName) === index
        );
        for (const glyphName of candidateGlyphNames) {
            const glyph = this.getGlyphViewByName(glyphName);
            const drawing = glyph?.findDrawingById?.(drawingId);
            const virtualBackground = drawingId.startsWith('background-')
                ? glyph?.findDrawingById?.(
                      drawingId.slice('background-'.length)
                  )?.backgroundDrawing
                : null;
            if (drawing || virtualBackground?.id === drawingId)
                return { glyphName, glyph };
        }
        return null;
    }
    private getRootDrawingId(): string | null {
        const parsed = this.parseGlyphStack();
        return this.denormalizeGlyphStackDrawingId(
            parsed[0]?.layerId ??
                (this.isEditingComponent() ? null : this.selectedDrawingId)
        );
    }
    private getCurrentDrawingId(): string | null {
        const parsed = this.parseGlyphStack();
        return this.denormalizeGlyphStackDrawingId(
            parsed[parsed.length - 1]?.layerId ?? this.selectedDrawingId
        );
    }
    private resolveDrawingModelForGlyph(
        glyph: any | null,
        drawingId: string | null
    ): any | null {
        if (!drawingId || !glyph) return null;
        const drawing = glyph.findDrawingById?.(drawingId);
        if (drawing) return drawing;
        if (drawingId.startsWith('background-')) {
            return glyph.findDrawingById?.(
                drawingId.slice('background-'.length)
            )?.backgroundDrawing;
        }
        return null;
    }
    private getRootDrawingModel(): any | null {
        return this.resolveDrawingModelForGlyph(
            this.getRootGlyphModel(),
            this.getRootDrawingId()
        );
    }
    private getCurrentDrawingModel(): any | null {
        return this.resolveDrawingModelForGlyph(
            this.getCurrentGlyphModel(),
            this.getCurrentDrawingId()
        );
    }
    isEditingBackgroundDrawing(): boolean {
        return !!this.getCurrentDrawingModel()?.is_background;
    }
    isPairedDrawingVisible(): boolean {
        return this.pairedDrawingVisible;
    }
    getPairedDrawingModel(): any | null {
        const currentDrawing = this.getCurrentDrawingModel();
        return currentDrawing?.backgroundDrawing || null;
    }
    getPairedDrawingGhostPaths(): Array<{
        nodes: Babelfont.Node[];
        closed: boolean;
    }> {
        const pairedDrawing = this.getPairedDrawingModel();
        if (!pairedDrawing) return [];
        const shapes = Array.isArray(pairedDrawing.shapes)
            ? pairedDrawing.shapes
            : pairedDrawing.toJSON?.()?.shapes;
        if (!Array.isArray(shapes) || shapes.length === 0) return [];
        const pendingBackgroundOffsetX = !this.isEditingBackgroundDrawing()
            ? this._pendingSidebearingBackgroundDeltaX
            : 0;
        const paths: Array<{ nodes: Babelfont.Node[]; closed: boolean }> = [];
        const appendPath = (rawNodes: unknown, closed: boolean): void => {
            if (!Array.isArray(rawNodes) || rawNodes.length === 0) return;
            const nodes: Babelfont.Node[] = rawNodes.map((node, index) => {
                const x = Number(node?.x);
                const y = Number(node?.y);
                const nodetype = node?.nodetype ?? node?.type;
                if (
                    !Number.isFinite(x) ||
                    !Number.isFinite(y) ||
                    typeof nodetype !== 'string'
                ) {
                    throw new TypeError(
                        `Invalid paired-drawing node at index ${index}.`
                    );
                }
                return {
                    x: x + pendingBackgroundOffsetX,
                    y,
                    nodetype: nodetype as Babelfont.Node['nodetype'],
                    smooth: node?.smooth === true
                };
            });
            paths.push({ nodes, closed: !!closed });
        };
        for (const shape of shapes) {
            if (
                typeof shape?.isComponent === 'function' &&
                shape.isComponent()
            ) {
                for (const path of shape.asComponent().getTransformedPaths())
                    appendPath(path.nodes, !!path.closed);
                continue;
            }
            if (typeof shape?.isPath === 'function' && shape.isPath()) {
                const path = shape.asPath();
                appendPath(path.nodes, !!path.closed);
                continue;
            }
            const contour = getEditableContour(shape);
            if (contour) appendPath(contour.nodes, contour.closed);
        }
        return paths;
    }
    async toggleBackgroundDrawingEditing(): Promise<boolean> {
        if (!(await this.settleActiveDragBeforeAction())) return false;
        const currentDrawing = this.getCurrentDrawingModel();
        if (!currentDrawing) return false;
        await this.refreshSelectedDrawingWithoutAnimation(
            currentDrawing.backgroundDrawing
        );
        const isEditingBackground = this.isEditingBackgroundDrawing();
        this.glyphCanvas.canvas?.classList.toggle(
            'glyph-canvas-background-editing',
            isEditingBackground
        );
        window.dispatchEvent(
            new CustomEvent('outlineBackgroundDrawingModeChanged', {
                detail: { isEditingBackground }
            })
        );
        return isEditingBackground;
    }
    setPairedDrawingVisible(visible: boolean): void {
        this.pairedDrawingVisible = visible;
        try {
            localStorage.setItem(
                this.PAIRED_DRAWING_VISIBILITY_STORAGE_KEY,
                visible ? 'true' : 'false'
            );
        } catch (_error) {
            // Ignore localStorage access failures.
        }
        window.dispatchEvent(
            new CustomEvent('outlinePairedDrawingVisibilityChanged', {
                detail: { visible }
            })
        );
        this.glyphCanvas.render();
    }
    togglePairedDrawingVisible(): boolean {
        const nextVisible = !this.pairedDrawingVisible;
        this.setPairedDrawingVisible(nextVisible);
        return nextVisible;
    }
    getCurrentDrawingStationId(): string | null {
        return resolveDrawingStationId(this.getCurrentDrawingModel());
    }
    private collectFilteredOutlinePathsForBackground(
        pathData: readonly Babelfont.Path[],
        sourceDrawing: Drawing
    ): Babelfont.Path[] {
        const stationId = resolveDrawingStationId(sourceDrawing);
        const inktrapsEnabled = getInktrapConfig().enabled;

        type CandidateContour = {
            contour: InktrapContour;
            fromPerPathFilter: boolean;
            sourceNodeCount: number;
        };
        const candidates: CandidateContour[] = [];

        for (const copiedPath of pathData) {
            const nodes = Array.isArray(copiedPath.nodes)
                ? copiedPath.nodes
                : [];
            if (!nodes.length) continue;
            const closed = Boolean(copiedPath.closed);
            const fs = copiedPath.format_specific as
                Record<string, unknown> | undefined;
            const expanded =
                expandPenPathContours(nodes as PenNode[], closed, fs) ??
                expandStrokedPathContours(nodes as any, closed, fs);
            if (expanded !== null) {
                for (const c of expanded) {
                    if (!c.nodes.length) continue;
                    candidates.push({
                        contour: {
                            closed: true,
                            nodes: c.nodes.map((n) => ({
                                x: n.x,
                                y: n.y,
                                nodetype: String(n.nodetype),
                                smooth: Boolean(n.smooth)
                            }))
                        },
                        fromPerPathFilter: true,
                        sourceNodeCount: c.nodes.length
                    });
                }
            } else if (inktrapsEnabled && closed) {
                candidates.push({
                    contour: {
                        closed: true,
                        nodes: nodes.map((n) => ({
                            x: n.x,
                            y: n.y,
                            nodetype: String(n.nodetype),
                            smooth: Boolean(n.smooth)
                        }))
                    },
                    fromPerPathFilter: false,
                    sourceNodeCount: nodes.length
                });
            }
        }

        if (!candidates.length) return [];

        const finalContours = inktrapsEnabled
            ? applyInktrapsToContours(
                  candidates.map((c) => c.contour),
                  undefined,
                  stationId
              )
            : candidates.map((c) => c.contour);

        const extraPaths: Babelfont.Path[] = [];
        for (let i = 0; i < finalContours.length; i++) {
            const outContour = finalContours[i];
            if (!outContour?.nodes?.length) continue;
            const cand = candidates[i];
            if (cand && !cand.fromPerPathFilter) {
                // Only emit an extra inktrapped outline for a plain closed path
                // when Automatic Inktraps actually modified its geometry.
                const orig = cand.contour.nodes;
                const next = outContour.nodes;
                let changed = orig.length !== next.length;
                if (!changed) {
                    for (let j = 0; j < orig.length; j++) {
                        if (
                            Math.abs(orig[j].x - next[j].x) > 1e-3 ||
                            Math.abs(orig[j].y - next[j].y) > 1e-3
                        ) {
                            changed = true;
                            break;
                        }
                    }
                }
                if (!changed) continue;
            }
            extraPaths.push(
                expandedContourToPathData({
                    closed: true,
                    nodes: outContour.nodes.map((n) => ({
                        x: n.x,
                        y: n.y,
                        nodetype: n.nodetype,
                        smooth: Boolean(n.smooth)
                    }))
                })
            );
        }
        return extraPaths;
    }
    private async copySelectedShapesToPairedDrawing(): Promise<boolean> {
        if (!(await this.settleActiveDragBeforeAction())) return false;
        const sourceDrawing = this.getCurrentDrawingModel();
        if (!sourceDrawing) return false;
        const targetDrawing = sourceDrawing.backgroundDrawing;
        const selectedShapeIndexes = this.getSelectedShapeIndexes();
        if (selectedShapeIndexes.length === 0) return false;
        const pathData: Babelfont.Path[] = [];
        const componentShapes: Array<{
            reference: string;
            transform?: Babelfont.DecomposedAffine;
            anchor?: string;
            automaticAlignment: boolean;
        }> = [];
        selectedShapeIndexes.forEach((shapeIndex) => {
            const shape = sourceDrawing.shapes?.[shapeIndex];
            if (!shape) return;
            if (shape.isPath?.()) pathData.push(shape.asPath().toJSON());
            else if (shape.isComponent?.()) {
                const component = shape.asComponent();
                componentShapes.push({
                    reference: component.reference,
                    transform: component.transform,
                    anchor: component.anchor,
                    automaticAlignment: !!component.automaticAlignment
                });
            }
        });
        if (pathData.length === 0 && componentShapes.length === 0) return false;
        const filteredOutlinePaths = targetDrawing.is_background
            ? this.collectFilteredOutlinePathsForBackground(
                  pathData,
                  sourceDrawing
              )
            : [];
        const label = targetDrawing.is_background
            ? 'Copy to background'
            : 'Copy to foreground';
        if (!this.checkOutlineWriteAllowed(label)) return false;
        if (
            !this.runProtectedBridgeTransaction(label, () => {
                pathData.forEach((copiedPath) => {
                    const path = targetDrawing.addPath(
                        Boolean(copiedPath.closed)
                    );
                    path.nodes = cloneJsonValue(copiedPath.nodes || []);
                });
                filteredOutlinePaths.forEach((finalPath) => {
                    const path = targetDrawing.addPath(
                        Boolean(finalPath.closed)
                    );
                    path.nodes = cloneJsonValue(finalPath.nodes || []);
                });
                componentShapes.forEach((componentShape) => {
                    const added = targetDrawing.addComponent(
                        componentShape.reference,
                        componentShape.transform
                    );
                    if (componentShape.anchor)
                        added.anchor = componentShape.anchor;
                    if (
                        !targetDrawing.is_background &&
                        componentShape.automaticAlignment
                    )
                        added.automaticAlignment = true;
                });
            })
        )
            return false;
        this.glyphCanvas.render();
        return true;
    }
    private runProtectedBridgeTransaction(
        label: string,
        fn: () => void
    ): boolean {
        const bridge = window.patchSyncEngine;
        try {
            const hasTransaction =
                typeof bridge?.beginTransaction === 'function';
            if (hasTransaction) {
                bridge.beginTransaction(label, null, {
                    compileChangeSource: 'keyboard-outline',
                    compileEditType: null
                });
            }
            let failed = false;
            try {
                fn();
            } catch (error) {
                failed = true;
                throw error;
            } finally {
                this.finishSyncTransactionIfNeeded(
                    bridge,
                    hasTransaction,
                    failed
                );
            }
            return true;
        } catch (error) {
            reportRefusedEdit(error);
            return false;
        }
    }
    private getActiveDrawingContext(): {
        drawing: any;
        glyph: any;
        linkedDrawings: any[];
    } | null {
        const drawing = this.getCurrentDrawingModel();
        const glyph = this.getCurrentGlyphModel();
        if (!drawing || !glyph) return null;
        return {
            drawing,
            glyph,
            linkedDrawings: drawing._getLinkedDrawings?.() || []
        };
    }
    private getSelectedShapeIndexes(): number[] {
        const indexes = new Set<number>();
        for (const point of this.selectedPoints) {
            if (Number.isInteger(point.contourIndex))
                indexes.add(point.contourIndex);
        }
        for (const componentIndex of this.selectedComponents) {
            if (Number.isInteger(componentIndex)) indexes.add(componentIndex);
        }
        return [...indexes].sort((a, b) => a - b);
    }
    private remapSelectionAfterShapeMove(mapping: Map<number, number>): void {
        this.selectedPoints = this.selectedPoints.map((point) => ({
            ...point,
            contourIndex: mapping.get(point.contourIndex) ?? point.contourIndex
        }));
        this.selectedComponents = this.selectedComponents.map(
            (index) => mapping.get(index) ?? index
        );
    }
    canReorderSelectedShapes(): boolean {
        if (!this.active) return false;
        const drawingData = this.getCurrentDrawingDataFromStack();
        if (!drawingData || drawingData.isInterpolated) return false;
        return this.getSelectedShapeIndexes().length > 0;
    }
    moveSelectedShapes(command: ShapeZOrderCommand): boolean {
        if (!this.canReorderSelectedShapes()) return false;
        const ctx = this.getActiveDrawingContext();
        if (!ctx) return false;
        const { drawing: currentDrawing, linkedDrawings } = ctx;
        const indexes = this.getSelectedShapeIndexes();
        const labels: Record<ShapeZOrderCommand, string> = {
            forward: 'Bring Forward',
            backward: 'Send Backward',
            front: 'Bring to Front',
            back: 'Send to Back'
        };
        const label = labels[command];
        if (!this.checkOutlineWriteAllowed(label)) return false;
        const drawingTargets = normalizeWorkerReplayTargets(
            [currentDrawing, ...linkedDrawings].map((drawing) => ({
                glyphName: ctx.glyph.name,
                layerId: String(drawing?.id || '')
            }))
        );
        const prevSelectedPoints = this.cloneSelectedPoints();
        const prevSelectedComponents = [...this.selectedComponents];
        let mapping: Map<number, number> = new Map();
        let moved: boolean;
        try {
            moved = this.withSyncTransaction(label, () => {
                withSuppressedModelRecording(() => {
                    mapping = currentDrawing.moveShapes(indexes, command);
                });
                const changed = [...mapping.entries()].some(
                    ([from, to]) => from !== to
                );
                if (!changed) return false;
                this.remapSelectionAfterShapeMove(mapping);
                this.syncCurrentExactDrawingDataFromModel();
                this.commitStructuralOutlineChange(label, {
                    reuseTransaction: true,
                    layerTargets: drawingTargets.length
                        ? drawingTargets
                        : undefined
                });
                return true;
            });
        } catch (error) {
            this.selectedPoints = prevSelectedPoints;
            this.selectedComponents = prevSelectedComponents;
            recoverRefusedEdit(this, error, { hitDetect: true });
            return false;
        }
        if (!moved) return false;
        this.performHitDetection(null);
        this.glyphCanvas.updatePropertyPanel();
        this.glyphCanvas.render();
        return true;
    }
    private recoverFromRefusedEdit(
        error: unknown,
        options?: {
            rethrowInTransaction?: boolean;
            hitDetect?: boolean;
            reportBeforeSync?: boolean;
        }
    ): void {
        if (
            options?.rethrowInTransaction &&
            this.getSyncTransactionBridge()?.inTransaction
        )
            throw error;
        if (options?.reportBeforeSync) reportRefusedEdit(error);
        this.syncCurrentExactDrawingDataFromModel();
        if (options?.hitDetect) this.performHitDetection(null);
        if (!options?.reportBeforeSync) reportRefusedEdit(error);
        this.glyphCanvas?.updatePropertyPanel?.();
        this.glyphCanvas?.render?.();
    }
    private getSelectedPathShapeIndexes(currentDrawing: any): number[] {
        const indexes = new Set<number>(
            this.selectedPoints
                .map((point) => point.contourIndex)
                .filter((index) =>
                    Boolean(currentDrawing.shapes?.[index]?.isPath?.())
                )
        );
        if (
            this.selectedPenPoint &&
            currentDrawing.shapes?.[
                this.selectedPenPoint.contourIndex
            ]?.isPath?.()
        ) {
            indexes.add(this.selectedPenPoint.contourIndex);
        }
        return [...indexes];
    }
    private getActiveDrawingSourceTargets(): {
        activeDrawingId: string | null;
        sourceTargets: { glyphName: string; layerId: string }[];
    } {
        const activeDrawingId = this.getCurrentDrawingId();
        const glyphName =
            this.parseGlyphStack().slice(-1)[0]?.glyphName ??
            this.glyphCanvas.getCurrentGlyphName();
        return {
            activeDrawingId,
            sourceTargets:
                activeDrawingId && glyphName
                    ? [{ glyphName, layerId: activeDrawingId }]
                    : []
        };
    }
    private runDrawingStructuralMutation(
        label: string,
        glyph: { name: string },
        drawings: any[],
        mutate: () => boolean,
        options?: {
            onWriteDisallowed?: 'panel' | 'revert' | 'none';
            renderAfter?: boolean;
        }
    ): boolean {
        if (!this.checkOutlineWriteAllowed(label)) {
            if (options?.onWriteDisallowed === 'revert') {
                this.syncCurrentExactDrawingDataFromModel();
                this.glyphCanvas.render();
            } else if (options?.onWriteDisallowed !== 'none') {
                this.glyphCanvas.updatePropertyPanel();
            }
            return false;
        }
        let changed: boolean;
        try {
            changed = this.withSyncTransaction(label, () => {
                if (!mutate()) return false;
                this.syncCurrentExactDrawingDataFromModel();
                this.commitStructuralOutlineChange(label, {
                    reuseTransaction: true,
                    layerTargets: normalizeWorkerReplayTargets(
                        drawings.map((drawing) => ({
                            glyphName: glyph.name,
                            layerId: String(drawing?.id || '')
                        }))
                    )
                });
                return true;
            });
        } catch (error) {
            recoverRefusedEdit(this, error);
            return false;
        }
        if (!changed) return false;
        if (options?.renderAfter !== false) {
            this.glyphCanvas.updatePropertyPanel();
            this.glyphCanvas.render();
        }
        return true;
    }
    private runSelectedPathsMutation(
        previewReason: string,
        label: string,
        mutate: (args: {
            ctx: NonNullable<
                ReturnType<OutlineEditor['getActiveDrawingContext']>
            >;
            drawings: Drawing[];
            pathShapeIndexes: number[];
        }) => boolean
    ): boolean {
        if (this._keyboardPreviewCommitState?.kind === 'pending')
            this.commitPendingKeyboardPreviewNow(previewReason);
        const ctx = this.getActiveDrawingContext();
        const drawingData = this.getCurrentDrawingDataFromStack();
        if (!ctx || drawingData?.isInterpolated) return false;
        const pathShapeIndexes = this.getSelectedPathShapeIndexes(ctx.drawing);
        if (pathShapeIndexes.length === 0) return false;
        const drawings = [ctx.drawing, ...ctx.linkedDrawings];
        return this.runDrawingStructuralMutation(
            label,
            ctx.glyph,
            drawings,
            () => mutate({ ctx, drawings, pathShapeIndexes })
        );
    }
    setSelectedPathsSubtraction(enabled: boolean): boolean {
        return this.runSelectedPathsMutation(
            'path-subtraction',
            enabled ? 'Subtract paths' : 'Clear path subtraction',
            ({ drawings, pathShapeIndexes }) => {
                let didChange = false;
                for (const drawing of drawings) {
                    for (const shapeIndex of pathShapeIndexes) {
                        const shape = drawing.shapes?.[shapeIndex];
                        if (!shape?.isPath?.()) continue;
                        const path = shape.asPath();
                        if (path.boolean.isSubtraction === enabled) continue;
                        path.boolean.isSubtraction = enabled;
                        didChange = true;
                    }
                }
                return didChange;
            }
        );
    }
    setSelectedPathsStroke(patch: PathStrokePatch | null): boolean {
        return this.runSelectedPathsMutation(
            'path-stroke',
            patch === null ? 'Clear path stroke' : 'Edit path stroke',
            ({ drawings, pathShapeIndexes }) => {
                let didChange = false;
                for (const drawing of drawings) {
                    for (const shapeIndex of pathShapeIndexes) {
                        const shape = drawing.shapes?.[shapeIndex];
                        if (!shape?.isPath?.()) continue;
                        shape.asPath()._applyStrokePatch(patch);
                        didChange = true;
                    }
                }
                return didChange;
            }
        );
    }
    expandSelectedPathsStroke(): boolean {
        return this.runSelectedPathsMutation(
            'path-stroke-expand',
            'Expand stroke',
            ({ ctx, drawings, pathShapeIndexes }) => {
                const selectedSet = new Set(pathShapeIndexes);
                let didChange = false;
                for (const drawing of drawings) {
                    const shapes = drawing.shapes || [];
                    const replacements: Array<{
                        index: number;
                        contours: ReturnType<typeof expandStrokedPathContours>;
                    }> = [];
                    for (let i = 0; i < shapes.length; i++) {
                        if (!selectedSet.has(i)) continue;
                        const shape = shapes[i];
                        if (!shape?.isPath?.()) continue;
                        const path = shape.asPath();
                        if (!path.stroke.enabled) continue;
                        const nodes = (path.nodes || []).map(
                            (n: {
                                x: number;
                                y: number;
                                nodetype: string;
                                format_specific?: Record<string, unknown>;
                            }) => ({
                                x: n.x,
                                y: n.y,
                                nodetype: n.nodetype,
                                format_specific: n.format_specific
                            })
                        );
                        const expanded = expandStrokedPathContours(
                            nodes,
                            path.closed !== false,
                            path.format_specific
                        );
                        if (expanded && expanded.length > 0) {
                            replacements.push({ index: i, contours: expanded });
                        }
                    }
                    if (!replacements.length) continue;
                    withSuppressedModelRecording(() => {
                        for (let r = replacements.length - 1; r >= 0; r--) {
                            const { index, contours } = replacements[r];
                            drawing.removeShape(index);
                            let insertAt = index;
                            for (const c of contours || []) {
                                drawing.insertShapeAt(
                                    insertAt++,
                                    expandedContourToPathData(c)
                                );
                            }
                        }
                    });
                    if (drawing === ctx.drawing) {
                        const newSelected: Array<{
                            contourIndex: number;
                            nodeIndex: number;
                        }> = [];
                        let shift = 0;
                        for (const { index, contours } of replacements) {
                            const baseIndex = index + shift;
                            const list = contours || [];
                            for (let cIdx = 0; cIdx < list.length; cIdx++) {
                                const contourIndex = baseIndex + cIdx;
                                const nodeCount = list[cIdx].nodes.length;
                                for (let nIdx = 0; nIdx < nodeCount; nIdx++) {
                                    newSelected.push({
                                        contourIndex,
                                        nodeIndex: nIdx
                                    });
                                }
                            }
                            shift += list.length - 1;
                        }
                        this.selectedPoints = newSelected;
                    }
                    didChange = true;
                }
                return didChange;
            }
        );
    }
    /**
     * Resolve the Glyphs 4 `(ownerNodeIndex, t)` storage slot for a pen point
     * sitting directly on `nodeIndex`:
     * - On closed paths or `ocIdx >= 1` on open paths: `(nodeIndex, 1.0)` (end of incoming segment).
     * - On `ocIdx == 0` of an open path (start node, no incoming segment): `(secondOnCurveNodeIndex, 0.0)`.
     */
    resolveNodePenPointAnchor(
        path: {
            closed?: boolean;
            nodes?: Array<{ nodetype: string }>;
        },
        nodeIndex: number
    ): { ownerNodeIndex: number; t: number } | null {
        const nodes = path.nodes || [];
        const node = nodes[nodeIndex];
        if (!node || node.nodetype === 'OffCurve') return null;
        if (path.closed !== false) {
            return { ownerNodeIndex: nodeIndex, t: 1 };
        }
        let firstOn = -1;
        let secondOn = -1;
        for (let i = 0; i < nodes.length; i++) {
            if (nodes[i].nodetype !== 'OffCurve') {
                if (firstOn < 0) firstOn = i;
                else {
                    secondOn = i;
                    break;
                }
            }
        }
        if (nodeIndex === firstOn) {
            return secondOn >= 0 ? { ownerNodeIndex: secondOn, t: 0 } : null;
        }
        return { ownerNodeIndex: nodeIndex, t: 1 };
    }
    /**
     * Add, update, or clear a Glyphs 4 pen point on the active `selectedPenPoint`
     * or on the currently selected on-curve nodes of a stroked path.
     */
    setSelectedNodesPenPoint(
        patch: {
            width?: number | null;
            height?: number | null;
            angle?: number | null;
            position?: number | null;
            progIn?: number | null;
            progOut?: number | null;
        } | null
    ): boolean {
        if (this._keyboardPreviewCommitState?.kind === 'pending')
            this.commitPendingKeyboardPreviewNow('node-pen-point');
        const ctx = this.getActiveDrawingContext();
        const drawingData = this.getCurrentDrawingDataFromStack();
        if (!ctx || drawingData?.isInterpolated) return false;

        const targets: Array<{
            contourIndex: number;
            ownerNodeIndex: number;
            t: number;
        }> = [];
        if (this.selectedPenPoint) {
            const shape =
                ctx.drawing.shapes?.[this.selectedPenPoint.contourIndex];
            if (shape?.isPath?.() && shape.asPath().stroke.enabled) {
                targets.push({
                    contourIndex: this.selectedPenPoint.contourIndex,
                    ownerNodeIndex: this.selectedPenPoint.nodeIndex,
                    t: this.selectedPenPoint.t
                });
            }
        }
        if (!targets.length) {
            for (const pt of this.selectedPoints) {
                const shape = ctx.drawing.shapes?.[pt.contourIndex];
                if (!shape?.isPath?.()) continue;
                const path = shape.asPath();
                if (!path.stroke.enabled) continue;
                const anchor = this.resolveNodePenPointAnchor(
                    path,
                    pt.nodeIndex
                );
                if (anchor) {
                    targets.push({
                        contourIndex: pt.contourIndex,
                        ownerNodeIndex: anchor.ownerNodeIndex,
                        t: anchor.t
                    });
                }
            }
        }
        if (!targets.length) return false;
        const drawings = [ctx.drawing, ...ctx.linkedDrawings];
        return this.runDrawingStructuralMutation(
            patch === null ? 'Clear pen point' : 'Edit pen point',
            ctx.glyph,
            drawings,
            () => {
                let didChange = false;
                for (const drawing of drawings) {
                    for (const { contourIndex, ownerNodeIndex, t } of targets) {
                        const shape = drawing.shapes?.[contourIndex];
                        if (!shape?.isPath?.()) continue;
                        const node = shape.asPath().nodes?.[ownerNodeIndex];
                        if (!node || node.nodetype === 'OffCurve') continue;
                        const existing = node.penPoints.find(
                            (pp: { t: number }) => Math.abs(pp.t - t) < 1e-4
                        );
                        if (patch === null) {
                            if (existing) {
                                existing.remove();
                                didChange = true;
                            }
                        } else if (existing) {
                            existing.set(patch);
                            didChange = true;
                        } else {
                            node.addPenPoint({ t, ...patch });
                            didChange = true;
                        }
                    }
                }
                if (didChange && patch === null) this.selectedPenPoint = null;
                return didChange;
            }
        );
    }
    /**
     * Insert a new Glyphs 4 pen point at `(contourIndex, ownerNodeIndex, t)` on
     * a stroked path and select it.
     */
    addPenPointAtSegmentParam(
        contourIndex: number,
        ownerNodeIndex: number,
        t: number
    ): boolean {
        const ctx = this.getActiveDrawingContext();
        const drawingData = this.getCurrentDrawingDataFromStack();
        if (!ctx || drawingData?.isInterpolated) return false;
        const shape = ctx.drawing.shapes?.[contourIndex];
        if (!shape?.isPath?.()) return false;
        const path = shape.asPath();
        if (!path.stroke.enabled) return false;
        const baseW = path.stroke.width ?? 40;
        const tc = Math.round(Math.max(0, Math.min(1, t)) * 1000) / 1000;
        const drawings = [ctx.drawing, ...ctx.linkedDrawings];
        return this.runDrawingStructuralMutation(
            'Add pen point',
            ctx.glyph,
            drawings,
            () => {
                for (const drawing of drawings) {
                    const sh = drawing.shapes?.[contourIndex];
                    if (!sh?.isPath?.()) continue;
                    const nd = sh.asPath().nodes?.[ownerNodeIndex];
                    if (!nd || nd.nodetype === 'OffCurve') continue;
                    nd.addPenPoint({ t: tc, width: baseW });
                }
                this.selectedPenPoint = {
                    contourIndex,
                    nodeIndex: ownerNodeIndex,
                    t: tc
                };
                this.selectedPoints = [];
                this.selectedAnchors = [];
                this.selectedComponents = [];
                this.selectedGuideHandle = null;
                return true;
            },
            { onWriteDisallowed: 'none' }
        );
    }
    selectedPenPoint: {
        contourIndex: number;
        nodeIndex: number;
        t: number;
    } | null = null;
    hoveredPenPointHandle: {
        contourIndex: number;
        nodeIndex: number;
        penPointIndex: number | null;
        side: 'left' | 'right' | 'center';
        t: number;
        handle: PenPointHandleGeometry;
    } | null = null;
    draggingPenPoint: {
        contourIndex: number;
        nodeIndex: number;
        penPointIndex: number | null;
        side: 'left' | 'right' | 'center';
        origT: number;
        t: number;
        center: { x: number; y: number };
        tangent: { x: number; y: number };
        origWidth: number;
        origHeight: number | null;
        origPos: number;
        origAngle: number;
        origProgIn: number;
        origProgOut: number;
        mode: 'width' | 'asymmetric' | 'angle' | 'slide';
        lastWidth: number;
        lastPos: number;
        lastAngle: number;
        moved: boolean;
    } | null = null;
    private updateHoveredPenPointHandle(): void {
        const prev = this.hoveredPenPointHandle;
        let next: typeof this.hoveredPenPointHandle = null;
        if (!this.draggingPenPoint) {
            const currentDrawingData = this.getCurrentDrawingDataFromStack();
            if (
                currentDrawingData?.shapes &&
                !currentDrawingData.isInterpolated
            ) {
                const { glyphX, glyphY } =
                    this.transformMouseToComponentSpace();
                const scale = Math.max(
                    0.05,
                    this.glyphCanvas.viewportManager?.scale || 1
                );
                const hitRadius = 12 / scale;
                let bestDist = hitRadius;
                for (let ci = 0; ci < currentDrawingData.shapes.length; ci++) {
                    const shape = currentDrawingData.shapes[ci] as any;
                    if (!shape || 'reference' in shape || 'Component' in shape)
                        continue;
                    const nodes = shape.nodes || shape.Path?.nodes;
                    if (!Array.isArray(nodes) || !nodes.length) continue;
                    const closed = Boolean(shape.closed ?? shape.Path?.closed);
                    const fs =
                        shape.format_specific ?? shape.Path?.format_specific;
                    const handles = evaluatePathPenPointHandles(
                        nodes,
                        closed,
                        fs
                    );
                    for (const h of handles) {
                        for (const side of ['left', 'right'] as const) {
                            const pt = side === 'left' ? h.left : h.right;
                            const d = Math.hypot(glyphX - pt.x, glyphY - pt.y);
                            if (d < bestDist) {
                                bestDist = d;
                                next = {
                                    contourIndex: ci,
                                    nodeIndex: h.nodeIndex,
                                    penPointIndex: h.penPointIndex,
                                    side,
                                    t: h.t,
                                    handle: h
                                };
                            }
                        }
                        // Allow grabbing the center ring of mid-segment pen points to slide `t`
                        if (h.t > 0.02 && h.t < 0.98) {
                            const dc = Math.hypot(
                                glyphX - h.center.x,
                                glyphY - h.center.y
                            );
                            if (dc < bestDist) {
                                bestDist = dc;
                                next = {
                                    contourIndex: ci,
                                    nodeIndex: h.nodeIndex,
                                    penPointIndex: h.penPointIndex,
                                    side: 'center',
                                    t: h.t,
                                    handle: h
                                };
                            }
                        }
                    }
                }
            }
        }
        const changed =
            prev?.contourIndex !== next?.contourIndex ||
            prev?.nodeIndex !== next?.nodeIndex ||
            prev?.penPointIndex !== next?.penPointIndex ||
            prev?.side !== next?.side ||
            prev?.t !== next?.t;
        this.hoveredPenPointHandle = next;
        if (changed) this.glyphCanvas.render();
    }
    private beginPenPointDrag(e: MouseEvent): void {
        const hit = this.hoveredPenPointHandle;
        if (!hit) return;
        const mode: 'width' | 'asymmetric' | 'angle' | 'slide' =
            hit.side === 'center'
                ? 'slide'
                : e.altKey
                  ? 'angle'
                  : e.shiftKey
                    ? 'asymmetric'
                    : 'width';
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const shape = currentDrawingData?.shapes?.[hit.contourIndex] as any;
        const node = (shape?.nodes || shape?.Path?.nodes)?.[hit.nodeIndex];
        const existingPps = readNodePenPoints(node?.format_specific);
        const existingPp =
            hit.penPointIndex !== null ? existingPps[hit.penPointIndex] : null;
        this.draggingPenPoint = {
            contourIndex: hit.contourIndex,
            nodeIndex: hit.nodeIndex,
            penPointIndex: hit.penPointIndex,
            side: hit.side,
            origT: hit.t,
            t: hit.t,
            center: hit.handle.center,
            tangent: hit.handle.tangent,
            origWidth: hit.handle.width,
            origHeight: existingPp?.height ?? null,
            origPos: hit.handle.position,
            origAngle: hit.handle.angle,
            origProgIn: hit.handle.progIn ?? 1,
            origProgOut: hit.handle.progOut ?? 1,
            mode,
            lastWidth: hit.handle.width,
            lastPos: hit.handle.position,
            lastAngle: hit.handle.angle,
            moved: false
        };
        this.selectedPenPoint = {
            contourIndex: hit.contourIndex,
            nodeIndex: hit.nodeIndex,
            t: hit.t
        };
        this.selectedPoints = [];
        this.selectedAnchors = [];
        this.selectedComponents = [];
        this.selectedGuideHandle = null;
        this.glyphCanvas.updatePropertyPanel();
        this.glyphCanvas.render();
    }
    private projectPointOntoIncomingSegment(
        nodes: Array<{ x: number; y: number; nodetype: string }>,
        closed: boolean,
        endNodeIndex: number,
        gx: number,
        gy: number
    ): number {
        const n = nodes.length;
        if (n < 2) return 0.5;
        // Walk backward from endNodeIndex to find the previous on-curve node & off-curves
        const offs: Array<{ x: number; y: number }> = [];
        let startIdx = -1;
        for (let step = 1; step <= n; step++) {
            const idx = closed
                ? (endNodeIndex - step + n) % n
                : endNodeIndex - step;
            if (idx < 0) break;
            if (nodes[idx].nodetype === 'OffCurve') {
                offs.unshift({ x: nodes[idx].x, y: nodes[idx].y });
            } else {
                startIdx = idx;
                break;
            }
        }
        if (startIdx < 0) return 0.5;
        const p0 = nodes[startIdx];
        const p1 = nodes[endNodeIndex];
        let bestT = 0.5;
        let bestD2 = Infinity;
        const STEPS = 48;
        for (let i = 0; i <= STEPS; i++) {
            const t = i / STEPS;
            let px: number;
            let py: number;
            if (offs.length === 2) {
                const u = 1 - t;
                px =
                    u * u * u * p0.x +
                    3 * u * u * t * offs[0].x +
                    3 * u * t * t * offs[1].x +
                    t * t * t * p1.x;
                py =
                    u * u * u * p0.y +
                    3 * u * u * t * offs[0].y +
                    3 * u * t * t * offs[1].y +
                    t * t * t * p1.y;
            } else {
                px = p0.x + (p1.x - p0.x) * t;
                py = p0.y + (p1.y - p0.y) * t;
            }
            const d2 = (px - gx) ** 2 + (py - gy) ** 2;
            if (d2 < bestD2) {
                bestD2 = d2;
                bestT = t;
            }
        }
        const snapped = bestT < 0.015 ? 0 : bestT > 0.985 ? 1 : bestT;
        return Math.round(Math.max(0, Math.min(1, snapped)) * 1000) / 1000;
    }
    private handlePenPointDrag(e: MouseEvent): void {
        const drag = this.draggingPenPoint;
        if (!drag) return;
        const rect = this.canvas!.getBoundingClientRect();
        this.glyphCanvas.mouseX = e.clientX - rect.left;
        this.glyphCanvas.mouseY = e.clientY - rect.top;
        const { glyphX, glyphY } = this.transformMouseToComponentSpace();

        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const shape = currentDrawingData?.shapes?.[drag.contourIndex] as any;
        const nodes = shape?.nodes || shape?.Path?.nodes;
        const node = nodes?.[drag.nodeIndex];

        let nextT = drag.t;
        let nextW = drag.origWidth;
        let nextPos = drag.origPos;
        let nextAngle = drag.origAngle;

        if (drag.mode === 'slide') {
            if (Array.isArray(nodes)) {
                const closed = Boolean(shape?.closed ?? shape?.Path?.closed);
                nextT = this.projectPointOntoIncomingSegment(
                    nodes,
                    closed,
                    drag.nodeIndex,
                    glyphX,
                    glyphY
                );
            }
        } else {
            const vx = glyphX - drag.center.x;
            const vy = glyphY - drag.center.y;
            const nx = -drag.tangent.y;
            const ny = drag.tangent.x;
            const sign = drag.side === 'left' ? 1 : -1;

            if (drag.mode === 'angle' || e.altKey) {
                const baseAngle = Math.atan2(ny * sign, nx * sign);
                const curAngle = Math.atan2(vy, vx);
                let deg = ((curAngle - baseAngle) * 180) / Math.PI;
                while (deg > 180) deg -= 360;
                while (deg < -180) deg += 360;
                if (e.shiftKey) deg = Math.round(deg / 15) * 15;
                nextAngle = Math.round(deg * 10) / 10;
            } else {
                const rad = (drag.origAngle * Math.PI) / 180;
                const ca = Math.cos(rad);
                const sa = Math.sin(rad);
                const dx = nx * ca - ny * sa;
                const dy = nx * sa + ny * ca;
                const proj = (vx * dx + vy * dy) * sign;
                if (drag.mode === 'asymmetric' || e.shiftKey) {
                    const otherDist =
                        drag.side === 'left'
                            ? drag.origWidth * (1 - drag.origPos)
                            : drag.origWidth * drag.origPos;
                    const thisDist = Math.max(0, proj);
                    nextW = Math.max(
                        1,
                        Math.round((thisDist + otherDist) * 10) / 10
                    );
                    nextPos =
                        drag.side === 'left'
                            ? Math.max(0, Math.min(1, thisDist / nextW))
                            : Math.max(0, Math.min(1, otherDist / nextW));
                    nextPos = Math.round(nextPos * 1000) / 1000;
                } else {
                    const ratio =
                        drag.side === 'left'
                            ? Math.max(0.05, drag.origPos)
                            : Math.max(0.05, 1 - drag.origPos);
                    nextW = Math.max(
                        1,
                        Math.round((Math.max(0.5, proj) / ratio) * 10) / 10
                    );
                }
            }
        }

        const prevT = drag.t;
        drag.t = nextT;
        drag.lastWidth = nextW;
        drag.lastPos = nextPos;
        drag.lastAngle = nextAngle;
        drag.moved = true;
        if (this.selectedPenPoint) {
            this.selectedPenPoint = {
                contourIndex: drag.contourIndex,
                nodeIndex: drag.nodeIndex,
                t: nextT
            };
        }

        // Live preview mutation directly on currentDrawingData
        if (node) {
            const existing = readNodePenPoints(node.format_specific);
            const nextSpec: Record<string, number> = {
                t: nextT,
                width: nextW
            };
            if (drag.origHeight !== null) nextSpec.height = drag.origHeight;
            if (Math.abs(nextAngle) > 1e-4) nextSpec.angle = nextAngle;
            if (Math.abs(nextPos - 0.5) > 1e-4) nextSpec.strokePos = nextPos;
            if (Math.abs(drag.origProgIn - 1) > 1e-4)
                nextSpec.progIn = drag.origProgIn;
            if (Math.abs(drag.origProgOut - 1) > 1e-4)
                nextSpec.progOut = drag.origProgOut;
            const updated = existing.map((s) => ({ ...s })) as Array<
                Record<string, number>
            >;
            const idx = updated.findIndex(
                (s) => Math.abs((s.t ?? 0) - prevT) < 1e-4
            );
            if (idx >= 0) updated[idx] = nextSpec;
            else updated.push(nextSpec);
            updated.sort((a, b) => (a.t ?? 0) - (b.t ?? 0));
            const nextFs = { ...(node.format_specific || {}) };
            const nextUd = {
                ...((nextFs[GLYPHS_USER_DATA_KEY] as Record<string, unknown>) ||
                    {}),
                [PEN_POINTS_KEY]: updated
            };
            nextFs[GLYPHS_USER_DATA_KEY] = nextUd;
            node.format_specific = nextFs;
        }
        this.glyphCanvas.render();
    }
    private finishPenPointDrag(): void {
        const drag = this.draggingPenPoint;
        this.draggingPenPoint = null;
        try {
            if (!drag || !drag.moved) {
                this.glyphCanvas.render();
                return;
            }
            const ctx = this.getActiveDrawingContext();
            if (!ctx) {
                this.syncCurrentExactDrawingDataFromModel();
                this.glyphCanvas.render();
                return;
            }
            const drawings = [ctx.drawing, ...ctx.linkedDrawings];
            this.runDrawingStructuralMutation(
                'Edit pen point',
                ctx.glyph,
                drawings,
                () => {
                    for (const drawing of drawings) {
                        const shape = drawing.shapes?.[drag.contourIndex];
                        if (!shape?.isPath?.()) continue;
                        const node = shape.asPath().nodes?.[drag.nodeIndex];
                        if (!node || node.nodetype === 'OffCurve') continue;
                        const patch = {
                            t: drag.t,
                            width: drag.lastWidth,
                            ...(drag.origHeight !== null
                                ? { height: drag.origHeight }
                                : {}),
                            angle: drag.lastAngle,
                            position: drag.lastPos,
                            progIn: drag.origProgIn,
                            progOut: drag.origProgOut
                        };
                        const existing = node.penPoints.find(
                            (pp: { t: number }) =>
                                Math.abs(pp.t - drag.origT) < 1e-4
                        );
                        if (existing) existing.set(patch);
                        else node.addPenPoint(patch);
                    }
                    this.selectedPenPoint = {
                        contourIndex: drag.contourIndex,
                        nodeIndex: drag.nodeIndex,
                        t: drag.t
                    };
                    return true;
                },
                { onWriteDisallowed: 'revert' }
            );
        } finally {
            this.flushPendingRemoteRefreshAfterDrag();
        }
    }
    /**
     * Replace the selected closed paths with a linesweeper boolean.
     * Runs on the active drawing and every linked sibling. Asks first when the
     * results would not share a contour structure.
     */
    async applySelectedPathBoolean(op: PathBooleanOp): Promise<boolean> {
        if (this.pathBooleanInFlight || !this.active) return false;
        await this.flushKeyboardPreviewIfBusy({
            includeDragCommitInFlight: true
        });
        if (!this.active) return false;
        const ctx = this.getActiveDrawingContext();
        const drawingData = this.getCurrentDrawingDataFromStack();
        if (!ctx || !ctx.glyph.name || drawingData?.isInterpolated)
            return false;
        const currentDrawing = ctx.drawing;
        const currentGlyph = ctx.glyph;
        const pathShapeIndexes = this.getSelectedPathShapeIndexes(
            currentDrawing
        ).sort((a, b) => a - b);
        if (
            pathShapeIndexes.length < 2 ||
            pathShapeIndexes.some(
                (index) =>
                    currentDrawing.shapes?.[index]?.asPath?.().closed === false
            )
        )
            return false;
        const drawings = [currentDrawing, ...ctx.linkedDrawings];
        const serialized = drawings.map((drawing) =>
            this.serializeBooleanPaths(drawing, pathShapeIndexes)
        );
        if (serialized.some((paths) => paths === null)) {
            window.alert?.(
                'A linked drawing does not have closed paths at the same indexes.'
            );
            return false;
        }
        const pathSets = serialized as BooleanPathJson[][];
        const resolveValidatedLiveDrawings = this.captureSelectedPathSnapshot(
            currentGlyph,
            drawings,
            pathShapeIndexes,
            true
        );
        this.pathBooleanInFlight = true;
        try {
            let results: BooleanPathJson[][];
            try {
                results = await window.fontCompilation.requestBooleanOpPaths(
                    op,
                    pathSets
                );
            } catch (error) {
                const message =
                    error instanceof Error ? error.message : String(error);
                window.alert?.(message);
                return false;
            }
            let liveDrawings = resolveValidatedLiveDrawings();
            if (!liveDrawings) return false;
            if (!booleanResultsMatch(results)) {
                const proceed = await showProceedDialog(
                    'Incompatible outlines',
                    'This boolean will make the linked drawings incompatible, so they will no longer interpolate.'
                );
                if (!proceed) return false;
                liveDrawings = resolveValidatedLiveDrawings();
                if (!liveDrawings) return false;
            }
            const label = pathBooleanLabel(op);
            if (!this.checkOutlineWriteAllowed(label)) return false;
            const insertAt = pathShapeIndexes[0];
            try {
                this.withSyncTransaction(
                    label,
                    () => {
                        withSuppressedModelRecording(() => {
                            liveDrawings!.forEach((drawing, drawingIndex) => {
                                const produced = results[drawingIndex] || [];
                                for (const shapeIndex of [
                                    ...pathShapeIndexes
                                ].reverse())
                                    drawing.removeShape(shapeIndex);
                                produced.forEach((path, offset) => {
                                    drawing.insertShapeAt(
                                        insertAt + offset,
                                        this.booleanPathToShape(path)
                                    );
                                });
                            });
                        });
                        this.syncCurrentExactDrawingDataFromModel();
                        this.selectedPoints = [];
                        const activeResult = results[0] || [];
                        activeResult.forEach((path, offset) => {
                            const contourIndex = insertAt + offset;
                            path.nodes.forEach((_node, nodeIndex) => {
                                this.selectedPoints.push({
                                    contourIndex,
                                    nodeIndex
                                });
                            });
                        });
                        this.commitStructuralOutlineChange(label, {
                            reuseTransaction: true,
                            layerTargets: normalizeWorkerReplayTargets(
                                liveDrawings!.map((drawing) => ({
                                    glyphName: currentGlyph.name,
                                    layerId: String(drawing?.id || '')
                                }))
                            )
                        });
                    },
                    {
                        compileChangeSource: 'keyboard-outline',
                        compileEditType: null,
                        extraAbortGlyphNames: [currentGlyph.name]
                    }
                );
            } catch (error) {
                this.selectedPoints = [];
                recoverRefusedEdit(this, error, { hitDetect: true });
                return false;
            }
            this.performHitDetection(null);
            this.glyphCanvas.updatePropertyPanel();
            this.glyphCanvas.render();
            return true;
        } finally {
            this.pathBooleanInFlight = false;
        }
    }
    private captureSelectedPathSnapshot(
        glyph: any,
        drawings: any[],
        pathShapeIndexes: number[],
        includeLinkedDrawings: boolean
    ): () => any[] | null {
        const backingOf = (obj: any) => obj?.data ?? obj;
        const glyphBackingOf = (targetGlyph: any) =>
            targetGlyph?.data ?? targetGlyph?.sourceGlyph?.data ?? targetGlyph;
        const windowFontAtStart = window.currentFontModel;
        const fontAtStart =
            (fontManager.currentFontId
                ? fontManager.currentFont?.fontModel
                : null) ?? windowFontAtStart;
        const expectedGlyphBacking = glyphBackingOf(glyph);
        const expectedGlyphName = glyph?.name;
        const expectedGlyphId = glyph?.id;
        const expectedDrawingIds = drawings.map((drawing) => drawing.id);
        const expectedDrawingBackings = drawings.map((drawing) =>
            backingOf(drawing)
        );
        const expectedShapeBackings = drawings.map((drawing) =>
            pathShapeIndexes.map((index) => backingOf(drawing.shapes?.[index]))
        );
        return () => {
            const currentWindowFont = window.currentFontModel;
            const currentFont =
                (fontManager.currentFontId
                    ? fontManager.currentFont?.fontModel
                    : null) ?? currentWindowFont;
            if (
                currentFont !== fontAtStart ||
                currentWindowFont !== windowFontAtStart ||
                !this.active
            )
                return null;
            const liveDrawingData = this.getCurrentDrawingDataFromStack();
            const liveCtx = this.getActiveDrawingContext();
            if (
                !liveCtx ||
                liveDrawingData?.isInterpolated ||
                glyphBackingOf(liveCtx.glyph) !== expectedGlyphBacking ||
                liveCtx.glyph?.name !== expectedGlyphName ||
                liveCtx.glyph?.id !== expectedGlyphId
            )
                return null;
            const liveDrawings = includeLinkedDrawings
                ? [liveCtx.drawing, ...liveCtx.linkedDrawings]
                : [liveCtx.drawing];
            if (
                liveDrawings.length !== drawings.length ||
                liveDrawings.some(
                    (drawing, index) =>
                        backingOf(drawing) !== expectedDrawingBackings[index] ||
                        drawing?.id !== expectedDrawingIds[index]
                )
            )
                return null;
            const shapesMatch = liveDrawings.every(
                (liveDrawing, drawingIndex) =>
                    pathShapeIndexes.every((shapeIndex, indexOffset) => {
                        const expectedShapeBacking =
                            expectedShapeBackings[drawingIndex][indexOffset];
                        return (
                            expectedShapeBacking !== undefined &&
                            backingOf(liveDrawing.shapes?.[shapeIndex]) ===
                                expectedShapeBacking
                        );
                    })
            );
            return shapesMatch ? liveDrawings : null;
        };
    }
    private booleanPathToShape(path: BooleanPathJson): Babelfont.Path {
        return {
            id: generateStableId(),
            closed: path.closed !== false,
            nodes: path.nodes.map((node) => ({
                id: generateStableId(),
                x: node.x,
                y: node.y,
                nodetype: node.nodetype as Babelfont.NodeType
            }))
        } as Babelfont.Path;
    }
    private serializeBooleanPaths(
        drawing: Drawing,
        shapeIndexes: number[]
    ): BooleanPathJson[] | null {
        const paths: BooleanPathJson[] = [];
        for (const shapeIndex of shapeIndexes) {
            const shape = drawing.shapes?.[shapeIndex];
            if (!shape?.isPath?.()) return null;
            const path = shape.asPath();
            if (path.closed === false) return null;
            const nodes = [];
            const nodeCount = path.nodes?.length || 0;
            for (let nodeIndex = 0; nodeIndex < nodeCount; nodeIndex++) {
                const node = path.nodes[nodeIndex];
                nodes.push({
                    x: node.x,
                    y: node.y,
                    nodetype: String(node.nodetype || 'Line')
                });
            }
            paths.push({ closed: true, nodes });
        }
        return paths;
    }
    /**
     * True when the current outline selection can be copied or cut.
     */
    hasCopyableSelection(): boolean {
        if (!this.active) return false;
        const activeDrawing = this.getCurrentDrawingModel();
        const glyph = this.getCurrentGlyphModel();
        if (!activeDrawing || !glyph?.name) return false;
        return !!this.buildSelectionClipboardDocumentFromEditor(
            activeDrawing,
            glyph.name
        );
    }
    /**
     * Copy the current outline selection as Counterpunch JSON clipboard data.
     */
    copyToClipboardEvent(event: ClipboardEvent): boolean {
        return this.copySelectionToClipboard(event);
    }
    private writePreparedSelectionToClipboard(
        prepared: NonNullable<
            ReturnType<OutlineEditor['prepareSelectionClipboardWrite']>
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
                prepared.document.paths,
                prepared.fontraOptions
            );
        }
        return true;
    }
    private _prepareAndWriteSelectionClipboard(
        event?: ClipboardEvent | null
    ): ReturnType<OutlineEditor['prepareSelectionClipboardWrite']> {
        if (this._keyboardPreviewCommitState?.kind === 'pending')
            this.commitPendingKeyboardPreviewNow('clipboard');
        const prepared = this.prepareSelectionClipboardWrite();
        if (
            !prepared ||
            !this.writePreparedSelectionToClipboard(prepared, event)
        )
            return null;
        return prepared;
    }
    /**
     * Copy the current outline selection. With a copy/cut event, writes the
     * sync DataTransfer and kicks off the async ClipboardItem publish. Without
     * an event (Edit menu), only the async write runs.
     */
    copySelectionToClipboard(event?: ClipboardEvent | null): boolean {
        const prepared = this._prepareAndWriteSelectionClipboard(event);
        if (!prepared) return false;
        void writeClipboardDocumentAsync(
            prepared.document,
            prepared.document.paths,
            prepared.fontraOptions
        );
        console.log(summarizeClipboardDocument(prepared.document));
        this.glyphCanvas.rememberClipboardPasteKind('selection');
        return true;
    }
    /**
     * Copy the current outline selection, then delete the copied objects.
     * Paths that contributed any selected node are removed entirely (same
     * payload as copy). Components, anchors, and the selected guide follow
     * the existing delete path.
     */
    async cutSelectionToClipboard(
        event?: ClipboardEvent | null
    ): Promise<boolean> {
        const prepared = this._prepareAndWriteSelectionClipboard(event);
        if (!prepared) return false;
        if (event) {
            void writeClipboardDocumentAsync(
                prepared.document,
                prepared.document.paths,
                prepared.fontraOptions
            );
        } else {
            const backingOf = (obj: any) => obj?.data ?? obj;
            const glyphBackingOf = (targetGlyph: any) =>
                targetGlyph?.data ??
                targetGlyph?.sourceGlyph?.data ??
                targetGlyph;
            const selectionSnapshot = () =>
                JSON.stringify({
                    points: (this.selectedPoints || [])
                        .map(
                            (point) =>
                                `${point.contourIndex}:${point.nodeIndex}`
                        )
                        .sort(),
                    components: [...(this.selectedComponents || [])].sort(
                        (a, b) => a - b
                    ),
                    anchors: [...(this.selectedAnchors || [])].sort(
                        (a, b) => a - b
                    ),
                    guide: this.selectedGuideHandle
                        ? `${this.selectedGuideHandle.scope}:${this.selectedGuideHandle.index}`
                        : null
                });
            const fontAtStart =
                fontManager.currentFont?.fontModel ?? window.currentFontModel;
            const windowFontAtStart = window.currentFontModel;
            const glyphAtStart = this.getCurrentGlyphModel();
            const drawingAtStart = this.getCurrentDrawingModel();
            const expectedGlyphBacking = glyphBackingOf(glyphAtStart);
            const expectedGlyphName = glyphAtStart?.name;
            const expectedGlyphId = glyphAtStart?.id;
            const expectedDrawingBacking = backingOf(drawingAtStart);
            const expectedDrawingId = drawingAtStart?.id;
            const selectionAtStart = selectionSnapshot();
            const wrote = await writeClipboardDocumentAsync(
                prepared.document,
                prepared.document.paths,
                prepared.fontraOptions
            );
            if (!wrote) {
                window.alert?.('Unable to write the clipboard.');
                return false;
            }
            const currentFont =
                fontManager.currentFont?.fontModel ?? window.currentFontModel;
            const liveGlyph = this.getCurrentGlyphModel();
            const liveDrawing = this.getCurrentDrawingModel();
            if (
                currentFont !== fontAtStart ||
                window.currentFontModel !== windowFontAtStart ||
                !this.active ||
                this.getCurrentDrawingDataFromStack()?.isInterpolated ||
                !liveGlyph ||
                !liveDrawing ||
                glyphBackingOf(liveGlyph) !== expectedGlyphBacking ||
                liveGlyph.name !== expectedGlyphName ||
                liveGlyph.id !== expectedGlyphId ||
                backingOf(liveDrawing) !== expectedDrawingBacking ||
                liveDrawing.id !== expectedDrawingId ||
                selectionSnapshot() !== selectionAtStart
            )
                return false;
        }
        console.log(summarizeClipboardDocument(prepared.document));
        this.glyphCanvas.rememberClipboardPasteKind('selection');
        this.expandTouchedPathsToFullContours();
        await this.deleteSelectedNodes();
        return true;
    }
    private prepareSelectionClipboardWrite(): {
        document: CounterpunchSelectionClipboard;
        fontraOptions: {
            layerId: string;
            drawingWidth: number;
            codePoints: number[];
        };
    } | null {
        if (!this.active) return null;
        const activeDrawing = this.getCurrentDrawingModel();
        const glyph = this.getCurrentGlyphModel();
        if (!activeDrawing || !glyph?.name) return null;
        const document = this.buildSelectionClipboardDocumentFromEditor(
            activeDrawing,
            glyph.name
        );
        if (!document) return null;
        return {
            document,
            fontraOptions: {
                layerId: activeDrawing.id || 'clipboard',
                drawingWidth: Number(activeDrawing.width) || 0,
                codePoints: Array.isArray(glyph.codepoints)
                    ? [...glyph.codepoints]
                    : []
            }
        };
    }
    /**
     * Copy writes whole paths when any node is selected. Expand those paths
     * so delete removes the same objects that landed on the clipboard.
     */
    private expandTouchedPathsToFullContours(): void {
        const activeDrawing = this.getCurrentDrawingModel();
        const shapes = activeDrawing?.shapes || [];
        if (shapes.length === 0 || this.selectedPoints.length === 0) return;
        const pathIndexes = new Set<number>();
        for (const point of this.selectedPoints) {
            if (
                point.contourIndex >= 0 &&
                point.contourIndex < shapes.length &&
                this.isPathShape(shapes[point.contourIndex])
            )
                pathIndexes.add(point.contourIndex);
        }
        if (pathIndexes.size === 0) return;
        const existing = new Set(
            this.selectedPoints.map(
                (point) => `${point.contourIndex}:${point.nodeIndex}`
            )
        );
        const next = [...this.selectedPoints];
        for (const pathIndex of pathIndexes) {
            const nodeCount = this.getNodeCountForShape(shapes[pathIndex]);
            for (let nodeIndex = 0; nodeIndex < nodeCount; nodeIndex++) {
                const key = `${pathIndex}:${nodeIndex}`;
                if (existing.has(key)) continue;
                existing.add(key);
                next.push({ contourIndex: pathIndex, nodeIndex });
            }
        }
        this.selectedPoints = next;
    }
    private buildSelectionClipboardDocumentFromEditor(
        activeDrawing: Drawing,
        glyphName: string
    ) {
        const shapes = activeDrawing.shapes || [];
        const selectedPathIndexes = new Set<number>();
        for (const point of this.selectedPoints) {
            if (
                point.contourIndex >= 0 &&
                point.contourIndex < shapes.length &&
                this.isPathShape(shapes[point.contourIndex])
            )
                selectedPathIndexes.add(point.contourIndex);
        }
        const paths = Array.from(selectedPathIndexes)
            .sort((a, b) => a - b)
            .map((shapeIndex) =>
                serializePathForClipboard(shapes[shapeIndex].asPath())
            );
        const components = [...this.selectedComponents]
            .filter(
                (shapeIndex) =>
                    shapeIndex >= 0 &&
                    shapeIndex < shapes.length &&
                    this.isComponentShape(shapes[shapeIndex])
            )
            .sort((a, b) => a - b)
            .map((shapeIndex) =>
                serializeComponentForClipboard(shapes[shapeIndex].asComponent())
            );
        const anchors = this.selectedAnchors
            .filter(
                (index) =>
                    index >= 0 &&
                    index < (activeDrawing.anchors?.length || 0) &&
                    !!activeDrawing.anchors![index]?.name
            )
            .sort((a, b) => a - b)
            .map((index) =>
                serializeAnchorForClipboard(activeDrawing.anchors![index])
            );
        const guides = [];
        if (this.selectedGuideHandle) {
            const { scope, index } = this.selectedGuideHandle;
            if (scope === 'drawing') {
                const guide = activeDrawing.guides?.[index];
                if (guide)
                    guides.push(serializeGuideForClipboard(guide, false));
            } else if (scope === 'station') {
                const station = this.getCurrentStationModel();
                const guide = station?.guides?.[index];
                if (guide) guides.push(serializeMasterGuideForClipboard(guide));
            }
        }
        return buildSelectionClipboardDocument({
            glyphName,
            layerId: activeDrawing.id ?? null,
            paths,
            components,
            anchors,
            guides
        });
    }
    pasteFromParsedClipboard(
        parsed: ParsedClipboard,
        event: ClipboardEvent | null = null
    ): boolean {
        if (!this.active) return false;
        if (parsed.kind === 'glyphs') return false;
        if (this._keyboardPreviewCommitState?.kind === 'pending')
            this.commitPendingKeyboardPreviewNow('clipboard');
        const ctx = this.getActiveDrawingContext();
        if (!ctx || !ctx.glyph.name) return false;
        const { drawing: activeDrawing, linkedDrawings } = ctx;
        event?.preventDefault();
        event?.stopPropagation();
        if (!this.checkOutlineWriteAllowed('Paste')) return false;
        this.clearAllSelections();
        const fontModel = fontManager.currentFont?.fontModel;
        const station = this.getCurrentStationModel();
        const glyphExists = (name: string) =>
            typeof fontModel?._hasKnownGlyphName === 'function'
                ? fontModel._hasKnownGlyphName(name)
                : !!fontModel?.findGlyph?.(name);
        const shapesBefore = activeDrawing.shapes?.length ?? 0;
        const anchorsBefore = activeDrawing.anchors?.length ?? 0;
        const drawingGuidesBefore = activeDrawing.guides?.length ?? 0;
        const stationGuidesBefore = station?.guides?.length ?? 0;
        let result: ReturnType<typeof applyPasteFragment> | undefined;
        let activePasteAnchorNames: string[] = [];
        if (
            !this.runProtectedBridgeTransaction('Paste', () => {
                const verticalMetrics = this.getVerticalMetricsForDrawing(
                    activeDrawing,
                    fontModel
                );
                const drawingWidth = Number(activeDrawing.width) || 0;
                activePasteAnchorNames = parsed.fragment.anchors.map(
                    (anchor) => anchor.name
                );
                result = applyPasteFragment(parsed.fragment, {
                    activeDrawing,
                    linkedDrawings,
                    station: station,
                    drawingWidth,
                    verticalMetrics,
                    glyphExists
                });
                if (
                    activeDrawing.is_background &&
                    activeDrawing.id &&
                    this.selectedDrawingId !== activeDrawing.id
                ) {
                    this.selectedDrawingId = activeDrawing.id;
                    this.rebuildGlyphStackWithNewDrawing(activeDrawing.id);
                }
                this.prepareCommittedStructuralOutlineChange('keyboard', {
                    layerTargets: this.getCurrentGlyphStructuralDrawingTargets()
                });
            }) ||
            !result
        )
            return false;
        if (result.error) {
            console.warn(result.error);
            window.alert?.(result.error);
            return true;
        }
        this.selectPastedClipboardObjects(activeDrawing, station, {
            shapesBefore,
            anchorsBefore,
            drawingGuidesBefore,
            stationGuidesBefore,
            activePasteAnchorNames
        });
        this.syncCurrentExactDrawingDataFromModel();
        this.performHitDetection(null);
        this.glyphCanvas.updatePropertyPanel();
        this.glyphCanvas.render();
        this.queueStructuralOutlineCompileFromModel('paste clipboard');
        if (result.skippedComponents.length > 0) {
            console.warn(
                'Paste skipped missing component glyphs:',
                result.skippedComponents.join(', ')
            );
        }
        console.log(describePasteResult(result));
        return true;
    }
    private replaceSelectedPathsInFlight = false;
    /**
     * Replace selected path geometry from the clipboard on the active drawing
     * only (never fans out to linked drawings). Requires a structurally
     * compatible selection/clipboard path match. Selected anchors whose names
     * appear in the clipboard are repositioned; unselected anchors are left
     * alone and no new anchors are created.
     */
    async replaceSelectedPathsInPlace(): Promise<boolean> {
        if (this.replaceSelectedPathsInFlight) return false;
        this.replaceSelectedPathsInFlight = true;
        try {
            return await this.replaceSelectedPathsInPlaceImpl();
        } finally {
            this.replaceSelectedPathsInFlight = false;
        }
    }
    private async replaceSelectedPathsInPlaceImpl(): Promise<boolean> {
        if (!this.active) {
            window.alert?.(
                'Enter glyph editing mode to replace selected paths in place.'
            );
            return false;
        }
        if (!isViewFocused('view-editor')) {
            window.alert?.(
                'Focus the editing view to replace selected paths in place.'
            );
            return false;
        }
        await this.flushKeyboardPreviewIfBusy({
            includeDragCommitInFlight: true
        });
        if (!this.active) return false;
        const ctx = this.getActiveDrawingContext();
        if (!ctx || !ctx.glyph.name) return false;
        const { drawing: activeDrawing, glyph } = ctx;
        const shapes = activeDrawing.shapes || [];
        const selectedPointKeys = new Set(
            this.selectedPoints.map(
                (point) => `${point.contourIndex}:${point.nodeIndex}`
            )
        );
        const touchedPathIndexes = new Set<number>();
        for (const point of this.selectedPoints) {
            if (
                point.contourIndex >= 0 &&
                point.contourIndex < shapes.length &&
                this.isPathShape(shapes[point.contourIndex])
            )
                touchedPathIndexes.add(point.contourIndex);
        }
        // Only fully selected paths — ignore stray points, anchors, components.
        const selectedPathIndexes = Array.from(touchedPathIndexes)
            .sort((a, b) => a - b)
            .filter((shapeIndex) => {
                const nodeCount = this.getNodeCountForShape(shapes[shapeIndex]);
                if (nodeCount === 0) return false;
                for (let nodeIndex = 0; nodeIndex < nodeCount; nodeIndex++) {
                    if (!selectedPointKeys.has(`${shapeIndex}:${nodeIndex}`))
                        return false;
                }
                return true;
            });
        if (selectedPathIndexes.length === 0) {
            window.alert?.(
                'Select one or more complete paths to replace in place.'
            );
            return false;
        }
        const selectedAnchorNames = this.selectedAnchors
            .filter(
                (index) =>
                    index >= 0 &&
                    index < (activeDrawing.anchors?.length || 0) &&
                    !!activeDrawing.anchors![index]?.name
            )
            .map((index) => activeDrawing.anchors![index].name as string);
        const resolveValidatedLiveDrawings = this.captureSelectedPathSnapshot(
            glyph,
            [activeDrawing],
            selectedPathIndexes,
            false
        );
        let payloads;
        try {
            payloads = await readClipboardPayloadsAsync();
        } catch (error) {
            console.warn('Replace in place: clipboard read failed', error);
            window.alert?.('Unable to read the clipboard.');
            return false;
        }
        if (!resolveValidatedLiveDrawings()) return false;
        const liveCtx = this.getActiveDrawingContext()!;
        const liveShapes = liveCtx.drawing.shapes || [];
        const parsed = parseClipboardPayloads(payloads);
        if (!parsed) {
            window.alert?.(
                'Clipboard has no outline path data to replace with.'
            );
            return false;
        }
        if (parsed.kind === 'glyphs') {
            window.alert?.(
                'Clipboard has whole glyphs. Replace Path(s) In-Place works with drawing path data only.'
            );
            return false;
        }
        if (!this.checkOutlineWriteAllowed('Replace paths in place'))
            return false;
        const liveDrawing = liveCtx.drawing;
        const liveGlyph = liveCtx.glyph;
        const liveSelectedPaths = selectedPathIndexes.map((shapeIndex) =>
            liveShapes[shapeIndex].asPath()
        );
        let result: ReturnType<typeof applyReplaceSelectedPaths> | undefined;
        if (
            !this.runProtectedBridgeTransaction(
                'Replace paths in place',
                () => {
                    result = applyReplaceSelectedPaths({
                        activeDrawing: liveDrawing,
                        selectedPaths: liveSelectedPaths,
                        selectedAnchorNames,
                        fragment: parsed.fragment
                    });
                    if (!result.error && liveDrawing.id) {
                        this.prepareCommittedStructuralOutlineChange(
                            'keyboard',
                            {
                                layerTargets: [
                                    {
                                        glyphName: liveGlyph.name,
                                        layerId: liveDrawing.id
                                    }
                                ]
                            }
                        );
                    }
                }
            ) ||
            !result
        )
            return false;
        if (result.error) {
            console.warn(result.error);
            window.alert?.(result.error);
            return false;
        }
        this.syncCurrentExactDrawingDataFromModel();
        this.performHitDetection(null);
        this.glyphCanvas.updatePropertyPanel();
        this.glyphCanvas.render();
        this.queueStructuralOutlineCompileFromModel('replace paths in place');
        console.log(
            `Replaced ${result.replacedPathCount} path(s)` +
                (result.updatedAnchorCount
                    ? `, updated ${result.updatedAnchorCount} selected anchor(s)`
                    : '') +
                ' on the active drawing only'
        );
        return true;
    }
    /**
     * Select objects appended by the latest clipboard paste on the active drawing.
     */
    private selectPastedClipboardObjects(
        activeDrawing: Drawing,
        station: ReturnType<OutlineEditor['getCurrentStationModel']>,
        snapshot: {
            shapesBefore: number;
            anchorsBefore: number;
            drawingGuidesBefore: number;
            stationGuidesBefore: number;
            activePasteAnchorNames: string[];
        }
    ): void {
        const shapes = activeDrawing.shapes || [];
        const points: Point[] = [];
        const components: number[] = [];
        for (
            let shapeIndex = snapshot.shapesBefore;
            shapeIndex < shapes.length;
            shapeIndex++
        ) {
            const shape = shapes[shapeIndex];
            if (this.isPathShape(shape)) {
                const nodeCount = this.getNodeCountForShape(shape);
                for (let nodeIndex = 0; nodeIndex < nodeCount; nodeIndex++)
                    points.push({ contourIndex: shapeIndex, nodeIndex });
                continue;
            }
            if (this.isComponentShape(shape)) components.push(shapeIndex);
        }
        const anchorSource = this.getAnchorsForSelectionDrawing(activeDrawing);
        const pastedAnchorNameSet = new Set(snapshot.activePasteAnchorNames);
        const anchors: number[] = [];
        anchorSource.forEach((anchor: { name?: string }, index: number) => {
            if (
                index >= snapshot.anchorsBefore ||
                (anchor?.name && pastedAnchorNameSet.has(anchor.name))
            )
                anchors.push(index);
        });
        let guideHandle: GuideHandle | null = null;
        const hasOtherSelection =
            points.length > 0 || anchors.length > 0 || components.length > 0;
        if (!hasOtherSelection) {
            const drawingGuides = activeDrawing.guides || [];
            if (drawingGuides.length > snapshot.drawingGuidesBefore) {
                guideHandle = {
                    scope: 'drawing',
                    index: snapshot.drawingGuidesBefore
                };
            } else if (
                station &&
                (station.guides?.length || 0) > snapshot.stationGuidesBefore
            ) {
                guideHandle = {
                    scope: 'station',
                    index: snapshot.stationGuidesBefore
                };
            }
        }
        this.applySelectionStateForDrawing(
            {
                points,
                anchors,
                anchorNames: this.getAnchorNamesForSelectionIndices(
                    anchors,
                    anchorSource
                ),
                components,
                guideHandle
            },
            activeDrawing
        );
    }
    private isAutomaticComposedDrawing(): boolean {
        return !!this.getCurrentDrawingModel()?.isAutomaticAlignedDrawing?.();
    }
    private hasActiveMetricsKey(side: SidebearingSide): boolean {
        const resolution =
            this.getCurrentDrawingModel()?.resolveMetricsKey?.(side);
        return !!resolution?.input && !resolution?.error;
    }
    private updatePointDragDeltaX(deltaX: number): void {
        if (
            !this.isDraggingPoint ||
            this.isSlidingSmoothPointAlongCurve ||
            !Number.isFinite(deltaX)
        )
            return;
        if (Math.abs(deltaX) <= 0.01) return;
        this._pointDragDeltaX += deltaX;
    }
    private usesSharedSnapDrag(): boolean {
        return (
            (this.isDraggingPoint && !this.isSlidingSmoothPointAlongCurve) ||
            this.isDraggingAnchor ||
            this.isDraggingTransientAnchor
        );
    }
    private updateComponentDragDeltaX(deltaX: number): void {
        if (!this.isDraggingComponent || !Number.isFinite(deltaX)) return;
        if (Math.abs(deltaX) <= 0.01) return;
        this._componentDragDeltaX += deltaX;
    }
    private getSelectionScopeDrawingModel(
        drawingId: string | null
    ): any | null {
        if (!drawingId) return null;
        const glyph = this.getCurrentGlyphModel();
        if (!glyph) return null;
        return glyph.findDrawingById?.(drawingId) || null;
    }
    private getTransitionPreviousDrawingModel(
        nextRootGlyphName: string
    ): any | null {
        if (this.pendingGlyphSwitchSourceDrawing)
            return this.pendingGlyphSwitchSourceDrawing;
        if (!this.selectedDrawingId) return null;
        const parsed = this.parseGlyphStack();
        const previousRootGlyphName =
            parsed[0]?.glyphName ||
            (this.currentGlyphName &&
            this.currentGlyphName !== nextRootGlyphName
                ? this.currentGlyphName
                : nextRootGlyphName);
        const previousGlyph = this.getGlyphModelByName(previousRootGlyphName);
        return previousGlyph?.findDrawingById?.(this.selectedDrawingId) || null;
    }
    prepareForGlyphSwitch(nextRootGlyphName: string): void {
        const nextAuthoringRootGlyphName =
            this.getAuthoringGlyphName(nextRootGlyphName);
        if (
            this.rootFeatureVariationSelection?.glyphName !==
            nextAuthoringRootGlyphName
        )
            this.rootFeatureVariationSelection = null;
        this.authoringRootGlyphName = nextAuthoringRootGlyphName;
        const previousDrawing =
            this.getTransitionPreviousDrawingModel(nextRootGlyphName);
        if (previousDrawing) {
            this.storeSelectionStateForDrawing(previousDrawing);
            this.pendingGlyphSwitchSourceDrawingKey =
                this.getDrawingSelectionStorageKey(previousDrawing);
            this.pendingGlyphSwitchSourceDrawing = previousDrawing;
        } else {
            this.abortDrawingSwitch();
        }
        this.clearAllSelections();
    }
    private collectLiveAdvanceWidths(
        glyphNames: Iterable<string>,
        drawingId: string,
        stationId: string | null
    ): Record<string, number> {
        const fontModel = fontManager.currentFont?.fontModel;
        if (!fontModel) return {};
        const uniqueGlyphNames: string[] = [];
        const seen = new Set<string>();
        for (const glyphName of glyphNames || []) {
            if (
                typeof glyphName === 'string' &&
                glyphName.length > 0 &&
                !seen.has(glyphName)
            ) {
                seen.add(glyphName);
                uniqueGlyphNames.push(glyphName);
            }
        }
        if (uniqueGlyphNames.length === 0) return {};
        let sourceDrawing: Drawing | undefined;
        let sourceGlyphName: string | null = null;
        for (const glyphName of uniqueGlyphNames) {
            const drawing = fontModel
                .findGlyph(glyphName)
                ?.findDrawingById(drawingId);
            if (drawing !== undefined) {
                sourceDrawing = drawing;
                sourceGlyphName = glyphName;
                break;
            }
        }
        const glyphAdvances: Record<string, number> = {};
        for (const glyphName of uniqueGlyphNames) {
            let drawing: Drawing | undefined;
            if (glyphName === sourceGlyphName && sourceDrawing) {
                drawing = sourceDrawing;
            } else {
                const glyph = fontModel.findGlyph(glyphName);
                drawing =
                    glyph?.findDrawingById(drawingId) ||
                    sourceDrawing?.getMatchingDrawingOnGlyph?.(glyphName) ||
                    (stationId
                        ? glyph?.findDrawingByStationId(stationId)
                        : undefined);
            }
            if (!drawing || !Number.isFinite(drawing.width)) continue;
            glyphAdvances[glyphName] = drawing.width;
        }
        return glyphAdvances;
    }
    private computeLiveAdvanceDeltas(
        previousAdvances: Record<string, number>,
        nextAdvances: Record<string, number>
    ): Record<string, number> {
        const deltas: Record<string, number> = {};
        for (const [glyphName, nextAdvance] of Object.entries(nextAdvances)) {
            const previousAdvance = previousAdvances[glyphName];
            if (
                typeof previousAdvance !== 'number' ||
                Math.abs(nextAdvance - previousAdvance) <= 0.01
            )
                continue;
            deltas[glyphName] = nextAdvance - previousAdvance;
        }
        return deltas;
    }
    private getVisibleGlyphNamesForDragMetricsRefresh(
        glyphName: string
    ): Set<string> {
        const visibleGlyphNames = new Set<string>([glyphName]);
        for (const visibleGlyphName of this.glyphCanvas.textRunEditor
            ?.glyphNameBuffer || []) {
            if (visibleGlyphName) visibleGlyphNames.add(visibleGlyphName);
        }
        return visibleGlyphNames;
    }
    private recomputeMetricsKeysForGlyph(
        glyphName: string | null | undefined,
        options?: {
            allowedGlyphNames?: Set<string>;
            skipAutomaticCompositeRebuild?: boolean;
            seedGlyphNames?: Set<string>;
            stationId?: string;
        }
    ): Set<string> {
        const fontModel = fontManager.currentFont?.fontModel;
        if (!fontModel) return new Set();
        const seedGlyphNames = new Set(
            Array.from(options?.seedGlyphNames || [glyphName]).filter(
                (candidateGlyphName): candidateGlyphName is string =>
                    typeof candidateGlyphName === 'string' &&
                    candidateGlyphName.length > 0 &&
                    candidateGlyphName !== 'undefined'
            )
        );
        if (seedGlyphNames.size === 0) return new Set();
        const affectedGlyphNames = new Set<string>(seedGlyphNames);
        const recompute = () => {
            const recomputedGlyphNames = fontModel.recomputeMetricsKeys(
                seedGlyphNames,
                options
                    ? {
                          ...(options.allowedGlyphNames
                              ? {
                                    allowedGlyphNames: options.allowedGlyphNames
                                }
                              : undefined),
                          ...(options.skipAutomaticCompositeRebuild
                              ? { skipAutomaticCompositeRebuild: true }
                              : undefined),
                          ...(options.stationId
                              ? { stationId: options.stationId }
                              : undefined)
                      }
                    : undefined
            );
            for (const recomputedGlyphName of recomputedGlyphNames)
                affectedGlyphNames.add(recomputedGlyphName);
        };
        const bridge = window.patchSyncEngine;
        if (bridge?.runWithoutRecording) bridge.runWithoutRecording(recompute);
        else recompute();
        return affectedGlyphNames;
    }
    private applyMetricsKeysToCurrentEditedDrawing(
        refreshGlyphAdvances: boolean = true,
        options?: {
            useVisibleDragScope?: boolean;
            rebuildAutomaticComposites?: boolean;
            deferAdvanceRefreshUntilCompile?: boolean;
        }
    ): {
        glyphName: string;
        nextWidth: number;
        glyphAdvances: Record<string, number>;
        advancesRefreshed: boolean;
        affectedGlyphNames: Set<string>;
    } | null {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const currentDrawingId = this.getCurrentDrawingId();
        if (
            !currentDrawingData ||
            currentDrawingData.isInterpolated ||
            !currentDrawingId
        )
            return null;
        const parsed = this.parseGlyphStack();
        const rawGlyphName =
            parsed.length > 0
                ? parsed[parsed.length - 1].glyphName
                : this.glyphCanvas.getCurrentGlyphName();
        const glyphName = this.getAuthoringGlyphName(rawGlyphName);
        const fontModel = fontManager.currentFont?.fontModel;
        if (!glyphName || !fontModel) return null;
        const glyph = fontModel.findGlyph(glyphName);
        const drawingModel = glyph?.findDrawingById(currentDrawingId);
        const rawDrawing = drawingModel?.toJSON?.();
        if (!glyph || !drawingModel || !rawDrawing) return null;
        const previousWidth = Number(currentDrawingData.width) || 0;
        const previousSidebearings =
            this.getDirectSidebearingsForDrawingData(currentDrawingData);
        const rightEdgeAnchorScreen =
            this.getEditModeAdvanceRightLockScreenPosition();
        // Preserve any concurrent remote fields (e.g. width/anchors/guides)
        // and write back via the unified writeback policy (PM-275 / PM-383).
        this.syncWorkingDrawingDataToModel(currentDrawingData, drawingModel, {
            reconcilePendingRemote: true,
            invalidateShapeCache: true,
            storedJson: rawDrawing
        });
        // Force shape wrapper rebuild so setDirectSidebearing operates
        // on the current editing shapes (not stale cached wrappers).
        drawingModel.invalidateShapeCache();
        const allowedGlyphNames = options?.useVisibleDragScope
            ? new Set([
                  ...this.getVisibleGlyphNamesForDragMetricsRefresh(glyphName),
                  ...(typeof fontModel.findGlyphsUsingComponent === 'function'
                      ? this.getCachedAnchorDragScopeGlyphNames(
                            glyphName,
                            fontModel
                        )
                      : [])
              ])
            : undefined;
        const stationId =
            typeof rawDrawing.master === 'object' && rawDrawing.master
                ? rawDrawing.master.master || null
                : null;
        // Seed advance snapshots ONLY from the edited glyph and its actual
        // transitive component + metrics-key dependents (never from every
        // unrelated visible glyph in a long paragraph).
        const advanceSnapshotGlyphNames = new Set<string>([glyphName]);
        for (const dependentGlyphName of fontModel.collectMetricsKeyDependentGlyphs?.(
            [glyphName]
        ) || [])
            advanceSnapshotGlyphNames.add(dependentGlyphName);
        const componentDependents =
            typeof fontModel.collectComponentDependentGlyphs === 'function'
                ? fontModel.collectComponentDependentGlyphs(
                      advanceSnapshotGlyphNames,
                      { includeSourceGlyphNames: false }
                  )
                : fontModel.findGlyphsUsingComponent?.(glyphName) || [];
        let addedComponentDependent = false;
        for (const dependentGlyphName of componentDependents) {
            if (!advanceSnapshotGlyphNames.has(dependentGlyphName)) {
                advanceSnapshotGlyphNames.add(dependentGlyphName);
                addedComponentDependent = true;
            }
        }
        if (addedComponentDependent) {
            for (const dependentGlyphName of fontModel.collectMetricsKeyDependentGlyphs?.(
                advanceSnapshotGlyphNames
            ) || [])
                advanceSnapshotGlyphNames.add(dependentGlyphName);
        }
        const previousGlyphAdvances = this.collectLiveAdvanceWidths(
            advanceSnapshotGlyphNames,
            currentDrawingId,
            stationId
        );
        const extendAutomaticCompositionDragScope = (
            sourceGlyphNames: Iterable<string>
        ): boolean => {
            if (
                !allowedGlyphNames ||
                typeof fontModel.findGlyphsUsingComponent !== 'function'
            )
                return false;
            const sizeBefore = allowedGlyphNames.size;
            for (const sourceGlyphName of sourceGlyphNames) {
                if (
                    typeof sourceGlyphName !== 'string' ||
                    !sourceGlyphName.length
                )
                    continue;
                for (const scopedGlyphName of fontManager.getAutomaticCompositionDragScopeGlyphNames(
                    sourceGlyphName,
                    fontModel
                ))
                    allowedGlyphNames.add(scopedGlyphName);
            }
            return allowedGlyphNames.size > sizeBefore;
        };
        const affectedGlyphNames = new Set<string>([glyphName]);
        const runRecomposePass = (changedGlyphNames?: Set<string>): void => {
            const seedGlyphNames = new Set<string>([glyphName]);
            if (options?.rebuildAutomaticComposites) {
                const rebuiltGlyphNames = new Set<string>();
                for (const affectedGlyphName of this.rebuildAutomaticCompositesForCurrentEditedGlyph(
                    {
                        ...(allowedGlyphNames
                            ? { allowedGlyphNames }
                            : undefined),
                        ...(changedGlyphNames
                            ? { changedGlyphNames }
                            : undefined),
                        rebuiltGlyphNames
                    }
                ))
                    affectedGlyphNames.add(affectedGlyphName);
                for (const rebuiltGlyphName of rebuiltGlyphNames)
                    seedGlyphNames.add(rebuiltGlyphName);
            }
            for (const affectedGlyphName of this.recomputeMetricsKeysForGlyph(
                glyphName,
                {
                    ...(allowedGlyphNames ? { allowedGlyphNames } : undefined),
                    ...(options?.rebuildAutomaticComposites
                        ? {
                              skipAutomaticCompositeRebuild: true,
                              seedGlyphNames
                          }
                        : undefined)
                }
            ))
                affectedGlyphNames.add(affectedGlyphName);
        };
        runRecomposePass();
        if (
            options?.rebuildAutomaticComposites &&
            extendAutomaticCompositionDragScope(affectedGlyphNames)
        )
            runRecomposePass(affectedGlyphNames);
        // PM-9: Materialize a detached snapshot of `rawDrawing` before copying
        // fields onto `currentDrawingData`. `drawingModel.toJSON()` returns a
        // live `RustDoc` path Proxy; assigning its arrays/objects directly onto
        // `this.drawingData` would alias the editor working copy to live
        // `RustDocStore` reads so a concurrent remote update mid-drag silently
        // overwrites the dragged coordinates before `mouse.up()`.
        const detachedRawDrawing = cloneJsonValue(
            rawDrawing
        ) as Babelfont.Layer;
        currentDrawingData.width = detachedRawDrawing.width;
        currentDrawingData.height = detachedRawDrawing.height;
        currentDrawingData.vertWidth = detachedRawDrawing.vertWidth;
        applyRestingShapeGeometryToEditorDrawing(
            currentDrawingData,
            detachedRawDrawing
        );
        if (detachedRawDrawing.anchors !== undefined)
            currentDrawingData.anchors = detachedRawDrawing.anchors;
        if (detachedRawDrawing.guides !== undefined)
            currentDrawingData.guides = detachedRawDrawing.guides;
        const nextSidebearings =
            this.getDirectSidebearingsForDrawingData(currentDrawingData);
        const editedSide = this.inferEditedSideFromSidebearingDelta(
            previousSidebearings,
            nextSidebearings
        );
        this._metricsKeyEditedSide = editedSide;
        if (editedSide) this._metricsKeyInteractionSide = editedSide;
        const nextWidth = Number(currentDrawingData.width) || 0;
        const widthDelta = nextWidth - previousWidth;
        if (editedSide === 'left') {
            if (Math.abs(widthDelta) > 0.01)
                this._shiftSnapCandidateCacheX(widthDelta);
        } else if (editedSide === 'right') {
            if (Math.abs(widthDelta) > 0.01) {
                // Right-neighbor candidates move because the active glyph's
                // advance changes, shifting the right neighbor's world position.
                this._shiftSnapCandidateCacheX(widthDelta, 'right');
            }
        }
        const glyphAdvances = this.collectLiveAdvanceWidths(
            affectedGlyphNames,
            currentDrawingId,
            stationId
        );
        const glyphAdvanceDeltas = this.computeLiveAdvanceDeltas(
            previousGlyphAdvances,
            glyphAdvances
        );
        const adjacentSnapCandidateWidthDeltas =
            this._getAdjacentSnapCandidateWidthDeltas(glyphAdvances);
        let advancesRefreshed = false;
        if (refreshGlyphAdvances && options?.deferAdvanceRefreshUntilCompile) {
            this.queuePendingLiveOutlineAdvanceSync({
                glyphName,
                glyphAdvanceDeltas,
                editedSide,
                previousWidth,
                nextWidth,
                rightEdgeAnchorScreen:
                    editedSide === 'left' ? rightEdgeAnchorScreen : null
            });
        } else if (refreshGlyphAdvances) {
            advancesRefreshed = editedSide
                ? applyLiveSidebearingVisualSync(this.glyphCanvas, {
                      glyphName,
                      glyphAdvanceDeltas,
                      side: editedSide,
                      previousWidth,
                      nextWidth,
                      render: false
                  }).advancesRefreshed
                : Object.keys(glyphAdvanceDeltas).length > 0 &&
                  refreshLiveGlyphAdvancesWithSelectedGlyphAnchor(
                      this.glyphCanvas,
                      glyphAdvanceDeltas,
                      { render: false }
                  );
            if (editedSide === 'left')
                this.applyAdvanceRightEdgeScreenAnchor(rightEdgeAnchorScreen);
        }
        if (editedSide === 'left') {
            const rightNeighborWidthDelta =
                adjacentSnapCandidateWidthDeltas.right;
            if (rightNeighborWidthDelta !== undefined) {
                this._shiftSnapCandidateCacheX(
                    rightNeighborWidthDelta,
                    'right'
                );
            }
        } else if (editedSide === 'right') {
            const leftNeighborWidthDelta =
                adjacentSnapCandidateWidthDeltas.left;
            if (leftNeighborWidthDelta !== undefined)
                this._shiftSnapCandidateCacheX(-leftNeighborWidthDelta, 'left');
        }
        return {
            glyphName,
            nextWidth: currentDrawingData.width || 0,
            glyphAdvances,
            advancesRefreshed,
            affectedGlyphNames
        };
    }
    private schedulePendingDragMetricsUpdate(): void {
        this._pendingDragMetricsUpdate = true;
        if (this._dragMetricsFlushTimer !== null) return;
        const elapsed = performance.now() - this._lastDragSaveTime;
        const delay = Math.max(0, 50 - elapsed);
        this._dragMetricsFlushTimer = window.setTimeout(() => {
            this._dragMetricsFlushTimer = null;
            if (!this._pendingDragMetricsUpdate) return;
            if (
                !this.draggingSomething ||
                !(
                    this.isDraggingComponent ||
                    this.isDraggingPoint ||
                    this.isResizingSelection
                )
            )
                return;
            const flushResult =
                this.flushPendingDragMetricsUpdate('mouse-drag-outline');
            if (flushResult && typeof flushResult.catch === 'function') {
                void flushResult.catch((error) => {
                    console.error(
                        '[OutlineEditor] Error flushing drag metrics update:',
                        error
                    );
                });
            }
        }, delay);
    }
    private flushPendingDragMetricsUpdate(
        changeSource: string,
        forceMetricsRecompute: boolean = false,
        persistDrawingData: boolean = false,
        fallbackDrawingId?: string | null,
        saveOptions?: {
            suppressCompile?: boolean;
            skipDirtyIndicator?: boolean;
        }
    ): Promise<Babelfont.Layer | null> | void {
        this._pendingDragMetricsUpdate = false;
        this._lastDragSaveTime = performance.now();
        let metricsUpdate: {
            glyphName: string;
            nextWidth: number;
            glyphAdvances: Record<string, number>;
            advancesRefreshed: boolean;
            affectedGlyphNames: Set<string>;
        } | null = null;
        if (
            forceMetricsRecompute ||
            this.isDraggingComponent ||
            this.isResizingSelection ||
            (this.isDraggingPoint && !this.isSlidingSmoothPointAlongCurve)
        ) {
            const deferAdvanceRefreshUntilCompile =
                !persistDrawingData &&
                !forceMetricsRecompute &&
                this.hasVisibleOutlineCascadeDependents() &&
                Boolean(window.fontCompilation?.isInitialized);
            // PM-29: Keep flushPendingDragMetricsUpdate scoped to visible glyphs
            // even on mouseUp commit — mouseUp immediately runs the single
            // authoritative `scope: 'all'` computeRecompositionClosure pass.
            metricsUpdate = this.applyMetricsKeysToCurrentEditedDrawing(true, {
                useVisibleDragScope: true,
                rebuildAutomaticComposites: true,
                deferAdvanceRefreshUntilCompile
            });
            if (this._metricsKeyEditedSide !== null) {
                const recalc = this.isDraggingGuide
                    ? this.transformMouseToRootSpace()
                    : this.transformMouseToComponentSpace();
                this.lastGlyphX = recalc.glyphX;
                this.lastGlyphY = recalc.glyphY;
            }
        }
        if (persistDrawingData)
            return saveOptions !== undefined
                ? this.saveDrawingData(
                      changeSource,
                      fallbackDrawingId,
                      saveOptions
                  )
                : this.saveDrawingData(changeSource, fallbackDrawingId);
        if (metricsUpdate) {
            this.queueLiveVisibleOutlineDependentRefresh(
                changeSource,
                metricsUpdate.affectedGlyphNames
            );
        }
    }
    private cancelPendingDragMetricsUpdate(): void {
        this._pendingDragMetricsUpdate = false;
        if (this._dragMetricsFlushTimer !== null) {
            window.clearTimeout(this._dragMetricsFlushTimer);
            this._dragMetricsFlushTimer = null;
        }
    }
    private resetLiveOutlineRefreshState(): void {
        this.liveDragEditFunnel?.clearQueued?.();
        this._liveOutlineRefreshGlyphNames = new Set();
        this._pendingLiveOutlineAdvanceSync = null;
        this._outlineDragHasCascadeDependents = null;
        this._outlinePreviewGate.reset();
    }
    private queuePendingLiveOutlineAdvanceSync(entry: {
        glyphName: string;
        glyphAdvanceDeltas: Record<string, number>;
        editedSide: SidebearingSide | null;
        previousWidth: number;
        nextWidth: number;
        rightEdgeAnchorScreen: { x: number; y: number } | null;
    }): void {
        const hasDeltas = Object.values(entry.glyphAdvanceDeltas).some(
            (delta) => Number.isFinite(delta) && Math.abs(delta) > 0.01
        );
        const hasWidthDelta =
            Math.abs(entry.nextWidth - entry.previousWidth) > 0.01;
        if (!hasDeltas && !hasWidthDelta) return;
        if (!this._pendingLiveOutlineAdvanceSync) {
            this._pendingLiveOutlineAdvanceSync = {
                glyphName: entry.glyphName,
                glyphAdvanceDeltas: { ...entry.glyphAdvanceDeltas },
                editedSide: entry.editedSide,
                previousWidth: entry.previousWidth,
                nextWidth: entry.nextWidth,
                rightEdgeAnchorScreen: entry.rightEdgeAnchorScreen
            };
            return;
        }
        const merged = this._pendingLiveOutlineAdvanceSync;
        for (const [name, delta] of Object.entries(entry.glyphAdvanceDeltas)) {
            if (!Number.isFinite(delta)) continue;
            const next = (merged.glyphAdvanceDeltas[name] ?? 0) + delta;
            if (Math.abs(next) <= 0.01) delete merged.glyphAdvanceDeltas[name];
            else merged.glyphAdvanceDeltas[name] = next;
        }
        merged.nextWidth = entry.nextWidth;
        if (entry.editedSide) merged.editedSide = entry.editedSide;
        if (
            merged.rightEdgeAnchorScreen === null &&
            entry.rightEdgeAnchorScreen !== null
        )
            merged.rightEdgeAnchorScreen = entry.rightEdgeAnchorScreen;
    }
    applyPendingLiveOutlineAdvanceSync(): boolean {
        const pending = this._pendingLiveOutlineAdvanceSync;
        if (!pending) return false;
        this._pendingLiveOutlineAdvanceSync = null;
        const refreshed = pending.editedSide
            ? applyLiveSidebearingVisualSync(this.glyphCanvas, {
                  glyphName: pending.glyphName,
                  glyphAdvanceDeltas: pending.glyphAdvanceDeltas,
                  side: pending.editedSide,
                  previousWidth: pending.previousWidth,
                  nextWidth: pending.nextWidth,
                  render: false
              }).advancesRefreshed
            : Object.keys(pending.glyphAdvanceDeltas).length > 0 &&
              refreshLiveGlyphAdvancesWithSelectedGlyphAnchor(
                  this.glyphCanvas,
                  pending.glyphAdvanceDeltas,
                  { render: false }
              );
        if (
            pending.editedSide === 'left' &&
            pending.rightEdgeAnchorScreen !== null
        ) {
            this.applyAdvanceRightEdgeScreenAnchor(
                pending.rightEdgeAnchorScreen
            );
        }
        return refreshed;
    }
    clearPendingLiveOutlineAdvanceSync(): void {
        this._pendingLiveOutlineAdvanceSync = null;
    }
    private hasVisibleOutlineCascadeDependents(): boolean {
        if (this._outlineDragHasCascadeDependents !== null)
            return this._outlineDragHasCascadeDependents;
        const fontModel = fontManager.currentFont?.fontModel;
        const parsed = this.parseGlyphStack();
        const glyphName =
            parsed.length > 0
                ? parsed[parsed.length - 1].glyphName
                : this.glyphCanvas.getCurrentGlyphName();
        if (!fontModel || !glyphName) {
            this._outlineDragHasCascadeDependents = false;
            return false;
        }
        const visibleGlyphNames = new Set(
            this.getVisibleGlyphNamesForDragMetricsRefresh(glyphName)
        );
        const metricsDeps = fontModel.collectMetricsKeyDependentGlyphs?.(
            new Set([glyphName])
        );
        if (metricsDeps) {
            for (const dep of metricsDeps) {
                if (dep !== glyphName && visibleGlyphNames.has(dep)) {
                    this._outlineDragHasCascadeDependents = true;
                    return true;
                }
            }
        }
        const compDeps =
            fontManager.getAutomaticCompositionDragScopeGlyphNames?.(
                glyphName,
                fontModel
            );
        if (compDeps) {
            for (const dep of compDeps) {
                if (dep !== glyphName && visibleGlyphNames.has(dep)) {
                    this._outlineDragHasCascadeDependents = true;
                    return true;
                }
            }
        }
        this._outlineDragHasCascadeDependents = false;
        return false;
    }
    private armCascadePreviewFallbackTimer<T>(
        gate: CascadePreviewGate<T>,
        onFallback: (coalesced: {
            wasDirty: boolean;
            latestEvent: T | null;
        }) => void,
        expectedRevision?: number
    ): void {
        const targetRevision =
            typeof expectedRevision === 'number' && expectedRevision > 0
                ? expectedRevision
                : Number(fontManager.currentFont?.compileRequestVersion ?? 0) +
                  1;
        gate.arm(
            OutlineEditor.CASCADE_PREVIEW_FALLBACK_TIMEOUT_MS,
            onFallback,
            targetRevision
        );
    }
    private drainCoalescedDragGate<T>(
        gate: CascadePreviewGate<T>,
        coalesced: { wasDirty: boolean; latestEvent: T | null },
        isActive: () => boolean,
        onDrain: (latestEvent: T | null) => void,
        requireEvent: boolean = true
    ): void {
        if (
            !coalesced.wasDirty ||
            (requireEvent && !coalesced.latestEvent) ||
            !isActive()
        )
            return;
        const latestEvent = coalesced.latestEvent;
        queueMicrotask(() => {
            if (isActive() && !gate.isPending) onDrain(latestEvent);
        });
    }
    private collectDownstreamGlyphNames(
        glyphName: string | null | undefined,
        affectedGlyphNames: Set<string> | null | undefined
    ): string[] {
        return Array.from(
            new Set(
                Array.from(affectedGlyphNames || []).filter(
                    (affectedGlyphName): affectedGlyphName is string =>
                        typeof affectedGlyphName === 'string' &&
                        affectedGlyphName.length > 0 &&
                        affectedGlyphName !== glyphName
                )
            )
        );
    }
    private async stageLivePreviewTargets(
        targetsOrGlyphNames:
            string[] | Array<{ glyphName: string; layerId: string }>,
        currentDrawingId: string | null,
        explicitDrawingInput?: ExplicitDrawingCacheInput | null
    ): Promise<void> {
        const isExplicitTargets =
            targetsOrGlyphNames.length > 0 &&
            typeof targetsOrGlyphNames[0] !== 'string';
        const drawingTargets = isExplicitTargets
            ? (targetsOrGlyphNames as Array<{
                  glyphName: string;
                  layerId: string;
              }>)
            : this.collectMatchingDrawingWorkerReplayTargets(
                  targetsOrGlyphNames as string[],
                  currentDrawingId
              );
        await fontManager.stageLiveDragPreviewFromModel(
            drawingTargets.length > 0 ? drawingTargets : targetsOrGlyphNames,
            currentDrawingId,
            {
                dispatchGlyphChanged: false,
                ...(drawingTargets.length > 0
                    ? { layerTargets: drawingTargets }
                    : undefined),
                ...(explicitDrawingInput
                    ? { explicitDrawingData: [explicitDrawingInput] }
                    : undefined)
            }
        );
    }
    private armOutlinePreviewFallbackTimer(): void {
        this.armCascadePreviewFallbackTimer(
            this._outlinePreviewGate,
            (coalesced) => {
                this.applyPendingLiveOutlineAdvanceSync();
                this.glyphCanvas.render();
                this.drainCoalescedOutlineDragEvent(coalesced);
            }
        );
    }
    private drainCoalescedMouseMoveDragGate(
        gate: CascadePreviewGate<MouseEvent>,
        coalesced: { wasDirty: boolean; latestEvent: MouseEvent | null },
        isDragging: () => boolean
    ): void {
        this.drainCoalescedDragGate(
            gate,
            coalesced,
            isDragging,
            (latestEvent) => {
                if (latestEvent) this.onMouseMove(latestEvent);
            }
        );
    }
    private drainCoalescedOutlineDragEvent(coalesced: {
        wasDirty: boolean;
        latestEvent: MouseEvent | null;
    }): void {
        this.drainCoalescedMouseMoveDragGate(
            this._outlinePreviewGate,
            coalesced,
            () => this.isDraggingPoint || this.isDraggingComponent
        );
    }
    markLiveOutlinePreviewPresented(incomingRevision?: number): void {
        const released =
            this._outlinePreviewGate.consumeReleaseIfRevisionAtLeast(
                incomingRevision
            );
        if (!released) return;
        this.drainCoalescedOutlineDragEvent(released);
    }
    private getCurrentExplicitDrawingCacheInput(): {
        glyphName: string;
        layerId: string;
        layerData: Babelfont.Layer;
    } | null {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const currentDrawingId = this.getCurrentDrawingId();
        const parsed = this.parseGlyphStack();
        const glyphName =
            parsed.length > 0
                ? parsed[parsed.length - 1].glyphName
                : this.glyphCanvas.getCurrentGlyphName();
        if (
            !currentDrawingData ||
            currentDrawingData.isInterpolated ||
            !currentDrawingId ||
            !glyphName
        )
            return null;
        return {
            glyphName,
            layerId: currentDrawingId,
            layerData: currentDrawingData
        };
    }
    private queueLiveVisibleOutlineDependentRefresh(
        changeSource: string,
        affectedGlyphNames: Set<string>
    ): void {
        for (const glyphName of affectedGlyphNames) {
            if (glyphName) this._liveOutlineRefreshGlyphNames.add(glyphName);
        }
        this.liveDragEditFunnel.queue({
            kind: 'outline',
            compile: {
                changeSource,
                editType: 'outline'
            },
            isActive: () => this.draggingSomething && !this.isDraggingGuide,
            run: async () => {
                const currentFont = fontManager.currentFont;
                const currentDrawingId = this.getCurrentDrawingId();
                const glyphNames = Array.from(
                    this._liveOutlineRefreshGlyphNames
                );
                this._liveOutlineRefreshGlyphNames = new Set();
                if (!currentFont || glyphNames.length === 0) return false;
                // `applyMetricsKeysToCurrentEditedDrawing` already wrote the
                // edited drawing + recomposed dependents into `fontModel`
                // (`RustDocStore`). Pass explicit `{ glyphName, layerId }`
                // targets without `explicitDrawingData` so `stageLivePreviewTargets`
                // uses zero-copy `publishSharedPreviewGlyphs` instead of
                // serializing all drawings across `postMessage`.
                if (currentDrawingId) {
                    const explicitTargets = glyphNames.map((glyphName) => ({
                        glyphName,
                        layerId: currentDrawingId
                    }));
                    await this.stageLivePreviewTargets(
                        explicitTargets,
                        currentDrawingId
                    );
                } else {
                    await this.stageLivePreviewTargets(
                        glyphNames,
                        currentDrawingId,
                        this.getCurrentExplicitDrawingCacheInput()
                    );
                }
                return true;
            },
            onError: (error) => {
                console.error(
                    '[OutlineEditor] Error refreshing live outline-dependent glyphs:',
                    error
                );
            }
        });
    }
    private async stageDependentGlyphsLivePreview(
        glyphName: string | null | undefined,
        downstreamGlyphNames: string[],
        currentDrawingId: string | null,
        explicitDrawingInput?: ExplicitDrawingCacheInput
    ): Promise<void> {
        const allGlyphNames = [
            ...(glyphName ? [glyphName] : []),
            ...downstreamGlyphNames
        ];
        if (allGlyphNames.length === 0) return;
        await this.stageLivePreviewTargets(
            allGlyphNames,
            currentDrawingId,
            explicitDrawingInput
        );
    }
    private async runDependentGlyphSync(
        glyphName: string | null | undefined,
        affectedGlyphNames: Set<string>,
        options:
            | {
                  liveVisibleOnly?: boolean;
                  explicitDrawingInput?: ExplicitDrawingCacheInput;
              }
            | undefined,
        onCommitted: (ctx: {
            currentFont: NonNullable<typeof fontManager.currentFont>;
            currentDrawingId: string | null;
            downstreamGlyphNames: string[];
        }) => Promise<void> | void
    ): Promise<void> {
        const downstreamGlyphNames = this.collectDownstreamGlyphNames(
            glyphName,
            affectedGlyphNames
        );
        const currentFont = fontManager.currentFont;
        if (!currentFont) return;
        const currentDrawingId = this.getCurrentDrawingId();
        if (options?.liveVisibleOnly) {
            await this.stageDependentGlyphsLivePreview(
                glyphName,
                downstreamGlyphNames,
                currentDrawingId,
                options.explicitDrawingInput
            );
            return;
        }
        await onCommitted({
            currentFont,
            currentDrawingId,
            downstreamGlyphNames
        });
    }
    private async syncDependentGlyphsAfterSidebearingEdit(
        glyphName: string | null | undefined,
        affectedGlyphNames: Set<string>,
        options?: {
            liveVisibleOnly?: boolean;
            explicitDrawingInput?: ExplicitDrawingCacheInput;
        }
    ): Promise<void> {
        return this.runDependentGlyphSync(
            glyphName,
            affectedGlyphNames,
            options,
            ({ currentFont, currentDrawingId, downstreamGlyphNames }) => {
                // Non-drag path: incremental worker cache update + a single
                // batched glyphChanged event covers source+downstream tiles in the
                // overview. The redundant per-glyph dispatch loop that used to live
                // here caused a multi-second main-thread freeze when a sidebearing
                // edit cascaded to many dependent glyphs (history-view re-renders
                // synchronously per event).
                if (downstreamGlyphNames.length === 0) return;
                return fontManager
                    .refreshGlyphsAfterModelBatch(
                        [
                            ...(glyphName ? [glyphName] : []),
                            ...downstreamGlyphNames
                        ],
                        currentDrawingId
                    )
                    .then(() => {
                        currentFont.requestRecompileWithoutDataChange();
                        window.autoCompileManager?.checkAndSchedule?.();
                    })
                    .catch((error) => {
                        console.error(
                            '[OutlineEditor] Error refreshing sidebearing-dependent glyphs:',
                            error
                        );
                    });
            }
        );
    }
    hasPendingKeyboardPreviewCommit(): boolean {
        return (
            (this._keyboardPreviewCommitState?.kind ?? 'idle') !== 'idle' ||
            (this.keyboardPreviewEditFunnel?.hasPendingWork?.() ?? false)
        );
    }
    private getCurrentKeyboardSelectionHistoryDesc(): string | undefined {
        if (this.selectedAnchors.length > 0) return this._buildAnchorDesc();
        if (this.selectedPoints.length > 0) return this._buildNodeDesc();
        if (this.selectedComponents.length > 0)
            return this._buildComponentDesc();
        if (this.selectedSidebearingHandle)
            return this.selectedSidebearingHandle.side.toUpperCase();
        return undefined;
    }
    private mergeGlyphNames(
        target: Set<string>,
        source: Iterable<string> | null | undefined
    ): void {
        if (!source) return;
        for (const glyphName of source) {
            if (glyphName) target.add(glyphName);
        }
    }
    private async runKeyboardOutlinePreview(
        affectedGlyphNames: Set<string>
    ): Promise<boolean> {
        const currentDrawingId = this.getCurrentDrawingId();
        const fallbackGlyphName = this.getCurrentGlyphModel()?.name;
        const previewGlyphNames = Array.from(
            new Set([
                ...affectedGlyphNames,
                ...(fallbackGlyphName ? [fallbackGlyphName] : [])
            ])
        );
        if (!currentDrawingId || previewGlyphNames.length === 0) return false;
        await this.stageLivePreviewTargets(
            previewGlyphNames,
            currentDrawingId,
            this.getCurrentExplicitDrawingCacheInput()
        );
        return true;
    }
    private async runKeyboardDependentGlyphPreview(
        run: (
            sourceGlyphName: string,
            fontModel: NonNullable<typeof fontManager.currentFont>['fontModel'],
            options: {
                liveVisibleOnly: true;
                explicitDrawingInput:
                    | NonNullable<
                          ReturnType<
                              OutlineEditor['getCurrentExplicitDrawingCacheInput']
                          >
                      >
                    | undefined;
            }
        ) => Promise<void>
    ): Promise<boolean> {
        const fontModel = fontManager.currentFont?.fontModel;
        const sourceGlyphName = this.getCurrentGlyphModel()?.name;
        if (!fontModel || !sourceGlyphName) return false;
        await run(sourceGlyphName, fontModel, {
            liveVisibleOnly: true,
            explicitDrawingInput:
                this.getCurrentExplicitDrawingCacheInput() ?? undefined
        });
        return true;
    }
    private runKeyboardAnchorPreview(): Promise<boolean> {
        return this.runKeyboardDependentGlyphPreview(
            (sourceGlyphName, fontModel, options) => {
                // PM-16: `moveSelectedAnchors` already rebuilt auto-composites
                // and populated `_anchorAffectedGlyphNames`; avoid a duplicate
                // rebuild when it is already populated.
                if (this._anchorAffectedGlyphNames.size === 0) {
                    const allowedGlyphNames =
                        this.getCachedAnchorDragScopeGlyphNames(
                            sourceGlyphName,
                            fontModel
                        );
                    this._anchorAffectedGlyphNames =
                        this.rebuildAutomaticCompositesForCurrentEditedGlyph({
                            allowedGlyphNames
                        });
                }
                return this.syncDependentGlyphsAfterAnchorEdit(
                    sourceGlyphName,
                    this._anchorAffectedGlyphNames,
                    options
                );
            }
        );
    }
    private runKeyboardSidebearingPreview(): Promise<boolean> {
        return this.runKeyboardDependentGlyphPreview(
            (sourceGlyphName, _fontModel, options) => {
                const affectedGlyphNames =
                    this._sidebearingAffectedGlyphNames.size > 0
                        ? new Set(this._sidebearingAffectedGlyphNames)
                        : new Set<string>([sourceGlyphName]);
                return this.syncDependentGlyphsAfterSidebearingEdit(
                    sourceGlyphName,
                    affectedGlyphNames,
                    options
                );
            }
        );
    }
    private queueKeyboardPreviewMovement(
        prepareMove: () => {
            previewKind: 'outline' | 'anchor' | 'sidebearing';
            affectedGlyphNames?: Set<string>;
        } | null
    ): void {
        let previewKind: 'outline' | 'anchor' | 'sidebearing' | null = null;
        let outlineAffectedGlyphNames = new Set<string>();
        const deferPreCompileRender =
            Boolean(window.fontCompilation?.isInitialized) &&
            (this.selectedSidebearingHandle !== null ||
                this.selectedAnchors.length > 0 ||
                this.hasVisibleOutlineCascadeDependents());
        this.keyboardPreviewEditFunnel.queue({
            prepare: () => {
                const preparedPreview = prepareMove();
                if (!preparedPreview) return false;
                previewKind = preparedPreview.previewKind;
                outlineAffectedGlyphNames =
                    preparedPreview.affectedGlyphNames ?? new Set<string>();
                return true;
            },
            ...(deferPreCompileRender
                ? {}
                : {
                      render: () => {
                          this.glyphCanvas.render();
                      }
                  }),
            compile: () => {
                if (previewKind === 'anchor') {
                    return {
                        changeSource: 'keyboard-anchor',
                        editType: 'anchor' as const
                    };
                }
                if (previewKind === 'sidebearing') {
                    return {
                        changeSource: 'keyboard-sidebearing',
                        editType: 'sidebearing' as const
                    };
                }
                if (previewKind === 'outline') {
                    return {
                        changeSource: 'keyboard-outline',
                        editType: 'outline' as const
                    };
                }
                return null;
            },
            isActive: () => this._keyboardPreviewCommitState.kind !== 'idle',
            run: async () => {
                if (previewKind === 'anchor')
                    return this.runKeyboardAnchorPreview();
                if (previewKind === 'sidebearing')
                    return this.runKeyboardSidebearingPreview();
                if (previewKind === 'outline') {
                    return this.runKeyboardOutlinePreview(
                        outlineAffectedGlyphNames
                    );
                }
                return false;
            },
            onError: (error) => {
                console.error(
                    `[OutlineEditor] Error refreshing keyboard ${previewKind ?? 'unknown'} preview:`,
                    error
                );
            }
        });
    }
    private runKeyboardPreviewCommitTransaction<T>(
        committedChangeSource: string,
        reason: string,
        execute: (markWrote: () => void) => T
    ): T {
        const bridge = window.patchSyncEngine;
        let hasTransaction = false;
        let wrote = false;
        const finish = (failed: boolean) => {
            let endThrew = false;
            try {
                if (hasTransaction && bridge) {
                    if (
                        (failed || !wrote) &&
                        typeof bridge.abortTransaction === 'function'
                    ) {
                        bridge.abortTransaction({
                            restoreModel: true,
                            glyphNames:
                                this.getActiveTransactionAbortGlyphNames()
                        });
                    } else {
                        try {
                            bridge.endTransaction();
                        } catch (endError) {
                            endThrew = true;
                            if (
                                bridge.inTransaction !== false &&
                                typeof bridge.abortTransaction === 'function'
                            ) {
                                bridge.abortTransaction({
                                    restoreModel: true,
                                    glyphNames:
                                        this.getActiveTransactionAbortGlyphNames()
                                });
                            }
                            throw endError;
                        }
                    }
                }
                if (wrote && !failed) this.verifyPreviewEditCommitted(reason);
            } finally {
                if (
                    committedChangeSource === 'keyboard-sidebearing' &&
                    (!wrote || failed || endThrew)
                )
                    this.revertLiveSidebearingSessionAdvances();
                this.finishKeyboardPreviewCommit({
                    discardPending: !wrote || failed || endThrew
                });
            }
        };
        let result: T;
        try {
            if (typeof bridge?.beginTransaction === 'function') {
                const compileMeta = this.getCommittedCompileMetadata(
                    committedChangeSource
                );
                bridge.beginTransaction('Arrow key', null, {
                    compileChangeSource: compileMeta.changeSource,
                    compileEditType: compileMeta.editType
                });
                hasTransaction = true;
            }
            result = execute(() => {
                wrote = true;
            });
        } catch (error) {
            finish(true);
            throw error;
        }
        if (result instanceof Promise) {
            return result.then(
                (value) => {
                    finish(false);
                    return value;
                },
                (error) => {
                    finish(true);
                    throw error;
                }
            ) as T;
        }
        finish(false);
        return result;
    }
    private async commitPendingKeyboardPreviewCommit(): Promise<void> {
        const existingInFlight = this._keyboardPreviewInFlightPromise();
        if (existingInFlight) {
            await existingInFlight;
            if (this._keyboardPreviewCommitState.kind !== 'pending') return;
        }
        const state = this._keyboardPreviewCommitState;
        if (state.kind !== 'pending') return;
        const pendingCommit = state.commit;
        let resolveCommit!: () => void;
        const commitPromise = new Promise<void>((resolve) => {
            resolveCommit = resolve;
        });
        // Enter `committing` before executing the commit body so a synchronous
        // conflict return or throw can never overwrite state after `finally`.
        this._keyboardPreviewCommitState = {
            kind: 'committing',
            commit: pendingCommit,
            guard: state.guard,
            sidebearingActive: state.sidebearingActive,
            refreshAfterCommit: state.refreshAfterCommit,
            inFlight: commitPromise
        };
        const committedChangeSource =
            this.getCommittedKeyboardSelectionChangeSource();
        const isKeyboardSidebearing =
            committedChangeSource === 'keyboard-sidebearing';
        try {
            await this.runKeyboardPreviewCommitTransaction(
                committedChangeSource,
                'debounced-commit',
                async (markWrote) => {
                    if (isKeyboardSidebearing) {
                        await this.refreshFinalSidebearingWorkerStateBeforeCommit();
                        if (
                            this._keyboardPreviewCommitState.kind !==
                                'committing' ||
                            this._keyboardPreviewCommitState.inFlight !==
                                commitPromise
                        )
                            return;
                    }
                    const guard = this._keyboardPreviewCommitState.guard;
                    if (guard && !this.isPreviewEditTargetCurrent(guard)) {
                        console.warn(
                            `[OutlineEditor] Pending arrow-key edit of ${guard.glyphName}/${guard.drawingId} not written (debounced-commit): another drawing is selected`
                        );
                        return;
                    }
                    if (guard && this.previewEditConflicts(guard)) {
                        // The documents changed this drawing under the pending
                        // edit; writing the editor's drawing would undo that.
                        const currentModelDrawing =
                            this.previewEditModelDrawing();
                        this.reportPreviewEditLost(
                            guard,
                            'conflict',
                            'debounced-commit',
                            {
                                currentModel:
                                    drawingFingerprint(currentModelDrawing),
                                diffFromExpected: describeDrawingDifference(
                                    canonicalDrawing(currentModelDrawing),
                                    canonicalDrawing(
                                        this.getCurrentDrawingDataFromStack()
                                    )
                                )
                            }
                        );
                        return;
                    }
                    // No await between saving and the document write: every
                    // write of saveDrawingData happens before its first await,
                    // so a model rebuild cannot land between the two and leave
                    // the edit on a detached model object.
                    const saved = this.saveDrawingData(committedChangeSource);
                    this.writeKeyboardPreviewCommit(
                        pendingCommit,
                        committedChangeSource
                    );
                    markWrote();
                    await saved;
                }
            );
        } catch (error) {
            if (isKeyboardSidebearing)
                this.revertLiveSidebearingSessionAdvances();
            this.recoverFromRefusedEdit(error, { reportBeforeSync: true });
        } finally {
            resolveCommit();
        }
    }
    /**
     * Write the pending keyboard preview edit to the documents now, without
     * waiting: before the engine replaces the edited glyph's model objects,
     * and before the editor reloads the edited drawing. Returns true when
     * the edit was written.
     *
     * The sidebearing worker refresh the debounced commit awaits is
     * skipped; the commit uses the closure the preview prepared.
     */
    private commitPendingKeyboardPreviewNow(reason: string): boolean {
        const state = this._keyboardPreviewCommitState;
        if (state.kind !== 'pending') return false;
        const pendingCommit = state.commit;
        const guard = state.guard;
        if (guard && !this.isPreviewEditTargetCurrent(guard)) {
            // The selection moved to another drawing without the flush
            // every selection change does first. Writing the editor's data
            // now would put it into the wrong drawing.
            console.warn(
                `[OutlineEditor] Pending arrow-key edit of ${guard.glyphName}/${guard.drawingId} not written early (${reason}): another drawing is selected`
            );
            return false;
        }
        if (guard && this.previewEditConflicts(guard)) {
            this.reportPreviewEditLost(guard, 'conflict', reason);
            this.abandonPendingKeyboardPreviewCommit();
            return false;
        }
        this.keyboardPreviewEditFunnel.cancelPendingCommit();
        const committedChangeSource =
            this.getCommittedKeyboardSelectionChangeSource();
        const isKeyboardSidebearing =
            committedChangeSource === 'keyboard-sidebearing';
        try {
            return this.runKeyboardPreviewCommitTransaction(
                committedChangeSource,
                reason,
                (markWrote) => {
                    // Every write of saveDrawingData happens before its first await
                    // (the dirty indicator), so the stored font and the model hold
                    // the edit when this call returns.
                    this.saveDrawingData(committedChangeSource).catch(
                        (error) => {
                            console.error(
                                '[OutlineEditor] Saving the arrow-key edit failed:',
                                error
                            );
                        }
                    );
                    this.writeKeyboardPreviewCommit(
                        pendingCommit,
                        committedChangeSource
                    );
                    markWrote();
                    return true;
                }
            );
        } catch (error) {
            if (isKeyboardSidebearing)
                this.revertLiveSidebearingSessionAdvances();
            this.recoverFromRefusedEdit(error, { reportBeforeSync: true });
            return false;
        }
    }
    /** The synchronous part of a keyboard preview commit. */
    private writeKeyboardPreviewCommit(
        pendingCommit: PendingKeyboardPreviewCommit,
        committedChangeSource: string
    ): void {
        const isKeyboardSidebearing =
            committedChangeSource === 'keyboard-sidebearing';
        const { activeDrawingId, sourceTargets } =
            this.getActiveDrawingSourceTargets();
        const editKinds = this.getCurrentSelectionEditKinds();
        if (editKinds.size === 0) editKinds.add('outline');
        const pendingSidebearingSync = isKeyboardSidebearing
            ? this._pendingSidebearingCommitSync
            : null;
        const { changedDrawingTargets, workerReplayTargets } =
            pendingSidebearingSync ??
            resolveDrawingSyncTargetsFromClosure(
                this.computeRecompositionClosure({
                    sourceTargets,
                    editKinds,
                    scope: 'all',
                    activeDrawingId
                }),
                sourceTargets
            );
        const prevState = this._keyboardPreviewCommitState;
        this._keyboardPreviewCommitState = {
            kind: 'writing',
            commit: pendingCommit,
            guard: prevState.guard,
            sidebearingActive: prevState.sidebearingActive,
            refreshAfterCommit:
                prevState.kind === 'idle'
                    ? false
                    : prevState.refreshAfterCommit,
            inFlight:
                prevState.kind === 'committing' || prevState.kind === 'writing'
                    ? prevState.inFlight
                    : null
        };
        try {
            if (isKeyboardSidebearing)
                this.applyPendingSidebearingBackgroundTranslation();
            this._syncCurrentGlyphToYDoc(
                'Arrow key',
                pendingCommit.preMoveDesc,
                this.getCurrentKeyboardSelectionHistoryDesc(),
                this.selectedSidebearingHandle?.side ??
                    this._metricsKeyEditedSide ??
                    this._metricsKeyInteractionSide ??
                    null,
                {
                    changedDrawingTargets,
                    workerReplayTargets,
                    sourceDrawingIsRecomposed: !!pendingSidebearingSync,
                    ...(isKeyboardSidebearing && {
                        authoritativeOptionalDrawingFields: [
                            'anchors',
                            'format_specific'
                        ]
                    })
                },
                this.getCommittedCompileMetadata(committedChangeSource)
            );
        } finally {
            const current = this._keyboardPreviewCommitState;
            if (current.kind === 'writing') {
                this._keyboardPreviewCommitState = current.inFlight
                    ? {
                          kind: 'committing',
                          commit: current.commit,
                          guard: current.guard,
                          sidebearingActive: current.sidebearingActive,
                          refreshAfterCommit: current.refreshAfterCommit,
                          inFlight: current.inFlight
                      }
                    : {
                          kind: 'pending',
                          commit: current.commit,
                          guard: current.guard,
                          sidebearingActive: current.sidebearingActive,
                          refreshAfterCommit: current.refreshAfterCommit
                      };
            }
        }
    }
    /** Clear the keyboard preview state after a commit, written or not. */
    private finishKeyboardPreviewCommit(options?: {
        discardPending?: boolean;
    }): void {
        const prevState = this._keyboardPreviewCommitState;
        const shouldRefresh =
            prevState.kind !== 'idle' && prevState.refreshAfterCommit;
        const followUpCommit =
            !options?.discardPending && prevState.kind === 'committing'
                ? (prevState.followUpCommit ?? null)
                : null;
        this._keyboardPreviewCommitState = {
            kind: 'idle',
            guard: null,
            sidebearingActive: false
        };
        this._metricsKeyEditedSide = null;
        this._metricsKeyInteractionSide = null;
        // Preserve the compile-facing overlay across a normal logical Yjs
        // commit so the committed packet owns the catch-up compile. When
        // discarding without a commit, clear the worker overlay and schedule
        // an authoritative recompile so this window does not stay on the
        // reverted preview while linked windows revert via live-preview-end.
        if (options?.discardPending) {
            fontManager?.clearLiveDragPreview?.({
                notifyPeers: false,
                recompile: true,
                changeSource: 'keyboard-preview-revert'
            });
            window.windowSync?.endLivePreview?.({ discardPending: true });
        } else {
            fontManager?.clearStagedLinkedPreview?.();
            window.windowSync?.endLivePreview?.();
        }
        this._pendingSidebearingBboxCenterAnchorScreen = null;
        this._pendingSidebearingBackgroundDeltaX = 0;
        this.activeSidebearingDragLayout = null;
        if (followUpCommit) {
            this._keyboardPreviewCommitState = {
                kind: 'pending',
                commit: followUpCommit,
                guard: null,
                sidebearingActive: false,
                refreshAfterCommit: false
            };
            this.keyboardPreviewEditFunnel.scheduleCommit(async () => {
                await this.commitPendingKeyboardPreviewCommit();
            });
        } else if (shouldRefresh) {
            // A reload of the edited drawing waited for this commit.
            this.requestEditedDrawingReload();
        }
    }
    /** Reload the edited drawing from the model, the way remote changes do. */
    requestEditedDrawingReload(): void {
        void queueCanvasRefreshFromCommittedModel();
    }
    /** Drop a pending edit that cannot be written (already reported). */
    private abandonPendingKeyboardPreviewCommit(): void {
        this.keyboardPreviewEditFunnel.cancelPendingCommit();
        this.finishKeyboardPreviewCommit({ discardPending: true });
    }
    private previewEditModelDrawing(): object | null {
        const drawing: unknown = this.getCurrentDrawingModel();
        return drawing && typeof drawing === 'object' ? drawing : null;
    }
    /**
     * Before the first arrow key of a burst: remember the edited drawing as
     * the model and the editor show it, so the commit can prove the edit
     * was written.
     */
    private capturePreviewEditBaseline(): void {
        if (this._keyboardPreviewCommitState.kind !== 'idle') return;
        const drawingId = this.getCurrentDrawingId();
        const glyphName = this.getCurrentGlyphModel()?.name;
        const editorDrawing = this.getCurrentDrawingDataFromStack();
        if (!drawingId || typeof glyphName !== 'string' || !editorDrawing) {
            this._keyboardPreviewCommitState.guard = null;
            return;
        }
        const modelDrawing = this.previewEditModelDrawing();
        this._keyboardPreviewCommitState.guard = {
            glyphName,
            drawingId,
            modelDrawing,
            modelBaseline: drawingFingerprint(modelDrawing),
            editorBaseline: drawingFingerprint(editorDrawing),
            editorExpected: null
        };
    }
    /** After an arrow key moved something: what the editor now shows. */
    private notePreviewEditApplied(): void {
        // Supersede any in-flight fetchDrawingData() started before this
        // keystroke so its stale pre-edit snapshot cannot overwrite
        // this.drawingData when its async interpolation call resolves.
        this._drawingDataFetchGeneration++;
        const guard = this._keyboardPreviewCommitState.guard;
        if (!guard || !this.isPreviewEditTargetCurrent(guard)) return;
        guard.editorExpected = drawingFingerprint(
            this.getCurrentDrawingDataFromStack()
        );
    }
    private isPreviewEditTargetCurrent(guard: {
        glyphName: string;
        drawingId: string;
    }): boolean {
        return (
            this.getCurrentDrawingId() === guard.drawingId &&
            this.getCurrentGlyphModel()?.name === guard.glyphName
        );
    }
    /**
     * True when the model drawing the edit started on was replaced by one
     * that differs from it: the documents changed under the pending edit,
     * and writing the editor's drawing would undo that change.
     */
    private previewEditConflicts(guard: {
        modelDrawing: object | null;
        modelBaseline: string;
        editorExpected: string | null;
    }): boolean {
        const current = this.previewEditModelDrawing();
        if (current === guard.modelDrawing) return false;
        if (!current) return true;
        // A rebuilt model drawing still at the edit's starting point, or
        // already carrying the editor's own preview, is not a conflict: the
        // live preview writes the move into whichever model drawing is
        // current. Only a drawing that is neither changed under the edit.
        const fingerprint = drawingFingerprint(current);
        return (
            fingerprint !== guard.modelBaseline &&
            fingerprint !== guard.editorExpected
        );
    }
    /**
     * After a keyboard preview commit: an edit that changed what the editor
     * shows must have changed the model drawing, and the model must match
     * the glyph's document. Anything else is a lost edit; it is recorded
     * and shown, never dropped silently.
     */
    private verifyPreviewEditCommitted(reason: string): void {
        const guard = this._keyboardPreviewCommitState.guard;
        if (
            !guard ||
            guard.editorExpected === null ||
            guard.editorExpected === guard.editorBaseline
        )
            return;
        const committed = drawingFingerprint(this.previewEditModelDrawing());
        if (committed === guard.modelBaseline) {
            this.reportPreviewEditLost(guard, 'not-written', reason, {
                committed
            });
            return;
        }
        const engine = window.patchSyncEngine as unknown as
            | {
                  livePreviewDrawingDiffers?: (target: {
                      glyphName: string;
                      layerId: string;
                  }) => boolean;
              }
            | undefined;
        if (
            typeof engine?.livePreviewDrawingDiffers === 'function' &&
            engine.livePreviewDrawingDiffers({
                glyphName: guard.glyphName,
                layerId: guard.drawingId
            })
        ) {
            this.reportPreviewEditLost(
                guard,
                'model-differs-from-document',
                reason,
                { committed }
            );
        }
    }
    private reportPreviewEditLost(
        guard: {
            glyphName: string;
            drawingId: string;
            modelBaseline: string;
            editorExpected: string | null;
        },
        cause:
            | 'not-written'
            | 'conflict'
            | 'drawing-removed'
            | 'model-differs-from-document',
        reason: string,
        extra: Record<string, unknown> = {}
    ): void {
        const detail = {
            glyphName: guard.glyphName,
            drawingId: guard.drawingId,
            cause,
            reason,
            modelBaseline: guard.modelBaseline,
            editorExpected: guard.editorExpected,
            ...extra
        };
        pushCollabIntegrityEvent('preview-edit-lost', detail);
        recordCollabTrace('preview-edit-lost', [guard.glyphName], detail);
        console.error(
            `[OutlineEditor] Arrow-key edit of ${guard.glyphName}/${guard.drawingId} lost (${cause}, ${reason})`,
            detail
        );
        const glyph = `“${guard.glyphName}”`;
        showNotice(
            cause === 'conflict'
                ? `Your arrow-key change to ${glyph} wasn’t saved: a collaborator changed the same drawing at the same time. Their change was kept, so please make yours again.`
                : cause === 'drawing-removed'
                  ? `Your arrow-key change to ${glyph} wasn’t saved: the drawing was removed.`
                  : `Your arrow-key change to ${glyph} wasn’t saved: the glyph was reloaded before the change was written. Please make it again.`
        );
    }
    /**
     * Call before the edited drawing is reloaded from the model. A pending
     * arrow-key edit is written first; while a commit is writing or in
     * flight the reload waits for it ('deferred').
     */
    private protectPendingPreviewBeforeReload(
        reason: string
    ): 'proceed' | 'deferred' {
        if (this._isKeyboardPreviewCommitBusy()) {
            this._markRefreshAfterPreviewCommit();
            return 'deferred';
        }
        if (this._keyboardPreviewCommitState.kind === 'pending')
            this.commitPendingKeyboardPreviewNow(reason);
        return 'proceed';
    }
    /** Listen for glyph model rebuilds of the current engine. */
    private ensureGlyphModelRebuildSubscription(): void {
        const engine = window.patchSyncEngine as unknown as
            GlyphModelRebuildSource | undefined;
        const current = this._glyphModelRebuildSubscription;
        if (current?.engine === engine) return;
        for (const unsubscribe of current?.unsubscribe ?? []) unsubscribe();
        this._glyphModelRebuildSubscription = null;
        if (!engine) return;
        const unsubscribe: Array<() => void> = [];
        if (typeof engine.onBeforeGlyphModelRebuild === 'function') {
            unsubscribe.push(
                engine.onBeforeGlyphModelRebuild((event) =>
                    this.beforeGlyphModelRebuild(event)
                )
            );
        }
        if (typeof engine.onGlyphModelRebuilt === 'function') {
            unsubscribe.push(
                engine.onGlyphModelRebuilt((event) =>
                    this.onGlyphModelRebuilt(event)
                )
            );
        }
        this._glyphModelRebuildSubscription = { engine, unsubscribe };
    }
    /** Glyphs whose rebuild replaces what the editor is editing. */
    private glyphModelRebuildTouchesEdit(
        event: GlyphModelRebuildEvent
    ): boolean {
        if (event.glyphs === null) {
            // Any glyph may have been replaced.
            return true;
        }
        const rebuilt = new Set(event.glyphs);
        const parsed = this.parseGlyphStack();
        const edited = [
            this._keyboardPreviewCommitState.guard?.glyphName,
            this.getCurrentGlyphModel()?.name,
            parsed[0]?.glyphName,
            this.glyphCanvas.getCurrentGlyphName()
        ];
        return edited.some(
            (name) => typeof name === 'string' && rebuilt.has(name)
        );
    }
    /** The engine is about to replace the model objects of these glyphs. */
    beforeGlyphModelRebuild(event: GlyphModelRebuildEvent): void {
        if (
            this._keyboardPreviewCommitState.kind === 'idle' ||
            !this.glyphModelRebuildTouchesEdit(event)
        )
            return;
        if (this._isKeyboardPreviewCommitBusy()) {
            // The editor still holds the edit, and the commit in flight
            // writes it into whatever model drawing exists then. The reload
            // after the rebuild waits for it.
            this._markRefreshAfterPreviewCommit();
            return;
        }
        this.commitPendingKeyboardPreviewNow(
            `before-glyph-model-rebuild:${event.cause}`
        );
    }
    /** The engine replaced the model objects of these glyphs. */
    onGlyphModelRebuilt(event: GlyphModelRebuildEvent): void {
        if (!this.active || !this.glyphModelRebuildTouchesEdit(event)) return;
        if (this.draggingSomething || this.isDragCommitInFlight) {
            // The drag's commit looks the model drawing up when it writes.
            this.pendingRemoteRefreshAfterDrag = true;
            return;
        }
        if (this._isKeyboardPreviewCommitBusy()) {
            // The commit writes the editor's drawing into whatever model
            // drawing exists when it writes; reload after it.
            this._markRefreshAfterPreviewCommit();
            return;
        }
        // This can run inside an engine commit or remote apply, where a
        // commit cannot be made. The queued reload re-resolves the edited
        // drawing from the rebuilt model, and writes a pending arrow-key
        // edit first (protectPendingPreviewBeforeReload).
        this.requestEditedDrawingReload();
    }
    public async flushPendingKeyboardPreviewCommit(): Promise<void> {
        // PM-36: Loop until active drag commit, in-flight keyboard preview,
        // and any newly queued pending keyboard preview commit have all drained.
        for (let guard = 0; guard < 16; guard++) {
            let waited = false;
            if (this._activeDragCommitPromise) {
                waited = true;
                await this._activeDragCommitPromise;
            }
            const inFlight = this._keyboardPreviewInFlightPromise();
            if (inFlight) {
                waited = true;
                await inFlight;
            }
            if (this.hasPendingKeyboardPreviewCommit()) {
                waited = true;
                await this.keyboardPreviewEditFunnel.flushPendingCommit();
            }
            if (this.hasPendingTransientAnchorKeyboardCommit()) {
                waited = true;
                await this.flushTransientAnchorKeyboardCommitAsync();
            }
            if (
                !waited ||
                (!this._activeDragCommitPromise &&
                    !this._keyboardPreviewInFlightPromise() &&
                    !this.hasPendingKeyboardPreviewCommit() &&
                    !this.hasPendingTransientAnchorKeyboardCommit())
            )
                return;
        }
    }
    private armPendingKeyboardPreviewCommit(
        preMoveDesc?: string,
        affectedGlyphNames?: Set<string>
    ): void {
        const state = this._keyboardPreviewCommitState;
        if (state.kind === 'idle') {
            this._keyboardPreviewCommitState = {
                kind: 'pending',
                commit: {
                    preMoveDesc,
                    affectedGlyphNames: affectedGlyphNames
                        ? new Set(affectedGlyphNames)
                        : undefined
                },
                guard: state.guard,
                sidebearingActive: state.sidebearingActive,
                refreshAfterCommit: false
            };
        } else if (state.kind === 'committing') {
            const mergedAffected =
                state.followUpCommit?.affectedGlyphNames || affectedGlyphNames
                    ? new Set<string>([
                          ...(state.followUpCommit?.affectedGlyphNames ?? []),
                          ...(affectedGlyphNames ?? [])
                      ])
                    : undefined;
            state.followUpCommit = {
                preMoveDesc: state.followUpCommit?.preMoveDesc ?? preMoveDesc,
                affectedGlyphNames: mergedAffected
            };
        } else if (affectedGlyphNames)
            state.commit.affectedGlyphNames = new Set(affectedGlyphNames);
        this.keyboardPreviewEditFunnel.scheduleCommit(async () => {
            await this.commitPendingKeyboardPreviewCommit();
        });
    }
    private async refreshFinalSidebearingWorkerStateBeforeCommit(): Promise<void> {
        const currentDrawingId = this.getCurrentDrawingId();
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const sourceGlyphName =
            this.getCurrentGlyphModel()?.name ||
            this.glyphCanvas.getCurrentGlyphName();
        if (!currentDrawingId || !sourceGlyphName || !currentDrawingData)
            return;
        // Single full-scope closure for the whole commit — mouseup reuses the
        // stashed sync targets instead of recomputing.
        this.syncEditorDrawingIntoModelForRecomposition(
            sourceGlyphName,
            currentDrawingId,
            currentDrawingData
        );
        const sourceTargets = [
            { glyphName: sourceGlyphName, layerId: currentDrawingId }
        ];
        // Live drag already recomposed every *visible* glyph with the same
        // engine. The commit pass therefore MUST be a no-op for those glyphs
        // and may only add hidden downstream ones. Capture their pre-commit
        // fingerprints so any drift is reported instead of silently repaired.
        const visibleBaseline = this.captureVisibleRecompositionBaseline();
        const closure = this.computeRecompositionClosure({
            sourceTargets,
            editKinds: new Set(['sidebearing']),
            scope: 'all'
        });
        this.assertCommitRecompositionNoOpForVisibleGlyphs(visibleBaseline);
        const { changedDrawingTargets, workerReplayTargets } =
            resolveDrawingSyncTargetsFromClosure(
                closure,
                sourceTargets,
                this._lastLiveSidebearingRecomposeTargets
            );
        this._sidebearingAffectedGlyphNames = closure.affectedGlyphNames;
        this._pendingSidebearingCommitSync = {
            changedDrawingTargets,
            workerReplayTargets,
            affectedGlyphNames: closure.affectedGlyphNames,
            recomposeTargets: closure.recomposeTargets
        };
        // The closure is the only writer of recomposed metrics. Refresh the
        // editor working copy from that recomposed model — width *and* shapes —
        // so the later saveDrawingData() serializes post-recomposition state
        // instead of clobbering it with pre-recomposition editor geometry.
        this.syncCurrentExactDrawingDataFromModel();
        const widthGlyphNames = new Set<string>([
            sourceGlyphName,
            ...this._lastLiveSidebearingWidthGlyphNames,
            ...closure.recomposeTargets.map((target) => target.glyphName)
        ]);
        const stationId =
            typeof currentDrawingData.master === 'object' &&
            currentDrawingData.master
                ? (currentDrawingData.master as { master?: string }).master ||
                  null
                : null;
        const finalAdvances = this.collectLiveAdvanceWidths(
            widthGlyphNames,
            currentDrawingId,
            stationId
        );
        this.ensureLiveSidebearingSessionBaselines(
            Object.keys(this._lastLiveSidebearingAdvances).length > 0
                ? this._lastLiveSidebearingAdvances
                : finalAdvances
        );
        const deltaAdvances =
            this.computeAdvanceDeltasFromLastLive(finalAdvances);
        if (Object.keys(deltaAdvances).length > 0) {
            refreshLiveGlyphAdvancesWithSelectedGlyphAnchor(
                this.glyphCanvas,
                deltaAdvances,
                { render: false }
            );
        }
        this._lastLiveSidebearingAdvances = { ...finalAdvances };
    }
    private syncEditorDrawingIntoModelForRecomposition(
        glyphName: string,
        drawingId: string,
        currentDrawingData: Babelfont.Layer
    ): void {
        const authoringGlyphName = this.getAuthoringGlyphName(glyphName);
        if (!authoringGlyphName) return;
        const fontModel = fontManager.currentFont?.fontModel;
        const drawingModel = fontModel
            ?.findGlyph(authoringGlyphName)
            ?.findDrawingById(drawingId);
        if (
            !drawingModel ||
            typeof drawingModel.syncFromEditorDrawingData !== 'function'
        )
            return;
        this._reconcilePendingRemoteDrawingFieldsBeforeDragSave(
            currentDrawingData,
            drawingModel
        );
        // Fast path for anchor-only drags: update only the moved anchor
        // coordinates directly via typed Rust fast-paths instead of running
        // toRestingDrawingJson and re-writing all 7 drawing subtrees (shapes,
        // guides, format_specific, etc.) across the JS↔Rust boundary.
        if (
            this._dragType === 'anchor' &&
            Array.isArray(currentDrawingData.anchors)
        ) {
            const modelAnchors = drawingModel.anchors;
            if (
                Array.isArray(modelAnchors) &&
                modelAnchors.length === currentDrawingData.anchors.length
            ) {
                let sameStructure = true;
                for (let i = 0; i < modelAnchors.length; i++) {
                    if (
                        (modelAnchors[i]?.name ?? '') !==
                        (currentDrawingData.anchors[i]?.name ?? '')
                    ) {
                        sameStructure = false;
                        break;
                    }
                }
                if (sameStructure) {
                    withSuppressedModelRecording(() => {
                        withSuppressedMetricsKeyRecompute(() => {
                            let anyChanged = false;
                            for (let i = 0; i < modelAnchors.length; i++) {
                                const src = currentDrawingData.anchors![i];
                                const dst = modelAnchors[i];
                                if (!src || !dst) continue;
                                if (dst.x !== src.x) {
                                    dst.x = src.x;
                                    anyChanged = true;
                                }
                                if (dst.y !== src.y) {
                                    dst.y = src.y;
                                    anyChanged = true;
                                }
                            }
                            if (anyChanged)
                                drawingModel.invalidateLayoutCache?.();
                        });
                    });
                    return;
                }
            }
        }
        const storedJson =
            typeof drawingModel.toJSON === 'function'
                ? (drawingModel.toJSON() as Babelfont.Layer)
                : null;
        this.syncWorkingDrawingDataToModel(currentDrawingData, drawingModel, {
            invalidateShapeCache: true,
            storedJson
        });
    }
    private resolveCurrentWorkingDrawingWritePolicy(
        authoritativeOptionalFields?: readonly string[]
    ): WorkingDrawingWritePolicy {
        return resolveWorkingDrawingWritePolicy({
            dragType: this._dragType,
            isPenDragOrCommit: Boolean(
                this.activePenDrag ||
                this.activePenThicknessDrag ||
                this._penCommitReconcileActive
            ),
            isDraggingPoint: Boolean(this.isDraggingPoint),
            isDraggingComponent: Boolean(this.isDraggingComponent),
            selectedPointCount: this.selectedPoints?.length ?? 0,
            selectedComponentCount: this.selectedComponents?.length ?? 0,
            selectedAnchorCount: this.selectedAnchors?.length ?? 0,
            selectedSidebearingSide:
                this.selectedSidebearingHandle?.side ?? null,
            authoritativeOptionalFields,
            pendingRemoteRefreshAfterDrag: Boolean(
                this.pendingRemoteRefreshAfterDrag
            )
        });
    }
    private syncWorkingDrawingDataToModel(
        currentDrawingData: Babelfont.Layer,
        drawingModel: any,
        options?: {
            reconcilePendingRemote?: boolean;
            invalidateShapeCache?: boolean;
            storedJson?: Babelfont.Layer | null;
            authoritativeOptionalDrawingFields?: string[];
            onAfterSync?: () => void;
        }
    ): void {
        const policy = this.resolveCurrentWorkingDrawingWritePolicy(
            options?.authoritativeOptionalDrawingFields
        );
        const reconciledStoredJson = options?.reconcilePendingRemote
            ? this._reconcilePendingRemoteDrawingFieldsBeforeDragSave(
                  currentDrawingData,
                  drawingModel
              )
            : null;
        const storedJson =
            options?.storedJson !== undefined
                ? options.storedJson
                : reconciledStoredJson !== null
                  ? reconciledStoredJson
                  : typeof drawingModel.toJSON === 'function'
                    ? (drawingModel.toJSON() as Babelfont.Layer)
                    : null;
        if (
            policy.reconcileFromStored.width &&
            storedJson &&
            typeof storedJson.width === 'number' &&
            Number.isFinite(storedJson.width)
        ) {
            currentDrawingData.width = storedJson.width;
        }
        if (policy.reconcileFromStored.anchors && storedJson) {
            currentDrawingData.anchors = Array.isArray(storedJson.anchors)
                ? cloneJsonValue(storedJson.anchors)
                : [];
        }
        if (policy.reconcileFromStored.guides && storedJson) {
            currentDrawingData.guides = Array.isArray(storedJson.guides)
                ? cloneJsonValue(storedJson.guides)
                : [];
        }
        const shouldSyncAnchors =
            policy.writeAnchors &&
            Array.isArray(currentDrawingData.anchors) &&
            (currentDrawingData.anchors.length > 0 ||
                Array.isArray(storedJson?.anchors));
        const shouldSyncGuides =
            policy.writeGuides &&
            Array.isArray(currentDrawingData.guides) &&
            (currentDrawingData.guides.length > 0 ||
                Array.isArray(storedJson?.guides));
        const shouldSyncFormatSpecific =
            policy.writeFormatSpecific &&
            !!currentDrawingData.format_specific &&
            Object.keys(currentDrawingData.format_specific).length > 0;
        withSuppressedModelRecording(() => {
            if (options?.invalidateShapeCache) {
                drawingModel.invalidateShapeCache?.();
            }
            drawingModel.syncFromEditorDrawingData({
                ...(policy.writeMetrics && {
                    width: currentDrawingData.width,
                    height: currentDrawingData.height,
                    vertWidth: currentDrawingData.vertWidth
                }),
                ...(policy.writeShapes && {
                    shapes: currentDrawingData.shapes
                }),
                ...(shouldSyncAnchors && {
                    anchors: currentDrawingData.anchors
                }),
                ...(shouldSyncGuides && {
                    guides: currentDrawingData.guides
                }),
                ...(shouldSyncFormatSpecific && {
                    format_specific: currentDrawingData.format_specific
                })
            });
            options?.onAfterSync?.();
        });
    }
    private computeAdvanceDeltasFromLastLive(
        finalAdvances: Record<string, number>
    ): Record<string, number> {
        const deltas: Record<string, number> = {};
        const previous = this._lastLiveSidebearingAdvances;
        for (const [glyphName, nextWidth] of Object.entries(finalAdvances)) {
            const prevWidth = previous[glyphName];
            if (
                prevWidth !== undefined &&
                Math.abs(nextWidth - prevWidth) > 0.01
            )
                deltas[glyphName] = nextWidth - prevWidth;
        }
        return deltas;
    }
    private normalizeDrawingDataForDriftCheck(drawingData: unknown): string {
        if (!drawingData) return 'null';
        const normalizeDrawingForRust = (fontManager as any)
            .normalizeDrawingForRust as
            ((drawing: unknown) => unknown) | undefined;
        if (typeof normalizeDrawingForRust !== 'function')
            return JSON.stringify(drawingData);
        return JSON.stringify(
            normalizeDrawingForRust.call(fontManager, drawingData)
        );
    }
    /**
     * Fingerprint every currently visible glyph drawing that automatic
     * composition / metrics-key inheritance could rewrite. Used to prove the
     * commit recomposition pass is a no-op for glyphs the live drag already
     * recomposed with the same engine.
     */
    private captureVisibleRecompositionBaseline(): Map<
        string,
        {
            rustFp: string | null;
            width: number;
            lsb: number | null;
            rsb: number | null;
            normalizedJson: string | null;
        }
    > {
        const baseline = new Map<
            string,
            {
                rustFp: string | null;
                width: number;
                lsb: number | null;
                rsb: number | null;
                normalizedJson: string | null;
            }
        >();
        if (!APP_SETTINGS.IN_BROWSER_LIVE_TESTS.ENABLE_WORKER_DRIFT_CHECKS)
            return baseline;
        const fontModel = fontManager.currentFont?.fontModel;
        const drawingId = this.getCurrentDrawingId();
        if (!fontModel || !drawingId) return baseline;
        const rawGlyphs =
            (
                fontModel as unknown as { _doc?: () => { glyphs?: unknown } }
            )._doc?.()?.glyphs ??
            (fontModel as unknown as { glyphs?: unknown }).glyphs;
        const visibleGlyphNames = new Set<string>([
            ...(fontManager.getLiveVisibleGlyphNames?.() || []),
            ...(this.glyphCanvas?.textRunEditor?.glyphNameBuffer || [])
        ]);
        for (const glyphName of visibleGlyphNames) {
            const glyph = fontModel.findGlyph?.(glyphName);
            const drawing = glyph?.findDrawingById?.(drawingId);
            if (!drawing || typeof drawing.toJSON !== 'function') continue;
            const rustFp = computeRustDocDrawingFingerprint(
                rawGlyphs,
                glyphName,
                drawingId
            );
            const width = Number(drawing.width ?? 0);
            const lsb = typeof drawing.lsb === 'number' ? drawing.lsb : null;
            const rsb = typeof drawing.rsb === 'number' ? drawing.rsb : null;
            baseline.set(`${glyphName}@@${drawingId}`, {
                rustFp,
                width,
                lsb,
                rsb,
                normalizedJson:
                    rustFp !== null
                        ? null
                        : this.normalizeDrawingDataForDriftCheck(
                              drawing.toJSON()
                          )
            });
        }
        return baseline;
    }
    /**
     * Rule: the live drag pass and the commit pass run the same recomposition
     * engine over the same model data; the only difference is how many glyphs
     * are in scope (visible vs all). Therefore the commit pass must not change
     * any glyph that was already visible during the drag. A mismatch means the
     * live pass under-recomposed or a non-engine writer mutated the model in
     * between, and is reported rather than silently corrected.
     */
    private assertCommitRecompositionNoOpForVisibleGlyphs(
        baseline: Map<
            string,
            {
                rustFp: string | null;
                width: number;
                lsb: number | null;
                rsb: number | null;
                normalizedJson: string | null;
            }
        >
    ): void {
        if (!APP_SETTINGS.IN_BROWSER_LIVE_TESTS.ENABLE_WORKER_DRIFT_CHECKS)
            return;
        if (baseline.size === 0) return;
        const fontModel = fontManager.currentFont?.fontModel;
        const drawingId = this.getCurrentDrawingId();
        if (!fontModel || !drawingId) return;
        const rawGlyphs =
            (
                fontModel as unknown as { _doc?: () => { glyphs?: unknown } }
            )._doc?.()?.glyphs ??
            (fontModel as unknown as { glyphs?: unknown }).glyphs;
        const drifted: string[] = [];
        for (const [key, expected] of baseline) {
            const glyphName = key.slice(0, key.indexOf('@@'));
            const glyph = fontModel.findGlyph?.(glyphName);
            const drawing = glyph?.findDrawingById?.(drawingId);
            if (!drawing || typeof drawing.toJSON !== 'function') continue;
            if (expected.rustFp !== null) {
                const actualRustFp = computeRustDocDrawingFingerprint(
                    rawGlyphs,
                    glyphName,
                    drawingId
                );
                const actualWidth = Number(drawing.width ?? 0);
                const actualLsb =
                    typeof drawing.lsb === 'number' ? drawing.lsb : null;
                const actualRsb =
                    typeof drawing.rsb === 'number' ? drawing.rsb : null;
                if (
                    actualRustFp === expected.rustFp &&
                    actualWidth === expected.width &&
                    actualLsb === expected.lsb &&
                    actualRsb === expected.rsb
                ) {
                    continue;
                }
                const actualNormalized = this.normalizeDrawingDataForDriftCheck(
                    drawing.toJSON()
                );
                drifted.push(
                    `${glyphName}/${drawingId}: liveFp=${expected.rustFp}(w=${expected.width},lsb=${expected.lsb},rsb=${expected.rsb}) commitFp=${actualRustFp}(w=${actualWidth},lsb=${actualLsb},rsb=${actualRsb}) commit=${actualNormalized}`
                );
                continue;
            }
            const actualFingerprint = this.normalizeDrawingDataForDriftCheck(
                drawing.toJSON()
            );
            if (actualFingerprint !== expected.normalizedJson) {
                drifted.push(
                    `${glyphName}/${drawingId}: live=${expected.normalizedJson} commit=${actualFingerprint}`
                );
            }
        }
        if (drifted.length === 0) return;
        console.error(
            'Commit recomposition changed glyphs that were already recomposed live. ' +
                'Live and commit passes must share one engine and one data source.\n' +
                drifted.join('\n')
        );
    }
    private rebuildAutomaticCompositesForCurrentEditedGlyph(options?: {
        limitToDragVisibleGlyphs?: boolean;
        allowedGlyphNames?: Set<string>;
        changedGlyphNames?: Iterable<string>;
        rebuiltGlyphNames?: Set<string>;
    }): Set<string> {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const currentDrawingId = this.getCurrentDrawingId();
        const parsed = this.parseGlyphStack();
        const rawGlyphName =
            parsed.length > 0
                ? parsed[parsed.length - 1].glyphName
                : this.glyphCanvas.getCurrentGlyphName();
        const glyphName = this.getAuthoringGlyphName(rawGlyphName);
        const fontModel = fontManager.currentFont?.fontModel;
        if (
            !currentDrawingData ||
            currentDrawingData.isInterpolated ||
            !currentDrawingId ||
            !glyphName ||
            !fontModel
        )
            return new Set();
        const glyph = fontModel.findGlyph(glyphName);
        const drawingModel = glyph?.findDrawingById(currentDrawingId);
        if (!glyph || !drawingModel) return new Set();
        const changedGlyphNames = new Set(
            Array.from(options?.changedGlyphNames || [glyphName]).filter(
                (candidateGlyphName): candidateGlyphName is string =>
                    typeof candidateGlyphName === 'string' &&
                    candidateGlyphName.length > 0 &&
                    candidateGlyphName !== 'undefined'
            )
        );
        if (changedGlyphNames.size === 0) return new Set();
        if (
            typeof drawingModel.syncFromEditorDrawingData !== 'function' ||
            typeof fontModel.rebuildAutomaticCompositesForGlyphs !== 'function'
        )
            return new Set(changedGlyphNames);
        // PM-14: Reconcile any pending remote drawing fields before syncing
        // the working copy into `drawingModel`, guard optional `anchors` /
        // `guides`, and wrap in `withSuppressedModelRecording` (matching
        // `rebuild()`).
        this.syncWorkingDrawingDataToModel(currentDrawingData, drawingModel, {
            reconcilePendingRemote: true
        });
        const affectedGlyphNames = new Set<string>([glyphName]);
        const allowedGlyphNames = options?.allowedGlyphNames
            ? new Set(options.allowedGlyphNames)
            : options?.limitToDragVisibleGlyphs
              ? fontManager.getAutomaticCompositionDragScopeGlyphNames(
                    glyphName,
                    fontModel
                )
              : undefined;
        const rebuild = () => {
            for (const affectedGlyphName of fontModel.rebuildAutomaticCompositesForGlyphs(
                changedGlyphNames,
                {
                    ...(allowedGlyphNames ? { allowedGlyphNames } : undefined),
                    ...(currentDrawingId
                        ? {
                              preferredDrawingId: currentDrawingId,
                              preferredSourceGlyphName: glyphName
                          }
                        : undefined)
                }
            )) {
                affectedGlyphNames.add(affectedGlyphName);
                options?.rebuiltGlyphNames?.add(affectedGlyphName);
            }
        };
        const bridge = window.patchSyncEngine;
        const wrappedRebuild = () =>
            withSuppressedModelRecording(() =>
                withSuppressedMetricsKeyRecompute(() => {
                    if (
                        typeof fontModel.invalidateLayoutCachesForGlyphs ===
                        'function'
                    ) {
                        const invalidationGlyphNames =
                            typeof fontModel.collectComponentDependentGlyphs ===
                            'function'
                                ? fontModel.collectComponentDependentGlyphs(
                                      changedGlyphNames,
                                      {
                                          includeSourceGlyphNames: true,
                                          ...(allowedGlyphNames
                                              ? {
                                                    retainGlyphNames:
                                                        allowedGlyphNames
                                                }
                                              : {})
                                      }
                                  )
                                : new Set(changedGlyphNames);
                        fontModel.invalidateLayoutCachesForGlyphs(
                            invalidationGlyphNames
                        );
                    }
                    rebuild();
                })
            );
        if (bridge?.runWithoutRecording)
            bridge.runWithoutRecording(wrappedRebuild);
        else wrappedRebuild();
        if (typeof fontModel.collectComponentDependentGlyphs === 'function') {
            const transitiveAffectedGlyphNames = allowedGlyphNames
                ? fontModel.collectComponentDependentGlyphs(
                      affectedGlyphNames,
                      {
                          retainGlyphNames: allowedGlyphNames
                      }
                  )
                : fontModel.collectComponentDependentGlyphs(affectedGlyphNames);
            for (const affectedGlyphName of transitiveAffectedGlyphNames)
                affectedGlyphNames.add(affectedGlyphName);
        }
        return affectedGlyphNames;
    }
    private async syncDependentGlyphsAfterAnchorEdit(
        glyphName: string | null | undefined,
        affectedGlyphNames: Set<string>,
        options?: {
            liveVisibleOnly?: boolean;
            explicitDrawingInput?: ExplicitDrawingCacheInput;
        }
    ): Promise<void> {
        return this.runDependentGlyphSync(
            glyphName,
            affectedGlyphNames,
            options,
            async ({ currentFont, currentDrawingId, downstreamGlyphNames }) => {
                const refreshSourceGlyphPromise =
                    glyphName && currentDrawingId
                        ? fontManager.refreshWorkerCacheForReplayTargets([
                              {
                                  glyphName,
                                  layerId: currentDrawingId
                              }
                          ])
                        : Promise.resolve(false);
                if (downstreamGlyphNames.length === 0) return;
                if (
                    Array.isArray(currentFont.babelfontData?.glyphs) &&
                    !this.syncDrawingTargetsToCanonicalStorage(
                        this.collectMatchingDrawingWorkerReplayTargets(
                            affectedGlyphNames,
                            currentDrawingId
                        ),
                        {
                            contextLabel: 'anchor cascade drawings',
                            requireNonEmpty: true
                        }
                    )
                )
                    return;
                await refreshSourceGlyphPromise;
                await fontManager.refreshGlyphsAfterModelBatch(
                    downstreamGlyphNames,
                    currentDrawingId
                );
                fontManager.forceFullEditingCacheRefresh = true;
                currentFont.requestRecompileWithoutDataChange();
                window.autoCompileManager?.checkAndSchedule?.();
            }
        );
    }
    private resetLiveAnchorRefreshState(): void {
        this.liveDragEditFunnel?.clearQueued?.();
        this._cachedAnchorDragScopeSourceGlyphName = null;
        this._cachedAnchorDragScopeVisibleKey = '';
        this._cachedAnchorDragScopeGlyphNames = null;
        this._lastLiveAnchorPreviewTargets = [];
        this._lastLiveAnchorRecomposeTargets = [];
        this._anchorDragHasCascadeDependents = false;
        this._anchorPreviewGate?.reset?.();
        this.resetLiveOutlineRefreshState();
        this.resetLiveSidebearingRefreshState();
    }
    private armAnchorPreviewFallbackTimer(): void {
        this.armCascadePreviewFallbackTimer(
            this._anchorPreviewGate,
            (coalesced) => {
                this.glyphCanvas.render();
                this.drainCoalescedAnchorDragEvent(coalesced);
            }
        );
    }
    private drainCoalescedAnchorDragEvent(coalesced: {
        wasDirty: boolean;
        latestEvent: MouseEvent | null;
    }): void {
        this.drainCoalescedMouseMoveDragGate(
            this._anchorPreviewGate,
            coalesced,
            () => this.isDraggingAnchor
        );
    }
    markLiveAnchorPreviewPresented(incomingRevision?: number): void {
        const released =
            this._anchorPreviewGate.consumeReleaseIfRevisionAtLeast(
                incomingRevision
            );
        if (!released) return;
        this.drainCoalescedAnchorDragEvent(released);
    }
    private getCachedAnchorDragScopeGlyphNames(
        sourceGlyphName: string,
        fontModel: NonNullable<typeof fontManager.currentFont>['fontModel']
    ): Set<string> {
        const visibleKey = fontManager
            .getLiveVisibleGlyphNames()
            .join('\u0000');
        if (
            this._cachedAnchorDragScopeGlyphNames &&
            this._cachedAnchorDragScopeSourceGlyphName === sourceGlyphName &&
            this._cachedAnchorDragScopeVisibleKey === visibleKey
        )
            return this._cachedAnchorDragScopeGlyphNames;
        const scopedGlyphNames =
            fontManager.getAutomaticCompositionDragScopeGlyphNames(
                sourceGlyphName,
                fontModel
            );
        this._cachedAnchorDragScopeSourceGlyphName = sourceGlyphName;
        this._cachedAnchorDragScopeVisibleKey = visibleKey;
        this._cachedAnchorDragScopeGlyphNames = scopedGlyphNames;
        return scopedGlyphNames;
    }
    /**
     * Sync editor → model and run one visible-scope closure for the active
     * anchor drag. Caches preview targets so the funnel can stage without
     * mutating again.
     */
    private prepareLiveVisibleAnchorDependentRefresh(): boolean {
        const fontModel = fontManager.currentFont?.fontModel;
        const sourceGlyphName = this.getCurrentGlyphModel()?.name;
        const currentDrawingId = this.getCurrentDrawingId();
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (
            !fontModel ||
            !sourceGlyphName ||
            !currentDrawingId ||
            !currentDrawingData
        )
            return false;
        this.syncEditorDrawingIntoModelForRecomposition(
            sourceGlyphName,
            currentDrawingId,
            currentDrawingData
        );
        const closure = this.computeRecompositionClosure({
            sourceTargets: [
                {
                    glyphName: sourceGlyphName,
                    layerId: currentDrawingId
                }
            ],
            editKinds: new Set(['anchor']),
            scope: 'visible'
        });
        this._anchorAffectedGlyphNames = closure.affectedGlyphNames;
        // Union across ticks BEFORE building preview targets: a zero-delta
        // mousemove tick (sub-pixel movement or snapping) produces an empty
        // closure.recomposeTargets because the model already matches the
        // dragged anchor, yet earlier ticks mutated those composites relative
        // to the committed base font. Keeping the union ensures PREVIEW_OVERLAY
        // never drops already-recomposed composites for a frame.
        this._lastLiveAnchorRecomposeTargets = normalizeWorkerReplayTargets([
            ...this._lastLiveAnchorRecomposeTargets,
            ...closure.recomposeTargets
        ]);
        this._anchorDragHasCascadeDependents =
            this._lastLiveAnchorRecomposeTargets.length > 0 ||
            closure.dependentTargets.length > 0;
        // Anchor edits only mutate the source glyph's anchors and automatic
        // composites whose component placement recomposed; non-automatic
        // dependents (invalidateTargets) have unchanged stored drawings.
        this._lastLiveAnchorPreviewTargets = normalizeWorkerReplayTargets([
            {
                glyphName: sourceGlyphName,
                layerId: currentDrawingId
            },
            ...this._lastLiveAnchorRecomposeTargets
        ]);
        return closure.allTargets.length > 0;
    }
    private queueLiveVisibleDependentRefresh(options: {
        kind: 'anchor' | 'sidebearing';
        changeSource: 'mouse-drag-anchor' | 'mouse-drag-sidebearing';
        getTargets: () => Array<{ glyphName: string; layerId: string }>;
        isActive: () => boolean;
        beforeQueue?: () => boolean | void;
        includeExplicitCacheInput?: boolean;
        errorLabel: string;
    }): void {
        const previewTargets = [...options.getTargets()];
        const currentDrawingId = this.getCurrentDrawingId();
        if (!currentDrawingId || previewTargets.length === 0) return;
        if (options.beforeQueue?.() === false) return;
        this.liveDragEditFunnel.queue({
            kind: options.kind,
            compile: {
                changeSource: options.changeSource,
                editType: options.kind
            },
            isActive: options.isActive,
            run: async () => {
                // Stage-only: mutation already ran before queueing. Funnel
                // coalescing owns "latest generation"; a successful stage must
                // wake compile even if newer ticks arrived during the await.
                const current = options.getTargets();
                const latestTargets =
                    current.length > 0 ? current : previewTargets;
                const drawingId =
                    this.getCurrentDrawingId() || currentDrawingId;
                if (latestTargets.length === 0) return false;
                await this.stageLivePreviewTargets(
                    latestTargets,
                    drawingId,
                    options.includeExplicitCacheInput
                        ? this.getCurrentExplicitDrawingCacheInput()
                        : undefined
                );
                return true;
            },
            onError: (error) => {
                console.error(
                    `[OutlineEditor] Error refreshing live ${options.errorLabel}:`,
                    error
                );
            }
        });
    }
    private queueLiveVisibleAnchorDependentRefresh(): void {
        if (!this.prepareLiveVisibleAnchorDependentRefresh()) return;
        this.queueLiveVisibleDependentRefresh({
            kind: 'anchor',
            changeSource: 'mouse-drag-anchor',
            getTargets: () => this._lastLiveAnchorPreviewTargets,
            isActive: () =>
                this.draggingSomething &&
                (this.isDraggingAnchor || this.isResizingSelection),
            beforeQueue: () => {
                if (
                    this.isDraggingAnchor &&
                    this._anchorDragHasCascadeDependents &&
                    window.fontCompilation?.isInitialized
                )
                    this.armAnchorPreviewFallbackTimer();
            },
            errorLabel: 'anchor-dependent glyphs'
        });
    }
    private collectMatchingDrawingWorkerReplayTargets(
        glyphNames: Iterable<string>,
        drawingId?: string | null
    ): Array<{ glyphName: string; layerId: string }> {
        if (!drawingId) return [];
        const fontModel = fontManager.currentFont?.fontModel;
        if (!fontModel) return [];
        const sourceGlyphName = this.getCurrentGlyphModel()?.name;
        const sourceDrawing = sourceGlyphName
            ? fontModel.findGlyph(sourceGlyphName)?.findDrawingById(drawingId)
            : null;
        return normalizeWorkerReplayTargets(
            Array.from(new Set(glyphNames)).map((glyphName) => {
                const glyph = fontModel.findGlyph(glyphName);
                const matchedDrawing =
                    glyph?.findDrawingById(drawingId) ??
                    sourceDrawing?.getMatchingDrawingOnGlyph?.(glyphName);
                return matchedDrawing?.id
                    ? { glyphName, layerId: matchedDrawing.id }
                    : null;
            })
        );
    }
    /**
     * Unified recomposition closure: delegates to the shared
     * `computeDrawingRecompositionClosure` in recomposition-closure.ts.
     *
     * Every committed edit path MUST call this before emitting a Yjs packet.
     * Live drag paths use `scope: 'visible'`; all committed edits (keyboard,
     * drag-end, undo, redo, remote) use `scope: 'all'`.
     *
     * The returned `allTargets` is the authoritative replay superset that
     * should be stamped as `workerReplayTargets`. `recomposeTargets` (plus
     * the source) are the only drawings that may be written as Yjs snapshots.
     */
    private computeRecompositionClosure(options: {
        sourceTargets: Array<{ glyphName: string; layerId: string }>;
        editKinds: Set<'outline' | 'anchor' | 'sidebearing' | 'component'>;
        scope: 'visible' | 'all';
        activeDrawingId?: string | null;
    }): {
        allTargets: Array<{ glyphName: string; layerId: string }>;
        recomposeTargets: Array<{ glyphName: string; layerId: string }>;
        invalidateTargets: Array<{ glyphName: string; layerId: string }>;
        dependentTargets: Array<{ glyphName: string; layerId: string }>;
        affectedGlyphNames: Set<string>;
        recomposeGlyphNames: Set<string>;
        invalidateGlyphNames: Set<string>;
    } {
        const fontModel = fontManager.currentFont?.fontModel;
        if (!fontModel) {
            return {
                allTargets: options.sourceTargets,
                recomposeTargets: [],
                invalidateTargets: [],
                dependentTargets: [],
                affectedGlyphNames: new Set(
                    options.sourceTargets
                        .map((t) => t.glyphName)
                        .filter((n): n is string => !!n)
                ),
                recomposeGlyphNames: new Set(),
                invalidateGlyphNames: new Set()
            };
        }
        const effectiveDrawingId =
            options.activeDrawingId ?? this.getCurrentDrawingId();
        // Derive visible glyph names from the live canvas text run and the
        // font-manager subset snapshot. Prefer this.glyphCanvas over
        // window.glyphCanvas so tests and linked contexts still expand
        // metrics-key dependents that appear in the text run.
        const parsedStack = this.parseGlyphStack();
        const visibleGlyphNames =
            options.scope === 'visible'
                ? new Set([
                      ...(fontManager.getLiveVisibleGlyphNames?.() || []),
                      ...(this.glyphCanvas?.textRunEditor?.glyphNameBuffer ||
                          []),
                      ...parsedStack
                          .map((entry) => entry.glyphName)
                          .filter((name): name is string => !!name),
                      ...(this.getCurrentGlyphModel()?.name
                          ? [this.getCurrentGlyphModel()!.name]
                          : [])
                  ])
                : undefined;
        const closure = computeDrawingRecompositionClosure({
            sourceTargets: options.sourceTargets,
            editKinds: options.editKinds,
            scope: options.scope,
            fontModel: fontModel as any,
            activeDrawingId: effectiveDrawingId,
            sourceGlyphName: this.getCurrentGlyphModel()?.name,
            suppressor: window.patchSyncEngine ?? undefined,
            visibleGlyphNames
        });
        // Keep ancestor component transforms and widths in `this.drawingData`
        // live-synced while editing a nested component (e.g. `odieresis > o`),
        // without clobbering the leaf `layerData` object currently being dragged.
        if (
            parsedStack.length > 1 &&
            this.drawingData &&
            closure.recomposeGlyphNames.size > 0
        ) {
            let levelDrawingData: any = this.drawingData;
            for (let i = 0; i < parsedStack.length - 1; i++) {
                if (!levelDrawingData) break;
                const entry = parsedStack[i];
                if (closure.recomposeGlyphNames.has(entry.glyphName)) {
                    const modelDrawing = fontModel
                        .findGlyph(entry.glyphName)
                        ?.findDrawingById(
                            this.denormalizeGlyphStackDrawingId(
                                entry.layerId
                            ) ||
                                effectiveDrawingId ||
                                ''
                        );
                    const rawDrawing = modelDrawing?.toJSON?.() as
                        | {
                              width?: number;
                              shapes?: Array<{
                                  reference?: string;
                                  transform?: any;
                              }>;
                          }
                        | undefined;
                    if (rawDrawing) {
                        if (typeof rawDrawing.width === 'number')
                            levelDrawingData.width = rawDrawing.width;
                        if (
                            Array.isArray(rawDrawing.shapes) &&
                            Array.isArray(levelDrawingData.shapes)
                        ) {
                            const count = Math.min(
                                rawDrawing.shapes.length,
                                levelDrawingData.shapes.length
                            );
                            for (let s = 0; s < count; s++) {
                                const modelShape = rawDrawing.shapes[s];
                                const localShape = levelDrawingData.shapes[s];
                                if (
                                    modelShape &&
                                    localShape &&
                                    'reference' in modelShape &&
                                    'reference' in localShape &&
                                    modelShape.transform !== undefined
                                ) {
                                    localShape.transform = cloneJsonValue(
                                        modelShape.transform
                                    );
                                }
                            }
                        }
                    }
                }
                const nextCompIdx = parsedStack[i + 1]?.componentIndex;
                levelDrawingData =
                    typeof nextCompIdx === 'number'
                        ? levelDrawingData.shapes?.[nextCompIdx]?.layerData
                        : null;
            }
        }
        return closure;
    }
    /**
     * Derive the set of active edit kinds from the current selection and drag
     * state.  Mixed selections (e.g. points + anchors + components selected at
     * once) produce a superset so the recomposition closure covers all affected
     * object types.
     */
    private getCurrentSelectionEditKinds(): Set<
        'outline' | 'anchor' | 'sidebearing' | 'component'
    > {
        const kinds = new Set<
            'outline' | 'anchor' | 'sidebearing' | 'component'
        >();
        if (this.selectedPoints.length > 0) kinds.add('outline');
        if (this.selectedAnchors.length > 0) kinds.add('anchor');
        if (this.selectedComponents.length > 0) kinds.add('component');
        if (this.selectedSidebearingHandle) kinds.add('sidebearing');
        // Drag type also contributes.
        if (this._dragType === 'point' || this._dragType === 'transform')
            kinds.add('outline');
        if (this._dragType === 'anchor') kinds.add('anchor');
        if (this._dragType === 'component') kinds.add('component');
        if (this._dragType === 'sidebearing') kinds.add('sidebearing');
        return kinds;
    }
    private getAuthoritativeOptionalDrawingFields(
        editKinds: ReadonlySet<
            'outline' | 'anchor' | 'sidebearing' | 'component'
        >,
        dragType: string | null = this._dragType
    ): Array<'anchors' | 'guides' | 'format_specific'> {
        const fields = new Set<'anchors' | 'guides' | 'format_specific'>();
        if (
            editKinds.has('anchor') ||
            editKinds.has('sidebearing') ||
            (this.selectedAnchors?.length ?? 0) > 0
        )
            fields.add('anchors');
        if (editKinds.has('sidebearing')) fields.add('format_specific');
        if (dragType === 'guide') fields.add('guides');
        return [...fields];
    }
    private refreshLiveVisibleAnchorDependents(now: number): void {
        if (!this._hasMoved) return;
        this.queueLiveVisibleAnchorDependentRefresh();
    }
    /**
     * Drop live sidebearing preview overlays, session baselines, and queued
     * live-drag stages. Idle committed packets use the canvas viewer lock
     * instead of this live bbox-center anchor.
     */
    private resetLiveSidebearingRefreshState(options?: {
        preservePendingBboxAnchor?: boolean;
    }): void {
        if (this._sidebearingDragFrame !== null) {
            cancelAnimationFrame(this._sidebearingDragFrame);
            this._sidebearingDragFrame = null;
        }
        this.liveDragEditFunnel?.clearQueued?.();
        this._lastLiveSidebearingAdvances = {};
        this._liveSidebearingSessionStartWidths = {};
        this._liveSidebearingSessionStartShapedAx = null;
        this.activeSidebearingDragLayout = null;
        if (!options?.preservePendingBboxAnchor)
            this._pendingSidebearingBboxCenterAnchorScreen = null;
        this._keyboardPreviewCommitState.sidebearingActive = false;
        this._sidebearingPointerBaselineReady = false;
        this._lastLiveSidebearingPreviewTargets = [];
        this._lastLiveSidebearingRecomposeTargets = [];
        this._lastLiveSidebearingWidthGlyphNames = new Set();
        this._pendingSidebearingCommitSync = null;
        this._lastLiveAnchorPreviewTargets = [];
        if (this._sidebearingPaintFrame !== null) {
            cancelAnimationFrame(this._sidebearingPaintFrame);
            this._sidebearingPaintFrame = null;
        }
        this._sidebearingPreviewGate.reset();
    }
    /**
     * True while a mouse sidebearing drag or keyboard sidebearing burst owns
     * the live preview overlay and must not be vacuumed by the commit funnel.
     */
    isLiveSidebearingInteractionActive(): boolean {
        return (
            this.isDraggingSidebearing ||
            this._keyboardPreviewCommitState.sidebearingActive
        );
    }
    /**
     * Advance-width overlay for metrics drawing during a live sidebearing
     * session. Returns null when idle so canvas uses `drawingData.width`.
     */
    getLiveSidebearingOverlayWidth(): number | null {
        if (!this.isLiveSidebearingInteractionActive()) return null;
        const width = this.activeSidebearingDragLayout?.width;
        return typeof width === 'number' && Number.isFinite(width)
            ? width
            : null;
    }
    /**
     * Drop leftover live sidebearing canvas state after an idle committed
     * packet. No-op while a drag or keyboard burst is still active.
     */
    clearIdleLiveSidebearingPreview(): void {
        if (this.isLiveSidebearingInteractionActive()) return;
        this.resetLiveSidebearingRefreshState();
    }
    clearPendingSidebearingBboxCenterAnchor(): void {
        this._pendingSidebearingBboxCenterAnchorScreen = null;
    }
    reapplyPendingSidebearingBboxCenterAnchor(): boolean {
        const anchor = this._pendingSidebearingBboxCenterAnchorScreen;
        if (!anchor) return false;
        this.applyBoundingBoxCenterScreenAnchor(anchor);
        return true;
    }
    hasPendingSidebearingBboxCenterAnchor(): boolean {
        return this._pendingSidebearingBboxCenterAnchorScreen !== null;
    }
    private _applyLiveSidebearingShapedAdvances(
        computeTargetAx: (
            glyph: NonNullable<
                NonNullable<
                    NonNullable<typeof this.glyphCanvas>['textRunEditor']
                >['shapedGlyphs']
            >[number],
            glyphIndex: number,
            startAxValue: number,
            textRunEditor: NonNullable<
                NonNullable<typeof this.glyphCanvas>['textRunEditor']
            >
        ) => number | null
    ): boolean {
        const startAx = this._liveSidebearingSessionStartShapedAx;
        if (!startAx) return false;
        const textRunEditor = this.glyphCanvas?.textRunEditor;
        const shapedGlyphs = textRunEditor?.shapedGlyphs;
        if (!textRunEditor || !shapedGlyphs?.length) return false;
        let metricsChanged = false;
        const limit = Math.min(shapedGlyphs.length, startAx.length);
        for (let glyphIndex = 0; glyphIndex < limit; glyphIndex++) {
            const glyph = shapedGlyphs[glyphIndex];
            const nextAx = computeTargetAx(
                glyph,
                glyphIndex,
                startAx[glyphIndex],
                textRunEditor
            );
            if (nextAx === null || !Number.isFinite(nextAx)) continue;
            if (Math.abs((glyph.ax || 0) - nextAx) <= 0.01) continue;
            glyph.ax = nextAx;
            metricsChanged = true;
        }
        if (!metricsChanged) return false;
        this._syncIntrinsicGlyphAdvancesFromShaped(textRunEditor, shapedGlyphs);
        return true;
    }
    reapplyLastLiveSidebearingAdvances(): boolean {
        const currentWidths = this._lastLiveSidebearingAdvances;
        const startWidths = this._liveSidebearingSessionStartWidths;
        if (!currentWidths || Object.keys(currentWidths).length === 0)
            return false;
        // Outline-only preview swaps must not reshape. Drag ticks already
        // applied width→width deltas onto the kerned run; restore from the
        // session shaped snapshot plus cumulative model-width deltas so we
        // never retarget ax toward absolute drawing.width via kern-contaminated
        // intrinsicGlyphAdvances (that was the mid-drag kerning flash).
        return this._applyLiveSidebearingShapedAdvances(
            (glyph, glyphIndex, startAxValue, textRunEditor) => {
                const glyphName =
                    glyph.explicitGlyphName ||
                    textRunEditor.glyphNameBuffer?.[glyphIndex];
                if (!glyphName) return null;
                const startWidth = startWidths[glyphName];
                const currentWidth = currentWidths[glyphName];
                if (
                    typeof startWidth !== 'number' ||
                    !Number.isFinite(startWidth) ||
                    typeof currentWidth !== 'number' ||
                    !Number.isFinite(currentWidth)
                )
                    return null;
                return startAxValue + (currentWidth - startWidth);
            }
        );
    }
    private _syncIntrinsicGlyphAdvancesFromShaped(
        textRunEditor: NonNullable<
            NonNullable<typeof this.glyphCanvas>['textRunEditor']
        >,
        shapedGlyphs: NonNullable<
            NonNullable<
                NonNullable<typeof this.glyphCanvas>['textRunEditor']
            >['shapedGlyphs']
        >
    ): void {
        if (textRunEditor.intrinsicGlyphAdvances) {
            textRunEditor.intrinsicGlyphAdvances.clear();
            for (
                let glyphIndex = 0;
                glyphIndex < shapedGlyphs.length;
                glyphIndex++
            ) {
                const glyph = shapedGlyphs[glyphIndex];
                const glyphName =
                    glyph.explicitGlyphName ||
                    textRunEditor.glyphNameBuffer?.[glyphIndex];
                if (
                    !glyphName ||
                    textRunEditor.intrinsicGlyphAdvances.has(glyphName)
                )
                    continue;
                if (typeof glyph.ax === 'number' && Number.isFinite(glyph.ax)) {
                    textRunEditor.intrinsicGlyphAdvances.set(
                        glyphName,
                        glyph.ax
                    );
                }
            }
        }
        textRunEditor.buildClusterMap?.();
        textRunEditor.updateCursorVisualPosition?.();
    }
    private revertLiveSidebearingSessionAdvances(): boolean {
        return this._applyLiveSidebearingShapedAdvances(
            (_glyph, _glyphIndex, startAxValue) => startAxValue
        );
    }
    private clearLiveSidebearingSessionBaselines(): void {
        this._lastLiveSidebearingAdvances = {};
        this._liveSidebearingSessionStartWidths = {};
        this._liveSidebearingSessionStartShapedAx = null;
        this._pendingSidebearingBboxCenterAnchorScreen = null;
        this._lastLiveSidebearingPreviewTargets = [];
        this._lastLiveSidebearingRecomposeTargets = [];
        this._lastLiveSidebearingWidthGlyphNames = new Set();
        this._sidebearingAffectedGlyphNames = new Set();
    }
    /**
     * Capture shaped ax + model widths once per live sidebearing session so
     * blob-swap reapply can reconstruct kerning-preserving advances.
     */
    private ensureLiveSidebearingSessionBaselines(
        preUpdateWidths: Record<string, number>
    ): void {
        for (const [glyphName, width] of Object.entries(preUpdateWidths)) {
            if (
                typeof width === 'number' &&
                Number.isFinite(width) &&
                this._liveSidebearingSessionStartWidths[glyphName] === undefined
            )
                this._liveSidebearingSessionStartWidths[glyphName] = width;
        }
        if (this._liveSidebearingSessionStartShapedAx !== null) return;
        const shapedGlyphs = this.glyphCanvas.textRunEditor?.shapedGlyphs;
        if (!shapedGlyphs?.length) return;
        this._liveSidebearingSessionStartShapedAx = shapedGlyphs.map((glyph) =>
            typeof glyph.ax === 'number' ? glyph.ax : 0
        );
    }
    private async drainLiveDragRefreshBeforeCommit(): Promise<void> {
        await this.liveDragEditFunnel.drainAndClearQueued();
    }
    private armSidebearingPreviewFallbackTimer(): void {
        this.armCascadePreviewFallbackTimer(
            this._sidebearingPreviewGate,
            (coalesced) => {
                this.reapplyLastLiveSidebearingAdvances();
                this.reapplyPendingSidebearingBboxCenterAnchor();
                this.glyphCanvas.render();
                this.drainCoalescedSidebearingDragFrame(coalesced.wasDirty);
            }
        );
    }
    private drainCoalescedSidebearingDragFrame(wasDirty: boolean): void {
        this.drainCoalescedDragGate(
            this._sidebearingPreviewGate,
            { wasDirty, latestEvent: null },
            () => Boolean(this.isDraggingSidebearing && this.drawingData),
            () => this.processSidebearingDragFrame(),
            false
        );
    }
    private queueLiveVisibleSidebearingDependentRefresh(): void {
        this.queueLiveVisibleDependentRefresh({
            kind: 'sidebearing',
            changeSource: 'mouse-drag-sidebearing',
            getTargets: () => this._lastLiveSidebearingPreviewTargets,
            isActive: () => this.isDraggingSidebearing,
            beforeQueue: () => {
                // Strict 1-in-flight gate: while a cascading sidebearing preview
                // is in flight, pointer moves coalesce without mutating ahead of
                // the compiled blob, and the next generation fires on atomic paint.
                if (this._sidebearingPreviewGate.isPending) return false;
                this.armSidebearingPreviewFallbackTimer();
            },
            // `syncEditorDrawingIntoModelForRecomposition` already synced the
            // edited drawing + recomposed dependents into `fontModel`, so
            // omit `explicitDrawingData` to unlock zero-copy shared-memory
            // preview publishing.
            includeExplicitCacheInput: false,
            errorLabel: 'sidebearing-dependent glyphs'
        });
    }
    private refreshLiveVisibleSidebearingDependents(_now: number): void {
        if (!this._hasMoved) return;
        this.queueLiveVisibleSidebearingDependentRefresh();
    }
    /**
     * Coalesced paint-only frame. Applies model advances and the viewport
     * anchor, then paints. Performs no pointer read and no model mutation.
     */
    private scheduleSidebearingPaintFrame(): void {
        if (this._sidebearingPaintFrame !== null) return;
        this._sidebearingPaintFrame = requestAnimationFrame(() => {
            this._sidebearingPaintFrame = null;
            if (!this.isLiveSidebearingInteractionActive()) return;
            this.reapplyLastLiveSidebearingAdvances();
            this.reapplyPendingSidebearingBboxCenterAnchor();
            this.glyphCanvas.render();
        });
    }
    private scheduleSidebearingDragFrame(): void {
        if (this._sidebearingDragFrame !== null) return;
        this._sidebearingDragFrame = requestAnimationFrame(() => {
            this._sidebearingDragFrame = null;
            if (!this.isDraggingSidebearing || !this.drawingData) return;
            this.processSidebearingDragFrame();
        });
    }
    /** Paint the live preview blob after it has replaced the previous outline. */
    scheduleSidebearingOwnedRepaint(options?: {
        immediate?: boolean;
        incomingRevision?: number;
    }): void {
        // The preview result has landed; release the 1-in-flight gate only when
        // the incoming revision satisfies the armed expectedRevision so a late
        // preview N never prematurely releases N+1.
        const released =
            this._sidebearingPreviewGate.consumeReleaseIfRevisionAtLeast(
                options?.incomingRevision
            );
        if (!released) return;
        const { wasDirty } = released;
        if (options?.immediate) {
            if (this._sidebearingPaintFrame !== null) {
                cancelAnimationFrame(this._sidebearingPaintFrame);
                this._sidebearingPaintFrame = null;
            }
            this.reapplyLastLiveSidebearingAdvances();
            this.reapplyPendingSidebearingBboxCenterAnchor();
            this.glyphCanvas.render();
            this.drainCoalescedSidebearingDragFrame(wasDirty);
            return;
        }
        if (this.isDraggingSidebearing) {
            // Do not wait for another pointer tick: those ticks deliberately
            // defer their paint while a preview is in flight, so this is the
            // first frame allowed to show the recomposed outlines.
            this.scheduleSidebearingPaintFrame();
            if (wasDirty) this.scheduleSidebearingDragFrame();
            return;
        }
        if (this._sidebearingDragFrame !== null) return;
        this._sidebearingDragFrame = requestAnimationFrame(() => {
            this._sidebearingDragFrame = null;
            this.reapplyLastLiveSidebearingAdvances();
            this.reapplyPendingSidebearingBboxCenterAnchor();
            this.glyphCanvas.render();
        });
    }
    /**
     * Flush a pending coalesced sidebearing frame before mouseup commit so the
     * last pointer sample is not dropped.
     */
    private flushSidebearingDragFrame(): void {
        if (this._sidebearingPaintFrame !== null) {
            cancelAnimationFrame(this._sidebearingPaintFrame);
            this._sidebearingPaintFrame = null;
        }
        const { wasDirty: hadDirtySample } =
            this._sidebearingPreviewGate.release();
        if (this._sidebearingDragFrame === null && !hadDirtySample) return;
        if (this._sidebearingDragFrame !== null) {
            cancelAnimationFrame(this._sidebearingDragFrame);
            this._sidebearingDragFrame = null;
        }
        if (this.isDraggingSidebearing && this.drawingData)
            this.processSidebearingDragFrame();
    }
    /**
     * Process a scheduled sidebearing drag frame now. The canvas pointer
     * pump calls this so the work counts toward its rest time instead of
     * running in a frame callback, where it would be served before worker
     * results and linked-window messages.
     */
    processScheduledSidebearingDragFrame(): void {
        if (this._sidebearingDragFrame === null) return;
        cancelAnimationFrame(this._sidebearingDragFrame);
        this._sidebearingDragFrame = null;
        if (this.isDraggingSidebearing && this.drawingData)
            this.processSidebearingDragFrame();
    }
    private processSidebearingDragFrame(): void {
        if (this._sidebearingPreviewGate.markDirty()) return;
        const { glyphX, glyphY } = this.transformMouseToComponentSpace();
        const previousGlyphX = this.lastGlyphX;
        const deltaX =
            Math.round(glyphX) - Math.round(previousGlyphX ?? glyphX);
        // Track movement before mutation; pointer baseline is rebased after
        // pan/advance sync inside applySidebearingDelta.
        this.lastGlyphX = glyphX;
        this.lastGlyphY = glyphY;
        if (deltaX !== 0) this._hasMoved = true;
        this._updateDraggedSidebearing(deltaX);
        const now = performance.now();
        if (now - this._lastPropertyPanelUpdateTime >= 100) {
            this._lastPropertyPanelUpdateTime = now;
            this.glyphCanvas.updatePropertyPanel();
        }
        // The source drawing mutates synchronously, while automatic component
        // outlines arrive in the live preview. Wait for that preview before
        // presenting this frame so both appearances change together.
        if (!this._sidebearingPreviewGate.isPending) this.glyphCanvas.render();
    }
    private queueNonCompilingLiveDragEdit(): void {
        this.liveDragEditFunnel.queue({
            kind: 'guide',
            isActive: () => this.draggingSomething,
            run: () => true
        });
    }
    getBoundingBoxCenterFontPosition(): {
        x: number;
        y: number;
    } | null {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const bbox = currentDrawingData
            ? Drawing.calculateBoundingBox(currentDrawingData, true)
            : null;
        if (!bbox) return null;
        const glyphOrigin = this.getActiveGlyphRunOrigin();
        if (!glyphOrigin) return null;
        let localCenterX = bbox.minX + bbox.width / 2;
        let localCenterY = bbox.minY + bbox.height / 2;
        if (this.isEditingComponent()) {
            const transform = this.getAccumulatedTransform();
            const [a, b, c, d, tx, ty] = transform;
            const transformedX = a * localCenterX + c * localCenterY + tx;
            const transformedY = b * localCenterX + d * localCenterY + ty;
            localCenterX = transformedX;
            localCenterY = transformedY;
        }
        return {
            x: glyphOrigin.x + localCenterX,
            y: glyphOrigin.y + localCenterY
        };
    }
    /**
     * Edit-mode idle lock when the packet is not an active-glyph sidebearing
     * edit: LTR uses the glyph origin (0, 0); RTL uses (xAdvance, 0).
     */
    getEditModeOriginLockFontPosition(): {
        x: number;
        y: number;
    } | null {
        return this.getEditModeHorizontalLockFontPosition(false);
    }
    /**
     * Opposite advance edge from {@link getEditModeOriginLockFontPosition}:
     * LTR `(xAdvance, 0)`, RTL `(0, 0)`. Used when keyed LSB realignment
     * grows width while translating content.
     */
    getEditModeAdvanceRightLockFontPosition(): {
        x: number;
        y: number;
    } | null {
        return this.getEditModeHorizontalLockFontPosition(true);
    }
    private getEditModeHorizontalLockFontPosition(lockAdvanceEdge: boolean): {
        x: number;
        y: number;
    } | null {
        const textRun = this.glyphCanvas.textRunEditor;
        const glyphOrigin = this.getActiveGlyphRunOrigin();
        if (!glyphOrigin || !textRun) return null;
        const glyphIndex = textRun.selectedGlyphIndex;
        const shapedGlyph = textRun.shapedGlyphs?.[glyphIndex];
        const cluster = shapedGlyph?.cl ?? 0;
        const isRTL = textRun.isPositionRTL(cluster);
        const shapedAdvance = shapedGlyph?.ax;
        const drawingWidth = this.getCurrentDrawingDataFromStack()?.width;
        const advance = lockAdvanceEdge
            ? typeof drawingWidth === 'number' && Number.isFinite(drawingWidth)
                ? drawingWidth
                : typeof shapedAdvance === 'number' &&
                    Number.isFinite(shapedAdvance)
                  ? shapedAdvance
                  : 0
            : typeof shapedAdvance === 'number' &&
                Number.isFinite(shapedAdvance)
              ? shapedAdvance
              : typeof drawingWidth === 'number' &&
                  Number.isFinite(drawingWidth)
                ? drawingWidth
                : 0;
        const lockAtAdvance = lockAdvanceEdge ? !isRTL : isRTL;
        return {
            x: glyphOrigin.x + (lockAtAdvance ? advance : 0),
            y: glyphOrigin.y
        };
    }
    private getActiveGlyphRunOrigin(): { x: number; y: number } | null {
        if (
            !this.glyphCanvas.viewportManager ||
            !this.glyphCanvas.textRunEditor ||
            this.glyphCanvas.textRunEditor.selectedGlyphIndex < 0
        )
            return null;
        const glyphPosition = this.glyphCanvas.textRunEditor._getGlyphPosition(
            this.glyphCanvas.textRunEditor.selectedGlyphIndex
        );
        return {
            x: glyphPosition.xPosition + glyphPosition.xOffset,
            y: glyphPosition.yOffset
        };
    }
    private fontPointToScreenCoordinates(
        fontPosition: { x: number; y: number } | null
    ): { x: number; y: number } | null {
        if (!fontPosition || !this.glyphCanvas.viewportManager) return null;
        return this.glyphCanvas.viewportManager.fontToScreenCoordinates(
            fontPosition.x,
            fontPosition.y
        );
    }
    private getBoundingBoxCenterScreenPosition(): {
        x: number;
        y: number;
    } | null {
        return this.fontPointToScreenCoordinates(
            this.getBoundingBoxCenterFontPosition()
        );
    }
    private applyBoundingBoxCenterScreenAnchor(
        anchorScreen: {
            x: number;
            y: number;
        } | null
    ): void {
        this.applyFontPointScreenAnchor(
            anchorScreen,
            this.getBoundingBoxCenterFontPosition()
        );
    }
    private getEditModeAdvanceRightLockScreenPosition(): {
        x: number;
        y: number;
    } | null {
        return this.fontPointToScreenCoordinates(
            this.getEditModeAdvanceRightLockFontPosition()
        );
    }
    private applyAdvanceRightEdgeScreenAnchor(
        anchorScreen: {
            x: number;
            y: number;
        } | null
    ): void {
        this.applyFontPointScreenAnchor(
            anchorScreen,
            this.getEditModeAdvanceRightLockFontPosition()
        );
    }
    private applyFontPointScreenAnchor(
        anchorScreen: {
            x: number;
            y: number;
        } | null,
        fontPosition: { x: number; y: number } | null
    ): void {
        if (!anchorScreen || !fontPosition || !this.glyphCanvas.viewportManager)
            return;
        applyFontPointScreenLock(
            this.glyphCanvas.viewportManager,
            anchorScreen,
            fontPosition.x,
            fontPosition.y,
            { lockY: true }
        );
    }
    private refreshKeyedMetricsAfterStructuralEdit(
        _affectedGlyphNames: Set<string>,
        anchorScreen: {
            x: number;
            y: number;
        } | null
    ): void {
        // Structural commits stamp editType null and queue a full editing
        // compile that reshapes with kerning. Patching drawing.width into the
        // already-shaped run here would strip pair kerning until that reshape
        // lands (intrinsic cache often holds kern-contaminated ax). Keep the
        // bbox-center anchor; leave advances to the authoritative reshape.
        this.syncCurrentExactDrawingDataFromModel();
        this.applyBoundingBoxCenterScreenAnchor(anchorScreen);
    }
    /**
     * Commit a structural outline edit through the same producer as point-drag
     * / keyboard outline: outline closure → `_syncCurrentGlyphToYDoc`
     * with full `workerReplayTargets` (source ∪ recompose ∪ invalidate).
     */
    private commitStructuralOutlineChange(
        label: string,
        options?: {
            reuseTransaction?: boolean;
            compileChangeSource?: string;
            layerTargets?: Array<{
                glyphName: string;
                layerId: string;
            }>;
            authoritativeOptionalDrawingFields?: Array<
                'anchors' | 'guides' | 'format_specific'
            >;
        }
    ): void {
        const bridge = window.patchSyncEngine;
        const glyphName =
            this.getCurrentGlyphModel()?.name ||
            this.glyphCanvas.getCurrentGlyphName();
        const activeDrawingId =
            this.getCurrentDrawingId() ?? this.selectedDrawingId;
        if (!bridge || !glyphName || !activeDrawingId) return;
        const compileChangeSource =
            options?.compileChangeSource ?? 'keyboard-outline';
        const structuralTargets = normalizeWorkerReplayTargets(
            options?.layerTargets?.length
                ? options.layerTargets
                : this.getCurrentGlyphStructuralDrawingTargets()
        );
        if (
            !this.prepareCommittedStructuralOutlineChange(compileChangeSource, {
                layerTargets: structuralTargets.length
                    ? structuralTargets
                    : undefined
            })
        )
            return;
        const closureSourceTargets =
            structuralTargets.length > 0
                ? structuralTargets
                : [{ glyphName, layerId: activeDrawingId }];
        const closure = this.computeRecompositionClosure({
            sourceTargets: closureSourceTargets,
            editKinds: new Set(
                compileChangeSource.endsWith('-anchor')
                    ? ['anchor']
                    : ['outline']
            ),
            scope: 'all',
            activeDrawingId
        });
        const { changedDrawingTargets, workerReplayTargets } =
            resolveDrawingSyncTargetsFromClosure(closure, closureSourceTargets);
        // Linked structural drawings on the edited glyph must be snapshotted
        // alongside cascade recomposes; invalidate-only manuals stay replay-only.
        const finalChangedDrawingTargets = normalizeWorkerReplayTargets([
            ...structuralTargets,
            ...changedDrawingTargets
        ]);
        const finalWorkerReplayTargets = normalizeWorkerReplayTargets([
            ...structuralTargets,
            ...workerReplayTargets
        ]);
        this.withSyncTransaction(
            label,
            () => {
                this._syncCurrentGlyphToYDoc(
                    label,
                    undefined,
                    undefined,
                    null,
                    {
                        changedDrawingTargets: finalChangedDrawingTargets,
                        workerReplayTargets: finalWorkerReplayTargets,
                        ...(options?.authoritativeOptionalDrawingFields !==
                            undefined && {
                            authoritativeOptionalDrawingFields:
                                options.authoritativeOptionalDrawingFields
                        })
                    },
                    this.getCommittedCompileMetadata(compileChangeSource)
                );
            },
            {
                reuseTransaction: options?.reuseTransaction,
                compileChangeSource: 'keyboard-outline',
                compileEditType: null,
                extraAbortGlyphNames: finalChangedDrawingTargets.map(
                    (target) => target.glyphName
                )
            }
        );
        this.syncEditToolAvailability();
    }
    private getCurrentGlyphStructuralDrawingTargets(): Array<{
        glyphName: string;
        layerId: string;
    }> {
        const ctx = this.getActiveDrawingContext();
        if (!ctx || !ctx.glyph.name || !ctx.drawing.id) return [];
        const targets = [
            {
                glyphName: ctx.glyph.name,
                layerId: ctx.drawing.id
            }
        ];
        for (const linkedDrawing of ctx.linkedDrawings) {
            if (!linkedDrawing?.id) continue;
            targets.push({
                glyphName: ctx.glyph.name,
                layerId: linkedDrawing.id
            });
        }
        return targets.filter(
            (target, index, allTargets) =>
                allTargets.findIndex(
                    (candidate) =>
                        candidate.glyphName === target.glyphName &&
                        candidate.layerId === target.layerId
                ) === index
        );
    }
    /**
     * Mark a structural outline edit dirty before the committed Yjs snapshot
     * producer serializes the recomposed runtime model.
     */
    private prepareCommittedStructuralOutlineChange(
        changeSource: string = 'keyboard-outline',
        options?: {
            triggerCompile?: boolean;
            layerTargets?: Array<{ glyphName: string; layerId: string }>;
        }
    ): boolean {
        const currentFont = fontManager.currentFont;
        if (!currentFont) return true;
        currentFont.markDirty?.(changeSource);
        void fontManager.updateDirtyIndicator();
        return true;
    }
    private syncDrawingTargetsToCanonicalStorage(
        targets: Array<{ glyphName: string; layerId: string }>,
        options: {
            contextLabel: string;
            requireNonEmpty?: boolean;
            throwOnError?: boolean;
        }
    ): boolean {
        if (!Array.isArray(fontManager.currentFont?.babelfontData?.glyphs))
            return true;
        try {
            if (options.requireNonEmpty && targets.length === 0) {
                throw new Error(
                    `Unable to sync ${options.contextLabel} into canonical storage.`
                );
            }
            for (const target of targets) {
                if (
                    !fontManager.syncDrawingFromModelToStorage(
                        target.glyphName,
                        target.layerId
                    )
                ) {
                    throw new Error(
                        `Unable to sync ${options.contextLabel} ${target.glyphName}/${target.layerId} into canonical storage.`
                    );
                }
            }
            return true;
        } catch (error) {
            if (options.throwOnError) throw error;
            console.error(
                `[OutlineEditor] Error syncing ${options.contextLabel}:`,
                error
            );
            return false;
        }
    }
    /** Persist all linked structural component targets before committing Yjs. */
    prepareComponentStructuralChange(
        drawingTargets: Array<{ glyphName: string; layerId: string }>
    ): boolean {
        if (
            !this.syncDrawingTargetsToCanonicalStorage(drawingTargets, {
                contextLabel: 'structural component drawing'
            })
        )
            return false;
        return this.prepareCommittedStructuralOutlineChange(
            'keyboard-outline',
            {
                layerTargets: drawingTargets
            }
        );
    }
    /** Persist linked structural anchor targets before committing Yjs. */
    prepareAnchorStructuralChange(
        drawingTargets: Array<{ glyphName: string; layerId: string }>
    ): boolean {
        return this.prepareCommittedStructuralOutlineChange('keyboard-anchor', {
            layerTargets: drawingTargets
        });
    }
    private findStationModelForDrawing(drawing: any): any | null {
        const fontModel = fontManager.currentFont?.fontModel;
        const stationId = drawing?.station?.master;
        if (!fontModel || !stationId) return null;
        return (
            (fontModel.stations || []).find(
                (station: any) => station.id === stationId
            ) || null
        );
    }
    private getCurrentStationModel(): any | null {
        return this.findStationModelForDrawing(this.getCurrentDrawingModel());
    }
    private getRootStationModel(): any | null {
        const rootDrawing = this.getRootDrawingModel();
        const drawing = rootDrawing?.is_background
            ? rootDrawing.backgroundDrawing
            : rootDrawing;
        return this.findStationModelForDrawing(drawing);
    }
    private transformGuideToRootSpace(
        x: number,
        y: number,
        angle: number,
        transform: number[]
    ): { rootX: number; rootY: number; rootAngle: number } {
        const [a, b, c, d, tx, ty] = transform;
        const rootX = a * x + c * y + tx;
        const rootY = b * x + d * y + ty;
        const angleRad = (angle * Math.PI) / 180;
        const dirX = Math.cos(angleRad);
        const dirY = Math.sin(angleRad);
        const transformedDirX = a * dirX + c * dirY;
        const transformedDirY = b * dirX + d * dirY;
        const rootAngle =
            (Math.atan2(transformedDirY, transformedDirX) * 180) / Math.PI;
        return { rootX, rootY, rootAngle };
    }
    private transformRootDeltaToGuideSpace(
        deltaX: number,
        deltaY: number,
        transform: number[]
    ): { localDeltaX: number; localDeltaY: number } {
        const inverse = invertLinearAffine(transform);
        if (!inverse) return { localDeltaX: deltaX, localDeltaY: deltaY };
        const local = transformPointWithAffine(inverse, deltaX, deltaY);
        return { localDeltaX: local.x, localDeltaY: local.y };
    }
    getVisibleGuides(): VisibleGuide[] {
        if (!this.guidelinesVisible || !this.getCurrentDrawingId()) return [];
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const currentDrawingModel = this.getCurrentDrawingModel();
        if (
            !currentDrawingData ||
            (currentDrawingData.isInterpolated &&
                !currentDrawingModel?.is_background)
        )
            return [];
        const guides: VisibleGuide[] = [];
        const accumulatedTransform = this.getAccumulatedTransform();
        const guideDrawing = currentDrawingModel?.is_background
            ? currentDrawingModel.backgroundDrawing
            : currentDrawingModel;
        guideDrawing?.guides?.forEach((guide: any, index: number) => {
            guides.push({
                scope: 'drawing',
                index,
                guide,
                ...this.transformGuideToRootSpace(
                    guide.pos.x,
                    guide.pos.y,
                    guide.pos.angle ?? 0,
                    accumulatedTransform
                )
            });
        });
        const station = this.getRootStationModel();
        station?.guides?.forEach((guide: any, index: number) => {
            guides.push({
                scope: 'station',
                index,
                guide,
                rootX: guide.pos.x,
                rootY: guide.pos.y,
                rootAngle: guide.pos.angle ?? 0
            });
        });
        return guides;
    }
    private getSelectedGuide(): VisibleGuide | null {
        if (!this.selectedGuideHandle) return null;
        return (
            this.getVisibleGuides().find((guide) =>
                sameGuideHandle(guide, this.selectedGuideHandle)
            ) || null
        );
    }
    private normalizeAndRoundVerticalMetrics(
        metrics: Record<string, number> | null | undefined
    ): Record<string, number> | null {
        if (!metrics) return null;
        const result: Record<string, number> = {};
        for (const [metricKey, rawValue] of Object.entries(metrics)) {
            if (!Number.isFinite(rawValue)) continue;
            let normalizedValue = rawValue;
            result[metricKey] = normalizedValue;
        }
        return Object.keys(result).length ? result : null;
    }
    private setRenderVerticalMetrics(drawingData: any): void {
        this.renderVerticalMetrics = this.normalizeAndRoundVerticalMetrics(
            drawingData?._verticalMetrics
        );
    }
    private remapSelectedAnchors(
        previousDrawing: Babelfont.Layer | null,
        nextDrawing: Babelfont.Layer | null
    ): number[] {
        const selectedAnchorNames = this.getAnchorNamesForSelectionIndices(
            this.selectedAnchors,
            previousDrawing?.anchors || []
        );
        if (selectedAnchorNames.length) {
            return this.remapAnchorSelectionNames(
                selectedAnchorNames,
                nextDrawing?.anchors || []
            );
        }
        return this.remapAnchorSelectionIndices(
            this.selectedAnchors,
            previousDrawing?.anchors || [],
            nextDrawing?.anchors || []
        );
    }
    private getAnchorNamesForSelectionIndices(
        selectedAnchorIndices: number[],
        anchors: Array<any>
    ): string[] {
        return selectedAnchorIndices
            .map((index) => anchors[index]?.name)
            .filter((name): name is string => typeof name === 'string');
    }
    private remapAnchorSelectionNames(
        selectedAnchorNames: string[],
        nextAnchors: Array<any>
    ): number[] {
        if (!selectedAnchorNames.length || !nextAnchors.length) return [];
        const used = new Set<number>();
        const mapped: number[] = [];
        for (const anchorName of selectedAnchorNames) {
            const match = nextAnchors.findIndex(
                (anchor, index) =>
                    !used.has(index) && (anchor?.name || '') === anchorName
            );
            if (match >= 0) {
                used.add(match);
                mapped.push(match);
            }
        }
        return mapped;
    }
    private remapAnchorSelectionIndices(
        selectedAnchorIndices: number[],
        previousAnchors: Array<any>,
        nextAnchors: Array<any>
    ): number[] {
        if (!previousAnchors.length || !nextAnchors.length) return [];
        const selectedSignatures = selectedAnchorIndices
            .map((index) => {
                const anchor = previousAnchors[index];
                if (!anchor) return null;
                return {
                    index,
                    name: anchor.name || '',
                    x: anchor.x,
                    y: anchor.y
                };
            })
            .filter((entry): entry is NonNullable<typeof entry> => !!entry);
        if (!selectedSignatures.length) return [];
        const used = new Set<number>();
        const mapped: number[] = [];
        const reserve = (candidate: number | undefined): number | null => {
            if (
                candidate === undefined ||
                candidate < 0 ||
                candidate >= nextAnchors.length ||
                used.has(candidate)
            )
                return null;
            used.add(candidate);
            return candidate;
        };
        for (const signature of selectedSignatures) {
            let match = nextAnchors.findIndex(
                (anchor, index) =>
                    !used.has(index) &&
                    (anchor.name || '') === signature.name &&
                    anchor.x === signature.x &&
                    anchor.y === signature.y
            );
            if (match < 0 && signature.name) {
                match = nextAnchors.findIndex(
                    (anchor, index) =>
                        !used.has(index) &&
                        (anchor.name || '') === signature.name
                );
            }
            const resolved =
                reserve(match >= 0 ? match : undefined) ??
                reserve(signature.index) ??
                reserve(
                    nextAnchors.findIndex((_anchor, index) => !used.has(index))
                );
            if (resolved !== null) mapped.push(resolved);
        }
        return mapped;
    }
    private resolveDrawingModel(drawing: any): any {
        if (!drawing?.id) return drawing;
        if (typeof drawing.parent === 'function') return drawing;
        return (
            this.getCurrentGlyphModel()?.findDrawingById?.(drawing.id) ||
            this.getRootGlyphModel()?.findDrawingById?.(drawing.id) ||
            drawing
        );
    }
    private resolveDrawingForSelection(drawing: any): any {
        const resolvedDrawing = this.resolveDrawingModel(drawing);
        if (
            !this.isEditingBackgroundDrawing() ||
            resolvedDrawing?.is_background
        )
            return resolvedDrawing;
        return resolvedDrawing?.backgroundDrawing || resolvedDrawing;
    }
    private cloneSelectionState(
        state: DrawingSelectionState | null | undefined
    ): DrawingSelectionState {
        return {
            points: (state?.points || []).map((point) => ({ ...point })),
            anchors: [...(state?.anchors || [])],
            anchorNames: [...(state?.anchorNames || [])],
            components: [...(state?.components || [])],
            guideHandle: state?.guideHandle ? { ...state.guideHandle } : null
        };
    }
    private getCurrentSelectionAnchorSource(): Array<any> {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (Array.isArray(currentDrawingData?.anchors))
            return currentDrawingData.anchors;
        return this.getCurrentDrawingModel()?.anchors || [];
    }
    private getCurrentSelectionState(): DrawingSelectionState {
        const anchors = this.getCurrentSelectionAnchorSource();
        return this.cloneSelectionState({
            points: this.selectedPoints,
            anchors: this.selectedAnchors,
            anchorNames: this.getAnchorNamesForSelectionIndices(
                this.selectedAnchors,
                anchors
            ),
            components: this.selectedComponents,
            guideHandle: this.selectedGuideHandle
        });
    }
    private getActiveSelectionScopeGlyphName(): string | null {
        const parsed = this.parseGlyphStack();
        if (parsed.length > 0) return parsed[parsed.length - 1].glyphName;
        return this.currentGlyphName || this.glyphCanvas.getCurrentGlyphName();
    }
    private getDrawingSelectionStorageKey(
        drawing: any,
        glyphNameOverride?: string | null
    ): string | null {
        const resolvedDrawing = this.resolveDrawingModel(drawing);
        const drawingId = resolvedDrawing?.id || drawing?.id;
        if (!drawingId) return null;
        const parentGlyph =
            typeof resolvedDrawing?.parent === 'function'
                ? resolvedDrawing.parent()
                : null;
        const glyphName =
            glyphNameOverride ||
            parentGlyph?.name ||
            this.getActiveSelectionScopeGlyphName();
        return glyphName ? `${glyphName}@${drawingId}` : String(drawingId);
    }
    private getDrawingGlyphName(drawing: any): string | null {
        const resolvedDrawing = this.resolveDrawingModel(drawing);
        const parentGlyph =
            typeof resolvedDrawing?.parent === 'function'
                ? resolvedDrawing.parent()
                : null;
        return parentGlyph?.name || null;
    }
    private getAnchorsForSelectionDrawing(drawing: any): Array<any> {
        const resolvedDrawing = this.resolveDrawingModel(drawing);
        const currentDrawing = this.getCurrentDrawingModel();
        const currentGlyphName = this.getActiveSelectionScopeGlyphName();
        const targetGlyphName = this.getDrawingGlyphName(resolvedDrawing);
        if (
            resolvedDrawing?.id &&
            currentDrawing?.id === resolvedDrawing.id &&
            currentGlyphName &&
            (!targetGlyphName || targetGlyphName === currentGlyphName)
        ) {
            const currentDrawingData = this.getCurrentDrawingDataFromStack();
            if (Array.isArray(currentDrawingData?.anchors))
                return currentDrawingData.anchors;
        }
        return resolvedDrawing?.anchors || drawing?.anchors || [];
    }
    private getSelectionStateAnchorNames(
        state: DrawingSelectionState,
        anchors: Array<any>
    ): string[] {
        if (state.anchorNames?.length) return [...state.anchorNames];
        return this.getAnchorNamesForSelectionIndices(state.anchors, anchors);
    }
    private canTransferSelectionBetweenDrawings(
        previousDrawing: any,
        nextDrawing: any
    ): boolean {
        const previousGlyphName = this.getDrawingGlyphName(previousDrawing);
        const nextGlyphName = this.getDrawingGlyphName(nextDrawing);
        if (!previousGlyphName || !nextGlyphName) return true;
        return previousGlyphName === nextGlyphName;
    }
    private isEmptySelectionState(state: DrawingSelectionState): boolean {
        return (
            state.points.length === 0 &&
            state.anchors.length === 0 &&
            state.anchorNames.length === 0 &&
            state.components.length === 0 &&
            !state.guideHandle
        );
    }
    public clearDrawingSelectionStateCache(): void {
        this.drawingSelectionStateByKey.clear();
        this.unlinkedDrawingIdsByGlyphName.clear();
    }
    private storeSelectionStateForDrawing(
        drawing: any,
        state: DrawingSelectionState = this.getCurrentSelectionState(),
        glyphName?: string | null
    ): void {
        const key = this.getDrawingSelectionStorageKey(drawing, glyphName);
        if (!key) return;
        const nextState = this.cloneSelectionState(state);
        const existingState = this.drawingSelectionStateByKey.get(key);
        if (
            existingState &&
            this.isEmptySelectionState(nextState) &&
            !this.isEmptySelectionState(existingState) &&
            this.pendingGlyphSwitchSourceDrawingKey === key
        )
            return;
        if (this.drawingSelectionStateByKey.has(key)) {
            this.drawingSelectionStateByKey.delete(key);
        }
        this.drawingSelectionStateByKey.set(key, nextState);
        while (
            this.drawingSelectionStateByKey.size >
            MAX_DRAWING_SELECTION_STATE_CACHE
        ) {
            const oldestKey = this.drawingSelectionStateByKey
                .keys()
                .next().value;
            if (oldestKey === undefined) break;
            this.drawingSelectionStateByKey.delete(oldestKey);
        }
    }
    private getStoredSelectionStateForDrawing(
        drawing: any,
        glyphName?: string | null
    ): DrawingSelectionState | null {
        const key = this.getDrawingSelectionStorageKey(drawing, glyphName);
        if (!key) return null;
        const storedState = this.drawingSelectionStateByKey.get(key);
        if (!storedState) return null;
        this.drawingSelectionStateByKey.delete(key);
        this.drawingSelectionStateByKey.set(key, storedState);
        return this.cloneSelectionState(storedState);
    }
    private isPathShape(shape: any): boolean {
        if (!shape) return false;
        if (typeof shape.isPath === 'function') return !!shape.isPath();
        return 'Path' in shape || 'nodes' in shape;
    }
    private isComponentShape(shape: any): boolean {
        if (!shape) return false;
        if (typeof shape.isComponent === 'function')
            return !!shape.isComponent();
        return 'Component' in shape || 'reference' in shape;
    }
    private getNodeCountForShape(shape: any): number {
        if (!this.isPathShape(shape)) return 0;
        if (typeof shape.asPath === 'function')
            return shape.asPath().nodes?.length || 0;
        if ('Path' in shape && Array.isArray(shape.Path?.nodes))
            return shape.Path.nodes.length;
        return Array.isArray(shape.nodes) ? shape.nodes.length : 0;
    }
    private selectAllCurrentDrawingObjects(): boolean {
        if (!this.selectedDrawingId) return false;
        const drawing =
            this.getCurrentDrawingDataFromStack() ||
            this.getCurrentDrawingModel();
        if (!drawing) return false;
        const shapes = drawing.shapes || [];
        const points: Point[] = [];
        const components: number[] = [];
        shapes.forEach((shape: any, shapeIndex: number) => {
            if (this.isPathShape(shape)) {
                const nodeCount = this.getNodeCountForShape(shape);
                for (let nodeIndex = 0; nodeIndex < nodeCount; nodeIndex++)
                    points.push({ contourIndex: shapeIndex, nodeIndex });
                return;
            }
            if (this.isComponentShape(shape)) components.push(shapeIndex);
        });
        const anchorSource = this.getAnchorsForSelectionDrawing(drawing);
        const anchors = anchorSource.map((_anchor, index) => index);
        this.applySelectionStateForDrawing(
            {
                points,
                anchors,
                anchorNames: this.getAnchorNamesForSelectionIndices(
                    anchors,
                    anchorSource
                ),
                components,
                guideHandle: null
            },
            drawing
        );
        this.glyphCanvas.updatePropertyPanel();
        this.glyphCanvas.render();
        return points.length > 0 || anchors.length > 0 || components.length > 0;
    }
    private resetMarqueeSelection(): void {
        this.isMarqueeSelecting = false;
        this.marqueeSelectionStart = null;
        this.marqueeSelectionCurrent = null;
        this.marqueeToggleMode = false;
        this.marqueeInitialPoints = [];
    }
    private getSelectionTransformBounds(): SelectionTransformBounds | null {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData || currentDrawingData.isInterpolated)
            return null;
        let minX = Number.POSITIVE_INFINITY;
        let minY = Number.POSITIVE_INFINITY;
        let maxX = Number.NEGATIVE_INFINITY;
        let maxY = Number.NEGATIVE_INFINITY;
        const includePoint = (x: number, y: number): void => {
            if (!Number.isFinite(x) || !Number.isFinite(y)) return;
            minX = Math.min(minX, x);
            minY = Math.min(minY, y);
            maxX = Math.max(maxX, x);
            maxY = Math.max(maxY, y);
        };
        for (const { contourIndex, nodeIndex } of this.selectedPoints) {
            const contour = getEditableContour(
                currentDrawingData.shapes?.[contourIndex]
            );
            const node = contour?.nodes?.[nodeIndex];
            if (node) includePoint(node.x, node.y);
        }
        for (const anchorIndex of this.selectedAnchors) {
            const anchor = currentDrawingData.anchors?.[anchorIndex];
            if (anchor) includePoint(anchor.x, anchor.y);
        }
        for (const componentIndex of this.selectedComponents) {
            const shape = currentDrawingData.shapes?.[componentIndex];
            if (!shape || !('reference' in shape) || !shape.layerData?.shapes)
                continue;
            const transformRaw = shape.transform;
            const transform = normalizeAffineTransform(
                transformRaw
            ) as Transform;
            const bounds = Drawing.calculateShapeBounds(
                shape.layerData.shapes,
                transform
            );
            if (!bounds) continue;
            includePoint(bounds.minX, bounds.minY);
            includePoint(bounds.maxX, bounds.maxY);
        }
        return this.selectionTransformBoundsFromMinMax(minX, minY, maxX, maxY);
    }
    private selectionTransformBoundsFromMinMax(
        minX: number,
        minY: number,
        maxX: number,
        maxY: number
    ): SelectionTransformBounds | null {
        const base = boundsFromMinMax(minX, minY, maxX, maxY);
        if (!base) return null;
        return {
            ...base,
            centerX: (base.minX + base.maxX) / 2,
            centerY: (base.minY + base.maxY) / 2
        };
    }
    private expandSelectionTransformBounds(
        bounds: SelectionTransformBounds,
        padding: number
    ): SelectionTransformBounds {
        const expandX = bounds.width > 0.000001 ? padding : 0;
        const expandY = bounds.height > 0.000001 ? padding : 0;
        return this.selectionTransformBoundsFromMinMax(
            bounds.minX - expandX,
            bounds.minY - expandY,
            bounds.maxX + expandX,
            bounds.maxY + expandY
        )!;
    }
    getVisibleSelectionTransformBounds(): SelectionTransformBounds | null {
        if (
            !this.active ||
            !this.selectedDrawingId ||
            !this.drawingData ||
            this.isPreviewMode ||
            (this.selectedPoints.length === 0 &&
                this.selectedAnchors.length === 0 &&
                this.selectedComponents.length === 0)
        )
            return null;
        const bounds = this.getSelectionTransformBounds();
        if (!bounds) return null;
        const selectedNodeCount =
            this.selectedPoints.length + this.selectedAnchors.length;
        if (this.selectedComponents.length === 0 && selectedNodeCount <= 1)
            return null;
        const viewportScale = this.glyphCanvas.viewportManager?.scale || 1;
        return this.expandSelectionTransformBounds(bounds, 20 / viewportScale);
    }
    getVisibleSelectionResizeHandles(): SelectionResizeHandle[] {
        const visibleBounds = this.getVisibleSelectionTransformBounds();
        const actualBounds = this.getSelectionTransformBounds();
        if (!visibleBounds || !actualBounds) return [];
        const hasWidth = actualBounds.width > 0.000001;
        const hasHeight = actualBounds.height > 0.000001;
        if (!hasWidth && !hasHeight) return [];
        const roles: Array<[ResizeHandleAxisRole, ResizeHandleAxisRole]> = [
            [-1, 1],
            [0, 1],
            [1, 1],
            [-1, 0],
            [1, 0],
            [-1, -1],
            [0, -1],
            [1, -1]
        ];
        const getCursor = (
            xRole: ResizeHandleAxisRole,
            yRole: ResizeHandleAxisRole
        ): string => {
            if (xRole === 0) return 'ns-resize';
            if (yRole === 0) return 'ew-resize';
            return xRole === yRole ? 'nesw-resize' : 'nwse-resize';
        };
        return roles
            .filter(([xRole, yRole]) => {
                if (!hasWidth && xRole !== 0) return false;
                if (!hasHeight && yRole !== 0) return false;
                return hasWidth || hasHeight;
            })
            .filter(([xRole, yRole]) => !(xRole === 0 && yRole === 0))
            .map(([xRole, yRole]) => ({
                key: `${xRole}:${yRole}`,
                x:
                    xRole === -1
                        ? visibleBounds.minX
                        : xRole === 1
                          ? visibleBounds.maxX
                          : visibleBounds.centerX,
                y:
                    yRole === -1
                        ? visibleBounds.minY
                        : yRole === 1
                          ? visibleBounds.maxY
                          : visibleBounds.centerY,
                actualX:
                    xRole === -1
                        ? actualBounds.minX
                        : xRole === 1
                          ? actualBounds.maxX
                          : actualBounds.centerX,
                actualY:
                    yRole === -1
                        ? actualBounds.minY
                        : yRole === 1
                          ? actualBounds.maxY
                          : actualBounds.centerY,
                xRole,
                yRole,
                cursor: getCursor(xRole, yRole)
            }));
    }
    private cloneSelectedPoints(
        points: Point[] = this.selectedPoints
    ): Point[] {
        return points.map((point) => ({ ...point }));
    }
    private getPointSelectionKey(point: Point): string {
        return `${point.contourIndex}:${point.nodeIndex}`;
    }
    private getCurrentDrawingSelectablePoints(drawing: any): Point[] {
        const shapes = drawing?.shapes || [];
        const points: Point[] = [];
        shapes.forEach((shape: any, contourIndex: number) => {
            const contour = getEditableContour(shape);
            if (!contour) return;
            contour.nodes.forEach((_node, nodeIndex) => {
                points.push({ contourIndex, nodeIndex });
            });
        });
        return points;
    }
    private getMarqueeSelectionBox(): {
        minX: number;
        minY: number;
        maxX: number;
        maxY: number;
        width: number;
        height: number;
    } | null {
        if (!this.marqueeSelectionStart || !this.marqueeSelectionCurrent)
            return null;
        const minX = Math.min(
            this.marqueeSelectionStart.glyphX,
            this.marqueeSelectionCurrent.glyphX
        );
        const minY = Math.min(
            this.marqueeSelectionStart.glyphY,
            this.marqueeSelectionCurrent.glyphY
        );
        const maxX = Math.max(
            this.marqueeSelectionStart.glyphX,
            this.marqueeSelectionCurrent.glyphX
        );
        const maxY = Math.max(
            this.marqueeSelectionStart.glyphY,
            this.marqueeSelectionCurrent.glyphY
        );
        return {
            minX,
            minY,
            maxX,
            maxY,
            width: maxX - minX,
            height: maxY - minY
        };
    }
    private hasMarqueeDragged(): boolean {
        const rect = this.getMarqueeSelectionBox();
        if (!rect) return false;
        return rect.width !== 0 || rect.height !== 0;
    }
    getVisibleMarqueeSelectionBox(): {
        minX: number;
        minY: number;
        width: number;
        height: number;
    } | null {
        if (!this.isMarqueeSelecting) return null;
        const rect = this.getMarqueeSelectionBox();
        if (!rect) return null;
        return {
            minX: rect.minX,
            minY: rect.minY,
            width: rect.width,
            height: rect.height
        };
    }
    private beginMarqueeSelection(e: MouseEvent): boolean {
        if (e.altKey || isPointerCommandModifier(e)) return false;
        const { glyphX, glyphY } = this.transformMouseToComponentSpace();
        this.isMarqueeSelecting = true;
        this.marqueeSelectionStart = { glyphX, glyphY };
        this.marqueeSelectionCurrent = { glyphX, glyphY };
        this.marqueeToggleMode = e.shiftKey;
        this.marqueeInitialPoints = this.cloneSelectedPoints();
        return true;
    }
    private getToggledMarqueeSelection(pointsInRect: Point[]): Point[] {
        const initialKeys = new Set(
            this.marqueeInitialPoints.map((point) =>
                this.getPointSelectionKey(point)
            )
        );
        const rectKeys = new Set(
            pointsInRect.map((point) => this.getPointSelectionKey(point))
        );
        const nextPoints = this.marqueeInitialPoints.filter(
            (point) => !rectKeys.has(this.getPointSelectionKey(point))
        );
        pointsInRect.forEach((point) => {
            if (!initialKeys.has(this.getPointSelectionKey(point)))
                nextPoints.push(point);
        });
        return nextPoints;
    }
    private updateMarqueeSelection(): void {
        const drawing = this.getCurrentDrawingDataFromStack();
        const rect = this.getMarqueeSelectionBox();
        if (!drawing || !rect) return;
        const pointsInRect = this.getCurrentDrawingSelectablePoints(
            drawing
        ).filter((point) => {
            const shape = drawing.shapes?.[point.contourIndex];
            const contour = getEditableContour(shape);
            const node = contour?.nodes?.[point.nodeIndex];
            if (!node) return false;
            return (
                node.x >= rect.minX &&
                node.x <= rect.maxX &&
                node.y >= rect.minY &&
                node.y <= rect.maxY
            );
        });
        const nextPoints = this.marqueeToggleMode
            ? this.getToggledMarqueeSelection(pointsInRect)
            : pointsInRect;
        const sanitizedPoints = this.sanitizeSelectionStateForDrawing(
            {
                points: nextPoints,
                anchors: [],
                anchorNames: [],
                components: [],
                guideHandle: null
            },
            drawing
        ).points;
        this.selectedPoints = sanitizedPoints;
        this.storeSelectionStateForDrawing(drawing);
        this.glyphCanvas.updatePropertyPanel();
    }
    private getDrawingFingerprint(drawing: any): string | null {
        const resolvedDrawing = this.resolveDrawingModel(drawing);
        return typeof resolvedDrawing?.fingerprint === 'string'
            ? resolvedDrawing.fingerprint
            : null;
    }
    private remapSelectionStateBetweenDrawings(
        state: DrawingSelectionState,
        previousDrawing: any,
        nextDrawing: any
    ): DrawingSelectionState | null {
        const previousFingerprint = this.getDrawingFingerprint(previousDrawing);
        const nextFingerprint = this.getDrawingFingerprint(nextDrawing);
        if (
            previousFingerprint &&
            nextFingerprint &&
            previousFingerprint !== nextFingerprint
        )
            return null;
        const previousAnchors =
            this.getAnchorsForSelectionDrawing(previousDrawing);
        const nextAnchors = this.getAnchorsForSelectionDrawing(nextDrawing);
        const anchorNames = this.getSelectionStateAnchorNames(
            state,
            previousAnchors
        );
        const anchors = anchorNames.length
            ? this.remapAnchorSelectionNames(anchorNames, nextAnchors)
            : this.remapAnchorSelectionIndices(
                  state.anchors,
                  previousAnchors,
                  nextAnchors
              );
        return this.cloneSelectionState({
            points: state.points,
            anchors,
            anchorNames: this.getAnchorNamesForSelectionIndices(
                anchors,
                nextAnchors
            ),
            components: state.components,
            guideHandle: state.guideHandle
        });
    }
    private getStationGuideCountForDrawing(drawing: any): number {
        const stationId = drawingStationRef(drawing)?.master;
        if (!stationId) return 0;
        const station =
            fontManager.currentFont?.fontModel?.findStation?.(stationId);
        return station?.guides?.length || 0;
    }
    private sanitizeSelectionStateForDrawing(
        state: DrawingSelectionState | null | undefined,
        drawing: any
    ): DrawingSelectionState {
        const shapes = drawing?.shapes || [];
        const anchors = this.getAnchorsForSelectionDrawing(drawing);
        const guides = drawing?.guides || [];
        const normalizedState = this.cloneSelectionState(state);
        const points = normalizedState.points.filter(
            ({ contourIndex, nodeIndex }) =>
                contourIndex >= 0 &&
                contourIndex < shapes.length &&
                this.isPathShape(shapes[contourIndex]) &&
                nodeIndex >= 0 &&
                nodeIndex < this.getNodeCountForShape(shapes[contourIndex])
        );
        const anchorSelection = normalizedState.anchorNames.length
            ? this.remapAnchorSelectionNames(
                  normalizedState.anchorNames,
                  anchors
              )
            : normalizedState.anchors.filter(
                  (index) => index >= 0 && index < anchors.length
              );
        const componentSelection = normalizedState.components.filter(
            (index) =>
                index >= 0 &&
                index < shapes.length &&
                this.isComponentShape(shapes[index])
        );
        let guideHandle = normalizedState.guideHandle;
        if (guideHandle?.scope === 'drawing') {
            if (guideHandle.index < 0 || guideHandle.index >= guides.length)
                guideHandle = null;
        } else if (guideHandle?.scope === 'station') {
            if (
                guideHandle.index < 0 ||
                guideHandle.index >=
                    this.getStationGuideCountForDrawing(drawing)
            )
                guideHandle = null;
        }
        return {
            points,
            anchors: anchorSelection,
            anchorNames: this.getAnchorNamesForSelectionIndices(
                anchorSelection,
                anchors
            ),
            components: componentSelection,
            guideHandle: guideHandle ? { ...guideHandle } : null
        };
    }
    private isSelectionStateCompatibleWithDrawing(
        state: DrawingSelectionState,
        previousDrawing: any,
        drawing: any
    ): boolean {
        const remappedState = this.remapSelectionStateBetweenDrawings(
            state,
            previousDrawing,
            drawing
        );
        if (!remappedState) return false;
        const sanitizedState = this.sanitizeSelectionStateForDrawing(
            remappedState,
            drawing
        );
        if (sanitizedState.points.length !== remappedState.points.length)
            return false;
        if (sanitizedState.anchors.length !== remappedState.anchors.length)
            return false;
        if (
            sanitizedState.components.length !== remappedState.components.length
        )
            return false;
        return sameGuideHandle(
            sanitizedState.guideHandle,
            remappedState.guideHandle
        );
    }
    private applySelectionStateForDrawing(
        state: DrawingSelectionState | null | undefined,
        drawing: any,
        glyphName?: string | null
    ): void {
        const nextState = this.sanitizeSelectionStateForDrawing(state, drawing);
        this.selectedPoints = nextState.points;
        this.selectedAnchors = nextState.anchors;
        this.selectedComponents = nextState.components;
        this.selectedGuideHandle = nextState.guideHandle;
        this.selectedSidebearingHandle = null;
        this.hoveredResizeHandle = null;
        this.storeSelectionStateForDrawing(drawing, nextState, glyphName);
    }
    private abortDrawingSwitch(): void {
        this.pendingGlyphSwitchSourceDrawingKey = null;
        this.pendingGlyphSwitchSourceDrawing = null;
    }
    private getSelectionStateForDrawingTransition(
        previousDrawing: any,
        nextDrawing: any
    ): DrawingSelectionState {
        const emptyState = this.cloneSelectionState(null);
        if (!nextDrawing) return emptyState;
        if (!previousDrawing) {
            this.abortDrawingSwitch();
            return (
                this.getStoredSelectionStateForDrawing(
                    nextDrawing,
                    this.getActiveSelectionScopeGlyphName()
                ) || emptyState
            );
        }
        const previousState = this.getCurrentSelectionState();
        const isCrossGlyphTransition =
            !this.canTransferSelectionBetweenDrawings(
                previousDrawing,
                nextDrawing
            );
        const previousDrawingKey =
            this.getDrawingSelectionStorageKey(previousDrawing);
        const shouldPreservePreparedPreviousSnapshot =
            !!this.pendingGlyphSwitchSourceDrawingKey &&
            (previousDrawingKey === this.pendingGlyphSwitchSourceDrawingKey ||
                previousDrawing === this.pendingGlyphSwitchSourceDrawing);
        if (!shouldPreservePreparedPreviousSnapshot) {
            this.storeSelectionStateForDrawing(
                previousDrawing,
                previousState,
                this.getDrawingGlyphName(previousDrawing)
            );
        }
        this.abortDrawingSwitch();
        const nextGlyphName = this.getActiveSelectionScopeGlyphName();
        if (isCrossGlyphTransition) {
            return (
                this.getStoredSelectionStateForDrawing(
                    nextDrawing,
                    nextGlyphName
                ) || emptyState
            );
        }
        if (
            this.isSelectionStateCompatibleWithDrawing(
                previousState,
                previousDrawing,
                nextDrawing
            )
        ) {
            return (
                this.remapSelectionStateBetweenDrawings(
                    previousState,
                    previousDrawing,
                    nextDrawing
                ) || previousState
            );
        }
        return (
            this.getStoredSelectionStateForDrawing(
                nextDrawing,
                nextGlyphName
            ) || emptyState
        );
    }
    private assignDrawingData(
        drawingData: Babelfont.Layer | null,
        verticalMetricsSource?: any
    ): void {
        const previousDrawingData = this.getCurrentDrawingDataFromStack();
        this.drawingData = drawingData;
        if (this.drawingData && this.drawingData.isInterpolated !== true)
            stripInterpolatorRequestId(this.drawingData);
        this.setRenderVerticalMetrics(verticalMetricsSource ?? drawingData);
        const nextDrawingData = this.getCurrentDrawingDataFromStack();
        this.selectedAnchors = this.remapSelectedAnchors(
            previousDrawingData,
            nextDrawingData
        );
    }
    private replaceCurrentDrawingDataInStack(
        drawingData: Babelfont.Layer
    ): boolean {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData)
            return this.attachCurrentDrawingDataInStack(drawingData);
        Object.assign(currentDrawingData, drawingData);
        currentDrawingData.isInterpolated = false;
        stripInterpolatorRequestId(currentDrawingData);
        return true;
    }
    /**
     * Create the innermost component `layerData` when the stack can navigate
     * to the host shape but that shape has no nested snapshot yet.
     */
    private attachCurrentDrawingDataInStack(
        drawingData: Babelfont.Layer
    ): boolean {
        if (!this.drawingData || !this.glyphStack) return false;
        const parsed = this.parseGlyphStack();
        const componentItems = parsed.filter(
            (item) => item.componentIndex !== undefined
        );
        if (componentItems.length === 0) return false;
        let currentDrawingData: Babelfont.Layer | null = this.drawingData;
        for (let index = 0; index < componentItems.length; index++) {
            const shapeIndex = componentItems[index].componentIndex!;
            const hostShapes = (currentDrawingData?.shapes ||
                []) as Babelfont.Shape[];
            const candidate = hostShapes[shapeIndex];
            if (!candidate || !('reference' in candidate)) return false;
            if (index === componentItems.length - 1) {
                candidate.layerData = drawingData;
                candidate.layerData.isInterpolated = false;
                stripInterpolatorRequestId(candidate.layerData);
                return true;
            }
            if (!candidate.layerData) {
                candidate.layerData = {
                    width: currentDrawingData?.width ?? 0,
                    shapes: []
                };
            }
            currentDrawingData = candidate.layerData || null;
        }
        return false;
    }
    private preserveMissingDrawingFields(
        normalizedDrawingData: any,
        sourceDrawingData: any
    ): any {
        if (
            !normalizedDrawingData ||
            typeof normalizedDrawingData !== 'object' ||
            Array.isArray(normalizedDrawingData) ||
            !sourceDrawingData ||
            typeof sourceDrawingData !== 'object' ||
            Array.isArray(sourceDrawingData)
        )
            return normalizedDrawingData;
        const preservedDrawingData = { ...normalizedDrawingData };
        for (const key of [
            'width',
            'shapes',
            'anchors',
            'guides',
            'format_specific',
            'name'
        ]) {
            if (!(key in sourceDrawingData)) delete preservedDrawingData[key];
        }
        if (
            Array.isArray(preservedDrawingData.shapes) &&
            Array.isArray(sourceDrawingData.shapes)
        ) {
            preservedDrawingData.shapes = preservedDrawingData.shapes.map(
                (shape: any, index: number) => {
                    const sourceShape = sourceDrawingData.shapes[index];
                    if (
                        !shape ||
                        typeof shape !== 'object' ||
                        Array.isArray(shape) ||
                        !sourceShape ||
                        typeof sourceShape !== 'object' ||
                        Array.isArray(sourceShape) ||
                        !('layerData' in shape) ||
                        !('layerData' in sourceShape)
                    )
                        return shape;
                    return {
                        ...shape,
                        layerData: this.preserveMissingDrawingFields(
                            shape.layerData,
                            sourceShape.layerData
                        )
                    };
                }
            );
        }
        return preservedDrawingData;
    }
    private mergeSelectedDrawingComponentDrawingData(
        exactDrawingData: Babelfont.Layer | null | undefined,
        fallbackDrawingData: Babelfont.Layer | null | undefined
    ): Babelfont.Layer | null | undefined {
        if (!exactDrawingData) return fallbackDrawingData;
        if (!fallbackDrawingData) return exactDrawingData;
        const mergedDrawingData: Babelfont.Layer = {
            ...fallbackDrawingData,
            ...exactDrawingData,
            isInterpolated: false
        };
        if (exactDrawingData.shapes || fallbackDrawingData.shapes) {
            mergedDrawingData.shapes = this.mergeSelectedDrawingShapes(
                exactDrawingData.shapes || [],
                fallbackDrawingData.shapes || []
            );
        }
        return mergedDrawingData;
    }
    private mergeSelectedDrawingShapes(
        exactShapes: Babelfont.Shape[],
        interpolatedShapes: Babelfont.Shape[],
        preferExactComponentTransforms: boolean = false
    ): Babelfont.Shape[] {
        const interpolatedComponentsByReference = new Map<
            string,
            Babelfont.Component[]
        >();
        for (const shape of interpolatedShapes) {
            if (!('reference' in shape)) continue;
            const queue =
                interpolatedComponentsByReference.get(shape.reference) || [];
            queue.push(shape);
            interpolatedComponentsByReference.set(shape.reference, queue);
        }
        return exactShapes.map((exactShape) => {
            if (!('reference' in exactShape)) return exactShape;
            const componentQueue =
                interpolatedComponentsByReference.get(exactShape.reference) ||
                [];
            const interpolatedShape = componentQueue.shift();
            const mergedDrawingData =
                this.mergeSelectedDrawingComponentDrawingData(
                    exactShape.layerData,
                    interpolatedShape?.layerData
                );
            return {
                ...interpolatedShape,
                ...exactShape,
                transform: (preferExactComponentTransforms
                    ? exactShape.transform || interpolatedShape?.transform
                    : interpolatedShape?.transform || exactShape.transform) || [
                    1, 0, 0, 1, 0, 0
                ],
                ...(mergedDrawingData ? { layerData: mergedDrawingData } : {}),
                isInterpolated: false
            };
        });
    }
    private shouldPreferExactSelectedDrawingComponentTransforms(
        drawing: Drawing | null | undefined
    ): boolean {
        if (!drawing?.isAutomaticAlignedDrawing?.()) return false;
        const leftResolution = drawing.resolveMetricsKey?.('left');
        if (
            !leftResolution ||
            leftResolution.error ||
            !leftResolution.input ||
            !/^==?[+-]/.test(leftResolution.input)
        )
            return false;
        const delta = Number.parseFloat(
            leftResolution.input.replace(/^==?/, '')
        );
        return Number.isFinite(delta) && Math.abs(delta) > 0.01;
    }
    private applyExactSelectedDrawingData(
        exactDrawingData: any,
        interpolatedResult?: any | null
    ): void {
        const preferExactComponentTransforms =
            exactDrawingData?.__preferExactComponentTransforms === true;
        const exactNormalized = DrawingDataNormalizer.normalize(
            exactDrawingData,
            false
        );
        const preservedExactNormalized = this.preserveMissingDrawingFields(
            exactNormalized,
            exactDrawingData
        );
        const interpolatedNormalized = DrawingDataNormalizer.normalize(
            interpolatedResult,
            true
        );
        if (this.isEditingComponent()) {
            if (!preservedExactNormalized) return;
            const useInterpolatedRoot =
                !!interpolatedNormalized &&
                !this.getRootDrawingModel()?.is_background;
            let rootDrawingData: any | null = null;
            if (useInterpolatedRoot)
                rootDrawingData = this.cloneDrawingData(interpolatedNormalized);
            else {
                const parsedStack = this.parseGlyphStack();
                const rootSelectionGlyphName =
                    parsedStack[0]?.glyphName ||
                    this.getAuthoringRootGlyphName();
                const rootDrawingId = this.getRootDrawingId();
                const builtRoot =
                    rootSelectionGlyphName && rootDrawingId
                        ? this.buildExactDrawingDataFromModel(
                              rootSelectionGlyphName,
                              rootDrawingId
                          )
                        : null;
                const builtRootNormalized = builtRoot
                    ? this.preserveMissingDrawingFields(
                          DrawingDataNormalizer.normalize(builtRoot, false),
                          builtRoot
                      )
                    : null;
                rootDrawingData = builtRootNormalized
                    ? this.cloneDrawingData(builtRootNormalized)
                    : this.drawingData
                      ? this.cloneDrawingData(this.drawingData)
                      : null;
            }
            if (rootDrawingData) {
                const previousDrawingData = this.drawingData;
                this.assignDrawingData(
                    rootDrawingData,
                    interpolatedResult ?? rootDrawingData
                );
                const currentDrawingData =
                    this.getCurrentDrawingDataFromStack();
                const exactCurrentDrawingData = preferExactComponentTransforms
                    ? this.cloneDrawingData(preservedExactNormalized)
                    : this.stripComponentTransformsFromDrawingData(
                          preservedExactNormalized
                      );
                if (
                    exactCurrentDrawingData.shapes &&
                    currentDrawingData?.shapes?.length
                ) {
                    exactCurrentDrawingData.shapes =
                        this.mergeSelectedDrawingShapes(
                            exactCurrentDrawingData.shapes,
                            currentDrawingData.shapes,
                            preferExactComponentTransforms
                        );
                }
                if (
                    this.replaceCurrentDrawingDataInStack(
                        exactCurrentDrawingData
                    )
                ) {
                    if (this.drawingData)
                        this.drawingData.isInterpolated = false;
                    return;
                }
                // Restore previous root if stack replacement failed so we never
                // leave a mismatched root drawing behind.
                this.drawingData = previousDrawingData;
            }
            // Never fall through to the non-component root-replacement path
            // while editing a component: doing so overwrites `this.drawingData`
            // with the nested component’s flat drawing and breaks
            // `resolveStackLevel()` ("Shape at index 0 is not a component").
            return;
        }
        if (
            !this.isEditingComponent() &&
            this.getCurrentDrawingModel()?.is_background
        ) {
            const backgroundDrawingData = this.cloneDrawingData(
                preservedExactNormalized || exactNormalized || {}
            );
            backgroundDrawingData.shapes = Array.isArray(
                backgroundDrawingData.shapes
            )
                ? backgroundDrawingData.shapes
                : [];
            backgroundDrawingData.isInterpolated = false;
            const pairedDrawing = this.getPairedDrawingModel();
            const pairedVerticalMetrics = this.getVerticalMetricsForDrawing(
                pairedDrawing,
                fontManager.currentFont?.fontModel
            );
            this.assignDrawingData(
                backgroundDrawingData,
                pairedVerticalMetrics
                    ? { _verticalMetrics: pairedVerticalMetrics }
                    : backgroundDrawingData
            );
            return;
        }
        const exactDrawingBase = interpolatedNormalized
            ? this.cloneDrawingData(interpolatedNormalized)
            : this.drawingData
              ? this.cloneDrawingData(this.drawingData)
              : null;
        const mergedExactNormalized = preservedExactNormalized
            ? {
                  ...(exactDrawingBase || {}),
                  ...this.cloneDrawingData(preservedExactNormalized),
                  isInterpolated: false
              }
            : exactNormalized;
        if (
            mergedExactNormalized?.shapes &&
            (interpolatedNormalized?.shapes?.length ||
                exactDrawingBase?.shapes?.length)
        ) {
            const exactShapesForMerge = preferExactComponentTransforms
                ? mergedExactNormalized.shapes
                : this.stripComponentTransformsFromDrawingData({
                      shapes: mergedExactNormalized.shapes
                  }).shapes;
            mergedExactNormalized.shapes = this.mergeSelectedDrawingShapes(
                exactShapesForMerge,
                interpolatedNormalized?.shapes ||
                    exactDrawingBase?.shapes ||
                    [],
                preferExactComponentTransforms
            );
        }
        this.assignDrawingData(
            mergedExactNormalized,
            interpolatedResult ?? mergedExactNormalized
        );
    }
    private cloneDrawingData<T>(value: T): T {
        if (typeof structuredClone === 'function') {
            try {
                return structuredClone(value);
            } catch (error) {
                const isDataCloneError =
                    error instanceof DOMException
                        ? error.name === 'DataCloneError'
                        : error instanceof Error &&
                          error.name === 'DataCloneError';
                if (!isDataCloneError) throw error;
            }
        }
        return cloneSerializableHistoryValue(value) as T;
    }
    private flattenNestedShapes(shapes: any[] | undefined): any[] {
        if (!Array.isArray(shapes)) return [];
        return shapes.map((shape) => {
            if (!shape || typeof shape !== 'object') return shape;
            const flattenedShape =
                'Path' in shape && shape.Path
                    ? shape.Path
                    : 'Component' in shape && shape.Component
                      ? shape.Component
                      : shape;
            const result = { ...flattenedShape };
            if (result.layerData?.shapes) {
                result.layerData = {
                    ...result.layerData,
                    shapes: this.flattenNestedShapes(result.layerData.shapes)
                };
            }
            return result;
        });
    }
    private serializeDrawingDataAsInterpolationPayload(drawingData: any): any {
        if (!drawingData || typeof drawingData !== 'object') return drawingData;
        const serializedDrawingData: any = {
            ...('width' in drawingData ? { width: drawingData.width } : {}),
            ...('shapes' in drawingData
                ? {
                      shapes: this.flattenNestedShapes(drawingData.shapes).map(
                          (shape) => {
                              if (!shape || typeof shape !== 'object')
                                  return shape;
                              if ('nodes' in shape) {
                                  if (!Array.isArray(shape.nodes)) {
                                      throw new TypeError(
                                          'Interpolation path nodes must be arrays.'
                                      );
                                  }
                                  const serializedPath: Record<string, any> = {
                                      nodes: this.cloneDrawingData(shape.nodes)
                                  };
                                  if (shape.closed !== undefined)
                                      serializedPath.closed = shape.closed;
                                  if (
                                      shape.format_specific &&
                                      Object.keys(shape.format_specific).length
                                  ) {
                                      serializedPath.format_specific =
                                          shape.format_specific;
                                  }
                                  return serializedPath;
                              }
                              if ('reference' in shape) {
                                  const originalTransform = shape.transform;
                                  const affineTransform = Array.isArray(
                                      originalTransform
                                  )
                                      ? originalTransform
                                      : originalTransform
                                        ? DecomposedAffineTransform.toAffine(
                                              originalTransform
                                          )
                                        : [1, 0, 0, 1, 0, 0];
                                  const serializedComponent: Record<
                                      string,
                                      any
                                  > = {
                                      reference: shape.reference
                                  };
                                  if (
                                      shape.format_specific &&
                                      Object.keys(shape.format_specific).length
                                  ) {
                                      serializedComponent.format_specific =
                                          shape.format_specific;
                                  }
                                  const isIdentityTransform =
                                      affineTransform[0] === 1 &&
                                      affineTransform[1] === 0 &&
                                      affineTransform[2] === 0 &&
                                      affineTransform[3] === 1 &&
                                      affineTransform[4] === 0 &&
                                      affineTransform[5] === 0;
                                  if (!isIdentityTransform) {
                                      serializedComponent.transform =
                                          originalTransform;
                                  }
                                  if (
                                      shape.location &&
                                      Object.keys(shape.location).length
                                  ) {
                                      serializedComponent.location =
                                          shape.location;
                                  }
                                  if (shape.layerData) {
                                      serializedComponent.layerData =
                                          this.serializeDrawingDataAsInterpolationPayload(
                                              shape.layerData
                                          );
                                  }
                                  return serializedComponent;
                              }
                              return shape;
                          }
                      )
                  }
                : {})
        };
        if ('anchors' in drawingData) {
            serializedDrawingData.anchors = (drawingData.anchors || []).map(
                (anchor: any) => ({
                    name: anchor.name,
                    x: anchor.x,
                    y: anchor.y
                })
            );
        }
        delete serializedDrawingData._verticalMetrics;
        delete serializedDrawingData._interpolationLocation;
        return serializedDrawingData;
    }
    private stripComponentTransformsFromDrawingData(drawingData: any): any {
        if (!drawingData || typeof drawingData !== 'object') return drawingData;
        const clonedDrawingData = this.cloneDrawingData(drawingData);
        if (!Array.isArray(clonedDrawingData.shapes)) return clonedDrawingData;
        clonedDrawingData.shapes = clonedDrawingData.shapes.map(
            (shape: any) => {
                if (
                    !shape ||
                    typeof shape !== 'object' ||
                    !('reference' in shape)
                )
                    return shape;
                const { transform: _transform, ...shapeWithoutTransform } =
                    shape;
                return {
                    ...shapeWithoutTransform,
                    ...(shape.layerData
                        ? {
                              layerData:
                                  this.stripComponentTransformsFromDrawingData(
                                      shape.layerData
                                  )
                          }
                        : {})
                };
            }
        );
        return clonedDrawingData;
    }
    private getPreferredComponentDrawing(
        componentGlyph: any,
        stationId: string | null | undefined
    ): any | null {
        const drawings = componentGlyph?.drawings || [];
        if (!drawings.length) return null;
        if (stationId) {
            const defaultDrawing = drawings.find(
                (candidate: any) =>
                    candidate.station?.master === stationId &&
                    candidate.station?.type === 'DefaultForMaster'
            );
            if (defaultDrawing) return defaultDrawing;
            const nonIntermediateSameStation = drawings.find(
                (candidate: any) =>
                    candidate.station?.master === stationId &&
                    (!candidate.location ||
                        Object.keys(candidate.location).length === 0) &&
                    (!candidate.smart_component_location ||
                        Object.keys(candidate.smart_component_location)
                            .length === 0)
            );
            if (nonIntermediateSameStation) return nonIntermediateSameStation;
        }
        return drawings[0] || null;
    }
    private getVerticalMetricsForDrawing(
        drawing: any,
        fontModel: any
    ): Record<string, number> | null {
        const stationId = drawing?.station?.master;
        if (!fontModel || !stationId) return null;
        const station =
            fontModel.findStation?.(stationId) ||
            fontModel.stations?.find(
                (candidate: any) => candidate.id === stationId
            );
        const metrics = station?.metrics;
        if (!metrics || typeof metrics !== 'object') return null;
        const verticalMetrics = resolveVerticalMetricsForScript(
            Object.fromEntries(
                Object.entries(metrics).filter(([, value]) =>
                    Number.isFinite(value)
                )
            ) as Record<string, number>,
            glyphsScriptForGlyph(drawing?.parent?.())
        );
        if (!Object.keys(verticalMetrics).length) return null;
        if (Number.isFinite(verticalMetrics.WinDescent))
            verticalMetrics.WinDescent = -Math.abs(verticalMetrics.WinDescent);
        return verticalMetrics;
    }
    private resolveComponentDrawingDataFromModel(
        shapes: any[] | undefined,
        fontModel: any,
        hostDrawing: any,
        visited: Set<string>
    ): any[] {
        const flattenedShapes = this.flattenNestedShapes(shapes);
        return flattenedShapes.map((shape) => {
            if (!shape || typeof shape !== 'object' || !('reference' in shape))
                return shape;
            const resolvedShape = { ...shape };
            const reference = resolvedShape.reference;
            if (!fontModel || !reference || visited.has(reference)) {
                if (resolvedShape.layerData?.shapes) {
                    resolvedShape.layerData = {
                        ...resolvedShape.layerData,
                        shapes: this.resolveComponentDrawingDataFromModel(
                            resolvedShape.layerData.shapes,
                            fontModel,
                            hostDrawing,
                            visited
                        )
                    };
                }
                return resolvedShape;
            }
            const componentGlyph =
                fontModel.findGlyph?.(reference) ||
                fontModel.glyphs?.find(
                    (glyph: any) => glyph.name === reference
                );
            if (!componentGlyph?.drawings?.length) return resolvedShape;
            visited.add(reference);
            const componentDrawing =
                hostDrawing?.getMatchingDrawingOnGlyph?.(reference) ||
                this.getPreferredComponentDrawing(
                    componentGlyph,
                    hostDrawing?.station?.master
                ) ||
                componentGlyph.drawings[0];
            if (componentDrawing?.isAutomaticAlignedDrawing?.()) {
                withSuppressedModelRecording(() => {
                    componentDrawing.rebuildAutomaticComposition?.();
                });
            }
            const rawDrawingData =
                (typeof componentDrawing?.toCompileJSON === 'function'
                    ? componentDrawing.toCompileJSON()
                    : componentDrawing?.toJSON?.()) ||
                componentDrawing ||
                null;
            const nestedDrawingData = rawDrawingData
                ? this.cloneDrawingData(rawDrawingData)
                : resolvedShape.layerData
                  ? this.cloneDrawingData(resolvedShape.layerData)
                  : null;
            if (nestedDrawingData?.shapes) {
                nestedDrawingData.shapes =
                    this.resolveComponentDrawingDataFromModel(
                        nestedDrawingData.shapes,
                        fontModel,
                        componentDrawing,
                        visited
                    );
            }
            visited.delete(reference);
            if (!nestedDrawingData) return resolvedShape;
            return {
                ...resolvedShape,
                layerData: nestedDrawingData
            };
        });
    }
    private buildExactDrawingDataFromModel(
        glyphName: string,
        drawingId: string
    ): any | null {
        const fontModel = fontManager.currentFont?.fontModel;
        const glyph = this.getGlyphViewByName(glyphName);
        const drawing =
            glyph?.findDrawingById?.(drawingId) ||
            (drawingId.startsWith('background-')
                ? glyph?.findDrawingById?.(
                      drawingId.slice('background-'.length)
                  )?.backgroundDrawing
                : null);
        const rawDrawingData =
            (typeof drawing?.toCompileJSON === 'function'
                ? drawing.toCompileJSON()
                : drawing?.toJSON?.()) || null;
        if (!fontModel || !rawDrawingData) return null;
        const exactDrawingData = this.cloneDrawingData(rawDrawingData);
        exactDrawingData.shapes = this.resolveComponentDrawingDataFromModel(
            exactDrawingData.shapes,
            fontModel,
            drawing,
            new Set([glyphName])
        );
        const serializedDrawingData =
            this.serializeDrawingDataAsInterpolationPayload(exactDrawingData);
        const preferExactComponentTransforms =
            this.shouldPreferExactSelectedDrawingComponentTransforms(drawing);
        const preservedSerializedDrawingData =
            this.preserveMissingDrawingFields(
                serializedDrawingData,
                rawDrawingData
            );
        if (preferExactComponentTransforms)
            preservedSerializedDrawingData.__preferExactComponentTransforms = true;
        const verticalMetrics = this.getVerticalMetricsForDrawing(
            drawing,
            fontModel
        );
        if (verticalMetrics)
            preservedSerializedDrawingData._verticalMetrics = verticalMetrics;
        const interpolationLocation = this.getUserspaceLocationForDrawing(
            drawingId,
            glyphName
        );
        if (interpolationLocation) {
            preservedSerializedDrawingData._interpolationLocation =
                interpolationLocation;
        }
        return preservedSerializedDrawingData;
    }
    private updateCurrentGlyphNameFromStack(glyphName: string): void {
        const parsed = this.parseGlyphStack();
        if (parsed.length > 1)
            this.currentGlyphName = parsed[parsed.length - 1].glyphName;
        else this.currentGlyphName = glyphName;
    }
    private finalizeFetchedDrawingData(
        glyphName: string,
        skipRender: boolean
    ): void {
        this.updateCurrentGlyphNameFromStack(glyphName);
        console.log('Fetched ROOT drawing data:', this.drawingData);
        console.log('Current position in stack:', this.glyphStack);
        this.glyphCanvas.updatePropertyPanel();
        if (!skipRender) this.glyphCanvas.render();
        // Same refresh path as structural deletes and undo/redo.
        this.syncEditToolAvailability();
    }
    private getExactDrawingDataForSelection(
        glyphName: string,
        drawingId: string
    ): any | null {
        const owningGlyph = this.resolveOwningGlyphForDrawing(
            drawingId,
            glyphName
        );
        return this.buildExactDrawingDataFromModel(
            owningGlyph?.glyphName || glyphName,
            drawingId
        );
    }
    canRefreshSelectedDrawingFromModelExactly(): boolean {
        const drawing = this.getCurrentDrawingModel();
        if (
            !drawing ||
            drawing.is_background ||
            (drawing.station?.type !== 'DefaultForMaster' &&
                drawing.station?.type !== 'AssociatedWithMaster')
        )
            return false;
        const hasExplicitLocation =
            !!drawing.location && Object.keys(drawing.location).length > 0;
        const hasSmartComponentLocation =
            !!drawing.smart_component_location &&
            Object.keys(drawing.smart_component_location).length > 0;
        return !hasExplicitLocation && !hasSmartComponentLocation;
    }
    private loadExactSelectedDrawingFromModel(options: {
        preferExactComponentTransforms?: boolean;
        finalizeSkipRender?: boolean;
        warnContext: string;
    }): boolean {
        const selectedDrawingId = this.selectedDrawingId;
        if (!selectedDrawingId) return false;
        const target = this.resolveExactDrawingTarget();
        if (!target) return false;
        try {
            const exactDrawingData = this.getExactDrawingDataForSelection(
                target.selectionGlyphName,
                selectedDrawingId
            );
            if (!exactDrawingData) return false;
            this.applyExactSelectedDrawingData(
                options.preferExactComponentTransforms
                    ? {
                          ...exactDrawingData,
                          __preferExactComponentTransforms: true
                      }
                    : exactDrawingData,
                null
            );
            if (options.finalizeSkipRender !== undefined) {
                this.finalizeFetchedDrawingData(
                    target.glyphName,
                    options.finalizeSkipRender
                );
                return true;
            }
            return (
                this.drawingData !== null &&
                this.getCurrentDrawingDataFromStack() !== null
            );
        } catch (error) {
            console.warn(
                `[OutlineEditor] Could not ${options.warnContext}`,
                error
            );
            return false;
        }
    }
    /**
     * Rebuild the active selection directly from the authoritative model.
     * Returns false when selection state cannot be reconstructed exactly.
     */
    refreshSelectedDrawingFromModel(): boolean {
        if (
            !this.active ||
            !this.selectedDrawingId ||
            this.protectPendingPreviewBeforeReload(
                'refresh-selected-drawing'
            ) === 'deferred'
        )
            return false;
        // Always rebuild from the root glyph (with nested component layerData),
        // matching `fetchDrawingData`: replacing `this.drawingData` with a
        // nested component’s flat drawing breaks `getCurrentDrawingDataFromStack`
        // while `isEditingComponent()` is active (PM-384).
        return this.loadExactSelectedDrawingFromModel({
            preferExactComponentTransforms: true,
            warnContext: 'refresh selected drawing from model'
        });
    }
    cancelPendingDrawingSwitchAnimation(): void {
        this.targetDrawingData = null;
        this.isDrawingSwitchAnimating = false;
        this.suppressAutoDrawingMatching = false;
        this.clearInterpolationBboxCenterAnchor();
    }
    private syncAddDrawingButtonForExplicitSelection(): void {
        const addDrawingButton =
            this.glyphCanvas.propertiesSection?.querySelector<HTMLButtonElement>(
                '.editor-drawing-add-button'
            );
        if (!addDrawingButton) return;
        if (
            this.selectedDrawingId &&
            (this.isDrawingSwitchAnimating || !this.drawingData?.isInterpolated)
        )
            addDrawingButton.disabled = true;
    }
    private async refreshSelectedDrawingWithoutAnimation(
        drawing: Babelfont.Layer | Drawing,
        rootGlyphName?: string
    ): Promise<void> {
        const resolvedDrawing = this.resolveDrawingModel(drawing);
        const drawingId = resolvedDrawing.id;
        if (!drawingId) return;
        const glyphName =
            rootGlyphName ??
            this.parseGlyphStack()[0]?.glyphName ??
            this.glyphCanvas.getCurrentGlyphName();
        const selectionTargetDrawing =
            this.isEditingComponent() && drawingId
                ? this.getSelectionScopeDrawingModel(drawingId) ||
                  resolvedDrawing
                : resolvedDrawing;
        const selectionState = selectionTargetDrawing
            ? this.getStoredSelectionStateForDrawing(selectionTargetDrawing)
            : null;
        this.cancelPendingDrawingSwitchAnimation();
        this.selectedDrawingId = drawingId;
        if (this.glyphStack && this.glyphStack !== '')
            this.rebuildGlyphStackWithNewDrawing(drawingId);
        else this.buildGlyphStack(glyphName, drawingId, []);
        await this.fetchDrawingData(true, glyphName);
        if (selectionState && selectionTargetDrawing) {
            this.applySelectionStateForDrawing(
                selectionState,
                selectionTargetDrawing
            );
        }
        this.performHitDetection(null);
        this.updateDrawingSelection();
        this.glyphCanvas.updatePropertyPanel();
        this.glyphCanvas.render();
    }
    getDrawingListGlyphName(): string | null {
        return (
            this.getDrawingLinkGlyphName() ||
            this.getActiveSelectionScopeGlyphName() ||
            this.glyphCanvas.getCurrentGlyphName()
        );
    }
    getCurrentUserspaceLocation(): UserspaceLocation {
        return {
            ...(this.glyphCanvas.axesManager?.variationSettings || {})
        };
    }
    findClosestStationId(userspaceLocation: UserspaceLocation): string | null {
        const fontModel = fontManager.currentFont?.fontModel;
        if (!fontModel?.stations?.length) return null;
        const axisTags = (fontModel.axes || []).map((axis: any) => axis.tag);
        const designLocation = userspaceToDesignspace(
            userspaceLocation,
            fontModel.axes || []
        );
        let closestStation: any = null;
        let closestDistance = Infinity;
        for (const station of fontModel.stations || []) {
            let distance = 0;
            for (const tag of axisTags) {
                const stationVal = Number(station.location?.[tag] ?? 0);
                const currentVal = Number(designLocation?.[tag] ?? 0);
                const axis = (fontModel.axes || []).find(
                    (a: any) => a.tag === tag
                );
                const range =
                    Number(axis?.max ?? 1000) - Number(axis?.min ?? 0) || 1;
                distance += Math.pow((stationVal - currentVal) / range, 2);
            }
            if (distance < closestDistance) {
                closestDistance = distance;
                closestStation = station;
            }
        }
        return closestStation?.id || null;
    }
    private copyShapeForStoredDrawing(shape: any): any {
        if (!shape || typeof shape !== 'object') return shape;
        if ('nodes' in shape) {
            if (!Array.isArray(shape.nodes)) {
                throw new TypeError(
                    '[OutlineEditor] Path shape nodes must be an array before stored-drawing materialization.'
                );
            }
            return {
                nodes: this.cloneDrawingData(shape.nodes),
                closed: !!shape.closed,
                ...(shape.format_specific
                    ? {
                          format_specific: this.cloneDrawingData(
                              shape.format_specific
                          )
                      }
                    : {})
            };
        }
        if ('reference' in shape) {
            return {
                reference: shape.reference,
                ...(shape.transform
                    ? { transform: this.cloneDrawingData(shape.transform) }
                    : {}),
                ...(shape.location
                    ? { location: this.cloneDrawingData(shape.location) }
                    : {}),
                ...(shape.format_specific
                    ? {
                          format_specific: this.cloneDrawingData(
                              shape.format_specific
                          )
                      }
                    : {})
            };
        }
        return this.cloneDrawingData(shape);
    }
    private copyDrawingDataForStoredDrawing(drawingData: any): {
        width: number;
        height?: number;
        vertWidth?: number;
        shapes?: any[];
        anchors?: any[];
        guides?: any[];
        format_specific?: Record<string, any>;
    } {
        const width = Number(drawingData?.width);
        if (!Number.isFinite(width)) {
            throw new Error(
                '[OutlineEditor] Stored drawing data has invalid width; refusing to materialize malformed drawing data.'
            );
        }
        return {
            width,
            ...(drawingData?.height !== undefined
                ? { height: Number(drawingData.height) }
                : {}),
            ...(drawingData?.vertWidth !== undefined
                ? { vertWidth: Number(drawingData.vertWidth) }
                : {}),
            ...(Array.isArray(drawingData?.shapes)
                ? {
                      shapes: drawingData.shapes.map((shape: any) =>
                          this.copyShapeForStoredDrawing(shape)
                      )
                  }
                : {}),
            ...(Array.isArray(drawingData?.anchors)
                ? {
                      anchors: this.cloneDrawingData(drawingData.anchors)
                  }
                : {}),
            ...(Array.isArray(drawingData?.guides)
                ? {
                      guides: this.cloneDrawingData(drawingData.guides)
                  }
                : {}),
            ...(drawingData?.format_specific
                ? {
                      format_specific: this.cloneDrawingData(
                          drawingData.format_specific
                      )
                  }
                : {})
        };
    }
    private materializeStoredInterpolatedDrawing(
        glyph: any,
        options: {
            stationId: string;
            designLocation?: DesignspaceLocation | null;
            isStationBound: boolean;
            layerId?: string | null;
        },
        drawingPayload: any
    ): any {
        const drawingType: Babelfont.LayerType = options.isStationBound
            ? { type: 'DefaultForMaster', master: options.stationId }
            : { type: 'AssociatedWithMaster', master: options.stationId };
        const targetDrawingId =
            options.layerId ||
            (options.isStationBound ? options.stationId : null);
        const newDrawing = glyph.addDrawing(
            drawingPayload.width,
            drawingType,
            targetDrawingId
        );
        if (targetDrawingId) newDrawing.id = targetDrawingId;
        if (
            !options.isStationBound &&
            options.designLocation &&
            Object.keys(options.designLocation).length > 0
        )
            newDrawing.location = this.cloneDrawingData(options.designLocation);
        const featureVariationAttributes =
            glyph instanceof FeatureVariationGlyph
                ? this.cloneDrawingData(
                      newDrawing.format_specific?.[
                          'com.schriftgestalt.Glyphs.attr'
                      ]
                  )
                : null;
        withSuppressedModelRecording(() => {
            newDrawing.syncFromEditorDrawingData(drawingPayload);
            if (featureVariationAttributes) {
                newDrawing.format_specific = {
                    ...newDrawing.format_specific,
                    'com.schriftgestalt.Glyphs.attr': featureVariationAttributes
                };
            }
        });
        return newDrawing;
    }
    private async refreshAfterStructuralDrawingEdit(
        _glyphName: string,
        changeSource: string,
        options: {
            scheduleCompile?: boolean;
            dispatchGlyphChanged?: boolean;
        } = {}
    ): Promise<void> {
        const currentFont = fontManager.currentFont;
        if (!currentFont) return;
        currentFont.markDirty(changeSource);
        await fontManager.updateDirtyIndicator();
        if (options.scheduleCompile !== false) {
            this.prepareStructuralOutlineCompile(changeSource);
            currentFont.requestRecompileWithoutDataChange?.();
            window.autoCompileManager?.checkAndSchedule?.();
        }
    }
    private async selectInterpolatedUserspaceLocation(
        userspaceLocation: UserspaceLocation,
        glyphName: string
    ): Promise<void> {
        this.cancelPendingDrawingSwitchAnimation();
        this.suppressAutoDrawingMatching = false;
        const componentPath = this.parseGlyphStack()
            .filter(
                (item): item is typeof item & { componentIndex: number } =>
                    item.componentIndex !== undefined
            )
            .map((item) => item.componentIndex);
        const previousDrawing = this.getCurrentDrawingModel();
        if (this.selectedDrawingId !== null && previousDrawing)
            this.storeSelectionStateForDrawing(previousDrawing);
        this.selectedDrawingId = null;
        this.currentGlyphName = glyphName;
        this.drawingData = null;
        this.renderVerticalMetrics = null;
        this.clearAllSelections();
        this.buildGlyphStack(glyphName, null, componentPath);
        this.updateDrawingSelection();
        this.glyphCanvas.updatePropertyPanel();
        await this.glyphCanvas.animateToLocation(userspaceLocation, 10);
    }
    async createInterpolatedDrawing(options: {
        glyphName?: string | null;
        userspaceLocation: UserspaceLocation;
        stationId: string;
        designLocation?: DesignspaceLocation | null;
        isStationBound: boolean;
        changeSource?: string;
        selectNewDrawing?: boolean;
        extrapolate?: boolean;
    }): Promise<any | null> {
        const glyphName = options.glyphName || this.getDrawingListGlyphName();
        const sourceGlyphName = this.getAuthoringGlyphName(glyphName);
        const currentFont = fontManager.currentFont;
        const glyph = this.getGlyphViewByName(glyphName);
        if (!glyphName || !currentFont || !glyph) return null;
        if (!this.checkOutlineWriteAllowed('Create drawing')) return null;
        const glyphBackingOf = (targetGlyph: any) =>
            targetGlyph?.data ?? targetGlyph?.sourceGlyph?.data ?? targetGlyph;
        const bridgeAtStart = window.patchSyncEngine;
        const expectedGlyphBacking = glyphBackingOf(glyph);
        const expectedGlyphName = glyph.name;
        const expectedGlyphId = (glyph as any).id;
        const featureVariationDrawingIds =
            this.getFeatureVariationDrawingIdsForGlyphName(glyphName);
        const interpolatedDrawing = featureVariationDrawingIds
            ? await fontInterpolation.interpolateGlyph(
                  sourceGlyphName,
                  options.userspaceLocation,
                  options.extrapolate === true,
                  featureVariationDrawingIds
              )
            : await fontInterpolation.interpolateGlyph(
                  sourceGlyphName,
                  options.userspaceLocation,
                  options.extrapolate === true
              );
        const liveGlyph = this.getGlyphViewByName(glyphName);
        if (
            fontManager.currentFont !== currentFont ||
            window.patchSyncEngine !== bridgeAtStart ||
            !liveGlyph ||
            glyphBackingOf(liveGlyph) !== expectedGlyphBacking ||
            liveGlyph.name !== expectedGlyphName ||
            (liveGlyph as any).id !== expectedGlyphId ||
            !this.checkOutlineWriteAllowed('Create drawing')
        )
            return null;
        const normalizedDrawing = DrawingDataNormalizer.normalize(
            interpolatedDrawing,
            true
        );
        const drawingPayload =
            this.copyDrawingDataForStoredDrawing(normalizedDrawing);
        let newDrawing: any;
        try {
            withSuppressedModelRecording(() => {
                newDrawing = this.materializeStoredInterpolatedDrawing(
                    liveGlyph,
                    {
                        stationId: options.stationId,
                        designLocation: options.designLocation,
                        isStationBound: options.isStationBound
                    },
                    drawingPayload
                );
            });
            // Sync the complete drawing data to the Y.Doc so undo can restore
            // all fields. The model setters ran inside withSuppressedModelRecording.
            await this.commitStructuralDrawingSyncAndRefresh(
                sourceGlyphName,
                newDrawing.id,
                'Create interpolated drawing sync',
                options.changeSource || 'drawing-create',
                bridgeAtStart
            );
        } catch (error) {
            withSuppressedModelRecording(() => {
                if (
                    newDrawing?.id &&
                    liveGlyph.findDrawingById?.(newDrawing.id)
                )
                    liveGlyph.removeDrawingById?.(newDrawing.id);
            });
            reportRefusedEdit(error);
            return null;
        }
        if (options.selectNewDrawing !== false)
            await this.selectDrawing(newDrawing);
        return newDrawing;
    }
    private async commitStructuralDrawingSyncAndRefresh(
        sourceGlyphName: string,
        drawingId: string,
        syncLabel: string,
        changeSource: string,
        bridge: typeof window.patchSyncEngine
    ): Promise<void> {
        let preparedStructuralChange = false;
        if (bridge) {
            const compileMetadata =
                this.getCommittedCompileMetadata(changeSource);
            preparedStructuralChange =
                this.prepareCommittedStructuralOutlineChange(changeSource, {
                    triggerCompile: false
                });
            bridge.syncGlyphFromJson(
                sourceGlyphName,
                syncLabel,
                undefined,
                undefined,
                drawingId,
                undefined,
                undefined,
                compileMetadata.editSource,
                compileMetadata.changeSource,
                compileMetadata.editType
            );
        }
        await this.refreshAfterStructuralDrawingEdit(
            sourceGlyphName,
            changeSource,
            { scheduleCompile: !preparedStructuralChange }
        );
    }
    async deleteDrawingById(
        drawingId: string,
        options?: {
            glyphName?: string | null;
            changeSource?: string;
            preferInterpolationFallback?: boolean;
        }
    ): Promise<boolean> {
        const glyphName = options?.glyphName || this.getDrawingListGlyphName();
        const sourceGlyphName = this.getAuthoringGlyphName(glyphName);
        const glyph = this.getGlyphViewByName(glyphName);
        if (!glyphName || !glyph?.drawings?.length) return false;
        const drawing = glyph.findDrawingById?.(drawingId);
        if (!drawing) return false;
        const userspaceLocation = this.getUserspaceLocationForDrawing(
            drawingId,
            glyphName
        );
        const wasSelected = this.selectedDrawingId === drawingId;
        const previousSelectedDrawingId = this.selectedDrawingId;
        if (!this.checkOutlineWriteAllowed('Delete drawing')) return false;
        const drawingIndex = glyph.drawings.findIndex(
            (d: any) => d?.id === drawingId
        );
        const removedDrawingSnapshot =
            typeof drawing.toJSON === 'function'
                ? cloneJsonValue(drawing.toJSON())
                : null;
        withSuppressedModelRecording(() => {
            glyph.removeDrawingById?.(drawingId);
        });
        const restoreRemovedDrawing = (): void => {
            if (removedDrawingSnapshot) {
                withSuppressedModelRecording(() => {
                    const layers = (glyph as any).data?.layers;
                    if (Array.isArray(layers)) {
                        const insertAt =
                            drawingIndex >= 0 && drawingIndex <= layers.length
                                ? drawingIndex
                                : layers.length;
                        layers.splice(insertAt, 0, removedDrawingSnapshot);
                        (glyph as any)._invalidateDrawingCache?.();
                    } else if (
                        typeof (glyph as any).appendRawDrawing === 'function'
                    ) {
                        (glyph as any).appendRawDrawing(removedDrawingSnapshot);
                    }
                });
            }
            if (wasSelected) {
                this.selectedDrawingId = previousSelectedDrawingId;
                this.syncCurrentExactDrawingDataFromModel();
                this.updateDrawingSelection();
                this.glyphCanvas.updatePropertyPanel();
                this.glyphCanvas.render();
            }
        };
        const currentFont = fontManager.currentFont;
        const canonicalDrawingWasRemoved = !currentFont?.babelfontData?.glyphs
            ?.find(
                (storedGlyph: Babelfont.Glyph) =>
                    storedGlyph.name === sourceGlyphName
            )
            ?.layers?.some(
                (storedDrawing: Babelfont.Layer) =>
                    storedDrawing.id === drawingId
            );
        if (
            Array.isArray(currentFont?.babelfontData?.glyphs) &&
            !canonicalDrawingWasRemoved &&
            !fontManager.removeStoredDrawingData(sourceGlyphName, drawingId)
        ) {
            console.error(
                `[OutlineEditor] Unable to remove ${sourceGlyphName}/${drawingId} from canonical storage.`
            );
            restoreRemovedDrawing();
            return false;
        }
        if (wasSelected) {
            this.selectedDrawingId = null;
            this.drawingData = null;
            this.renderVerticalMetrics = null;
            this.clearAllSelections();
            this.updateDrawingSelection();
        }
        try {
            await this.commitStructuralDrawingSyncAndRefresh(
                sourceGlyphName,
                drawingId,
                'Delete drawing sync',
                options?.changeSource || 'drawing-delete',
                window.patchSyncEngine
            );
        } catch (error) {
            restoreRemovedDrawing();
            reportRefusedEdit(error);
            return false;
        }
        if (wasSelected && userspaceLocation) {
            await this.selectInterpolatedUserspaceLocation(
                userspaceLocation,
                glyphName
            );
        } else if (wasSelected) {
            this.glyphCanvas.updatePropertyPanel();
            this.glyphCanvas.render();
        }
        return true;
    }
    /**
     * Reinterpolate one drawing from the glyph's other drawings. A refusal
     * (the font worker refusing the edit, a read-only font) is shown to the
     * user and resolves to null with the font unchanged.
     */
    async reinterpolateDrawingById(
        drawingId: string,
        options?: {
            glyphName?: string | null;
            changeSource?: string;
            selectNewDrawing?: boolean;
        }
    ): Promise<any | null> {
        try {
            return await this.reinterpolateDrawingByIdOrThrow(
                drawingId,
                options
            );
        } catch (error) {
            reportRefusedEdit(error);
            return null;
        }
    }
    private async reinterpolateDrawingByIdOrThrow(
        drawingId: string,
        options?: {
            glyphName?: string | null;
            changeSource?: string;
            selectNewDrawing?: boolean;
        }
    ) {
        const glyphName = options?.glyphName || this.getDrawingListGlyphName();
        const sourceGlyphName = this.getAuthoringGlyphName(glyphName);
        const glyph = this.getGlyphViewByName(glyphName);
        if (!glyphName || !glyph) return null;
        const drawing = glyph.findDrawingById?.(drawingId);
        if (!drawing) return null;
        const stationId = drawing.station?.master;
        const designLocation = drawing.location
            ? this.cloneDrawingData(drawing.location)
            : null;
        const isStationBound = drawing.station?.type === 'DefaultForMaster';
        const shouldSelectNewDrawing =
            options?.selectNewDrawing ?? this.selectedDrawingId === drawingId;
        if (!stationId) return null;
        const changeSource = options?.changeSource || 'drawing-reinterpolate';
        const fontAtStart = fontManager.currentFont;
        const bridge = window.patchSyncEngine;
        bridge?.assertLocalWriteAllowed?.('edit “Reinterpolate drawing”');
        if (bridge?.applyLocalGeneratedYjsUpdate) {
            this.prepareStructuralOutlineCompile('keyboard-outline');
            let batchResult: Awaited<
                ReturnType<
                    typeof fontManager.buildWorkerReinterpolateDrawingBatch
                >
            >;
            try {
                batchResult =
                    await fontManager.buildWorkerReinterpolateDrawingBatch(
                        sourceGlyphName,
                        drawingId
                    );
            } catch (error) {
                throw new StationEditRefusedError(
                    'reinterpolate the drawing',
                    error
                );
            }
            if (
                fontManager.currentFont !== fontAtStart ||
                window.patchSyncEngine !== bridge
            )
                return null;
            bridge.assertLocalWriteAllowed?.('edit “Reinterpolate drawing”');
            if (workerBatchHasEdits(batchResult)) {
                applyWorkerGeneratedYjsUpdate(
                    bridge,
                    batchResult.update,
                    buildInterpolationRustBatchOperations(batchResult.metadata),
                    'Reinterpolate drawing sync',
                    batchResult.updates?.length
                        ? batchResult.updates
                        : undefined
                );
            }
            await this.refreshAfterStructuralDrawingEdit(
                sourceGlyphName,
                changeSource,
                {
                    scheduleCompile: false,
                    dispatchGlyphChanged: false
                }
            );
            const recreatedDrawing = glyph.findDrawingById?.(drawingId) || null;
            if (!recreatedDrawing) return null;
            await this.syncSelectionAfterDrawingReinterpolate(
                drawingId,
                recreatedDrawing,
                glyphName,
                shouldSelectNewDrawing
            );
            return recreatedDrawing;
        }
        const userspaceLocation = this.getUserspaceLocationForDrawing(
            drawingId,
            glyphName
        );
        if (!userspaceLocation) return null;
        const originalDrawingPayload = this.copyDrawingDataForStoredDrawing(
            drawing.toJSON()
        );
        bridge?.beginTransaction('Reinterpolate drawing', null, {
            compileChangeSource: 'station-reinterpolate-batch',
            compileEditType: null
        });
        const restoreOriginalDrawing = () => {
            let restored: any = null;
            withSuppressedModelRecording(() => {
                if (glyph.findDrawingById?.(drawingId))
                    glyph.removeDrawingById?.(drawingId);
                restored = this.materializeStoredInterpolatedDrawing(
                    glyph,
                    {
                        stationId,
                        designLocation,
                        isStationBound,
                        layerId: drawingId
                    },
                    originalDrawingPayload
                );
            });
            return restored;
        };
        let txClosed = false;
        const abortIfStale = (): boolean => {
            if (
                fontManager.currentFont !== fontAtStart ||
                window.patchSyncEngine !== bridge
            ) {
                if (!txClosed) {
                    txClosed = true;
                    bridge?.abortTransaction?.();
                }
                restoreOriginalDrawing();
                return true;
            }
            return false;
        };
        try {
            withSuppressedModelRecording(() => {
                glyph.removeDrawingById?.(drawingId);
            });
            await this.refreshAfterStructuralDrawingEdit(
                glyphName,
                changeSource,
                {
                    scheduleCompile: false,
                    dispatchGlyphChanged: false
                }
            );
            if (abortIfStale()) return null;
            const featureVariationDrawingIds =
                this.getFeatureVariationDrawingIdsForGlyphName(glyphName);
            const interpolatedDrawing = featureVariationDrawingIds
                ? await fontInterpolation.interpolateGlyph(
                      sourceGlyphName,
                      userspaceLocation,
                      true,
                      featureVariationDrawingIds
                  )
                : await fontInterpolation.interpolateGlyph(
                      sourceGlyphName,
                      userspaceLocation,
                      true
                  );
            if (abortIfStale()) return null;
            const normalizedDrawing = DrawingDataNormalizer.normalize(
                interpolatedDrawing,
                true
            );
            const drawingPayload =
                this.copyDrawingDataForStoredDrawing(normalizedDrawing);
            const newDrawing = this.materializeStoredInterpolatedDrawing(
                glyph,
                {
                    stationId,
                    designLocation,
                    isStationBound,
                    layerId: drawingId
                },
                drawingPayload
            );
            // Sync the complete drawing data to the Y.Doc so undo can restore
            // all fields (id, station, location, shapes, etc.). The model
            // setters above ran inside withSuppressedModelRecording, so
            // the Y.Doc only has the minimal addDrawing data. Without this
            // sync, undo would produce a drawing missing most fields.
            await this.commitStructuralDrawingSyncAndRefresh(
                sourceGlyphName,
                newDrawing.id,
                'Reinterpolate drawing sync',
                changeSource,
                bridge
            );
            await this.syncSelectionAfterDrawingReinterpolate(
                drawingId,
                newDrawing,
                glyphName,
                shouldSelectNewDrawing
            );
            return newDrawing;
        } catch (error) {
            if (!txClosed) {
                txClosed = true;
                bridge?.abortTransaction?.();
            }
            const restoredDrawing = restoreOriginalDrawing();
            if (
                fontManager.currentFont === fontAtStart &&
                window.patchSyncEngine === bridge
            ) {
                await this.refreshAfterStructuralDrawingEdit(
                    sourceGlyphName,
                    changeSource
                );
                if (shouldSelectNewDrawing && restoredDrawing) {
                    if (this.selectedDrawingId === restoredDrawing.id) {
                        await this.refreshSelectedDrawingWithoutAnimation(
                            restoredDrawing,
                            glyphName
                        );
                    } else await this.selectDrawing(restoredDrawing);
                }
            }
            throw error;
        } finally {
            if (!txClosed) {
                txClosed = true;
                bridge?.endTransaction();
            }
        }
    }
    /**
     * Reinterpolates every drawing bound to `stationId` in one font worker
     * batch: the worker works out every drawing before it writes any, so the
     * edit is all or nothing. A refusal throws a
     * {@link StationEditRefusedError} with the font unchanged; the caller
     * (Font Info, a Python script) shows or handles it.
     */
    async reinterpolateAllDrawingsForStation(stationId: string): Promise<void> {
        const fontAtStart = fontManager.currentFont;
        const fontModelAtStart = window.currentFontModel;
        const bridge = window.patchSyncEngine as PatchSyncEngine | undefined;
        if (!bridge?.applyLocalGeneratedYjsUpdate) {
            // Reinterpolating drawing by drawing could fail halfway and leave
            // the station half done, so without the font’s change engine
            // (no font open) nothing is reinterpolated.
            throw new StationEditRefusedError(
                'reinterpolate the station’s drawings',
                new Error('the font isn’t open for editing.')
            );
        }
        bridge.assertLocalWriteAllowed?.(
            'edit “Reinterpolate station drawings”'
        );
        this.prepareStructuralOutlineCompile('keyboard-outline');
        await runStationReinterpolateWorkerBatch(stationId, {
            bridge,
            isStaleContext: () =>
                window.currentFontModel !== fontModelAtStart ||
                fontManager.currentFont !== fontAtStart ||
                window.patchSyncEngine !== bridge,
            afterApply: () =>
                this.refreshAfterStructuralDrawingEdit(
                    'batch',
                    'station-reinterpolate-batch',
                    {
                        scheduleCompile: false,
                        dispatchGlyphChanged: false
                    }
                )
        });
    }
    /**
     * Look up the userspace location for a drawing by its ID.
     * Finds the drawing in the current glyph's font model, resolves its
     * design-space location (free drawing location or station location),
     * and converts to userspace.
     */
    private getUserspaceLocationForDrawing(
        drawingId: string,
        rootGlyphName?: string
    ): UserspaceLocation | null {
        const fontModel = fontManager.currentFont?.fontModel;
        if (!fontModel) return null;
        const owningGlyph = this.resolveOwningGlyphForDrawing(
            drawingId,
            rootGlyphName ?? this.parseGlyphStack()[0]?.glyphName
        );
        const glyph = owningGlyph?.glyph;
        if (!glyph?.drawings) return null;
        const drawing =
            glyph.findDrawingById?.(drawingId) ||
            (drawingId.startsWith('background-')
                ? glyph.findDrawingById?.(drawingId.slice('background-'.length))
                      ?.backgroundDrawing
                : null);
        return this.getUserspaceLocationForDrawingRecord(drawing);
    }
    private getDrawingLocationSource(drawing: any): any {
        return drawing?.is_background
            ? drawing.backgroundDrawing || drawing
            : drawing;
    }
    private getUserspaceLocationForDrawingRecord(
        drawing: Partial<Babelfont.Layer> | Drawing | null | undefined
    ): UserspaceLocation | null {
        const fontModel = fontManager.currentFont?.fontModel;
        if (!fontModel || !drawing) return null;
        const locationDrawing = this.getDrawingLocationSource(drawing);
        const stations: Babelfont.Master[] = (fontModel.stations as any) || [];
        const stationIdToFind =
            drawingStationRef(locationDrawing)?.master || null;
        const station = stations.find((m) => m.id === stationIdToFind);
        const hasDrawingLocation =
            !!locationDrawing?.location &&
            Object.keys(locationDrawing.location).length > 0;
        const designLocation = hasDrawingLocation
            ? locationDrawing.location
            : station?.location;
        if (!designLocation) return null;
        return designspaceToUserspace(
            designLocation,
            (fontModel.axes || []) as any
        );
    }
    private sameSidebearingHandle(
        left: SidebearingHandle | null,
        right: SidebearingHandle | null
    ): boolean {
        return left?.side === right?.side && left?.editable === right?.editable;
    }
    private getZoomInterpolatedScreenSize(
        sizeMin: number,
        sizeMid: number,
        sizeMax: number
    ): number {
        return interpolateOutlineChromeScreenSize(
            this.glyphCanvas.viewportManager!.scale,
            sizeMin,
            sizeMid,
            sizeMax
        );
    }
    private getSidebearingHandleRadiusScreen(): number {
        const visual = this.getZoomInterpolatedScreenSize(
            APP_SETTINGS.OUTLINE_EDITOR.NODE_SIZE_AT_MIN_ZOOM,
            APP_SETTINGS.OUTLINE_EDITOR.NODE_SIZE_AT_MID_ZOOM,
            APP_SETTINGS.OUTLINE_EDITOR.NODE_SIZE_AT_MAX_ZOOM
        );
        return Math.max(
            APP_SETTINGS.OUTLINE_EDITOR.POINT_HIT_RADIUS_MIN,
            visual + APP_SETTINGS.OUTLINE_EDITOR.NODE_HIT_PADDING
        );
    }
    /** Screen-pixel pick radius for outline nodes (visual size + padding, floored). */
    private getNodeHitRadiusScreen(): number {
        const visual =
            this.getZoomInterpolatedScreenSize(
                APP_SETTINGS.OUTLINE_EDITOR.NODE_SIZE_AT_MIN_ZOOM,
                APP_SETTINGS.OUTLINE_EDITOR.NODE_SIZE_AT_MID_ZOOM,
                APP_SETTINGS.OUTLINE_EDITOR.NODE_SIZE_AT_MAX_ZOOM
            ) *
            Math.max(
                APP_SETTINGS.OUTLINE_EDITOR.NODE_SMOOTH_SIZE_RATIO,
                APP_SETTINGS.OUTLINE_EDITOR.NODE_DIAMOND_SIZE_RATIO
            );
        return Math.max(
            APP_SETTINGS.OUTLINE_EDITOR.POINT_HIT_RADIUS_MIN,
            visual + APP_SETTINGS.OUTLINE_EDITOR.NODE_HIT_PADDING
        );
    }
    private outlineChromeIsHovered(): boolean {
        return (
            !!this.hoveredPointIndex ||
            this.hoveredAnchorIndex !== null ||
            !!this.hoveredPathSegment
        );
    }
    private yieldComponentHoverToOutlineChrome(): void {
        if (
            !this.outlineChromeIsHovered() ||
            this.hoveredComponentIndex === null
        )
            return;
        this.hoveredComponentIndex = null;
        this.glyphCanvas.render();
    }
    /**
     * True when an anchor sits on a path node (same drawing), within delimiter
     * tolerance. Those anchors keep the larger chrome so they stay pickable.
     */
    anchorSharesLocationWithNode(x: number, y: number): boolean {
        const tolerance =
            APP_SETTINGS.OUTLINE_EDITOR.NODE_ON_DELIMITER_TOLERANCE;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData?.shapes) return false;
        for (const shape of currentDrawingData.shapes) {
            const contour = getEditableContour(shape);
            if (!contour?.nodes?.length) continue;
            for (const node of contour.nodes) {
                if (Math.hypot(node.x - x, node.y - y) <= tolerance)
                    return true;
            }
        }
        return false;
    }
    private isAnchorOnVerticalMetric(x: number, y: number): boolean {
        const tolerance =
            APP_SETTINGS.OUTLINE_EDITOR.NODE_ON_DELIMITER_TOLERANCE;
        const world = transformPointWithAffine(
            this.getAccumulatedTransform(),
            x,
            y
        );
        if (Math.abs(world.y) <= tolerance) return true;
        for (const metricY of getVisibleVerticalMetricValues(
            this.renderVerticalMetrics
        )) {
            if (Math.abs(world.y - metricY) <= tolerance) return true;
        }
        return false;
    }
    /** Screen-pixel pick radius for glyph anchors (visual size + padding, floored). */
    private getAnchorHitRadiusScreen(
        coincidentWithNode: boolean,
        isDiamond: boolean
    ): number {
        const nodeSize = this.getZoomInterpolatedScreenSize(
            APP_SETTINGS.OUTLINE_EDITOR.NODE_SIZE_AT_MIN_ZOOM,
            APP_SETTINGS.OUTLINE_EDITOR.NODE_SIZE_AT_MID_ZOOM,
            APP_SETTINGS.OUTLINE_EDITOR.NODE_SIZE_AT_MAX_ZOOM
        );
        const settings = APP_SETTINGS.OUTLINE_EDITOR;
        const visual = coincidentWithNode
            ? nodeSize *
              settings.ANCHOR_SIZE_RATIO *
              (isDiamond ? settings.NODE_DIAMOND_SIZE_RATIO : 1)
            : nodeSize * (isDiamond ? settings.NODE_DIAMOND_SIZE_RATIO : 1);
        const padded = Math.max(
            settings.POINT_HIT_RADIUS_MIN,
            visual + settings.ANCHOR_HIT_PADDING
        );
        if (!coincidentWithNode) return padded;
        return Math.max(
            padded,
            this.getNodeHitRadiusScreen() + settings.ANCHOR_COINCIDENT_HIT_EXTRA
        );
    }
    private _sidebearingHandleMetaCache: {
        docHandle: number;
        cacheRevision: number;
        hasComponents: boolean;
        glyphName: string;
        drawingId: string;
        leftVisible: boolean;
        leftEditable: boolean;
        rightVisible: boolean;
        rightEditable: boolean;
    } | null = null;
    getVisibleSidebearingHandles(): VisibleSidebearingHandle[] {
        if (
            !this.selectedDrawingId ||
            this.isEditingBackgroundDrawing() ||
            this.glyphCanvas.viewportManager!.scale <
                APP_SETTINGS.OUTLINE_EDITOR.MIN_ZOOM_FOR_HANDLES
        )
            return [];
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData || currentDrawingData.isInterpolated) return [];
        const scale = this.glyphCanvas.viewportManager!.scale;
        const lowestMetricY =
            getLowestVisibleVerticalMetricValue(this.renderVerticalMetrics) ??
            0;
        const highestMetricY =
            getHighestVisibleVerticalMetricValue(this.renderVerticalMetrics) ??
            lowestMetricY;
        const panY = this.glyphCanvas.viewportManager!.panY;
        const originY =
            this.glyphCanvas.textRunEditor?._getGlyphPosition?.(
                this.glyphCanvas.textRunEditor.selectedGlyphIndex
            )?.yOffset ?? 0;
        const fontYToScreenY = (fontY: number): number =>
            -(fontY + originY) * scale + panY;
        const screenYToFontY = (screenY: number): number =>
            -(screenY - panY) / scale - originY;
        const frame = this.glyphCanvas.getCanvasContentFrame?.();
        const contentHeight = frame?.height ?? 0;
        const contentBottom =
            frame && frame.width > 0 ? frame.top + frame.height : contentHeight;
        const fallbackHeight = this.canvas
            ? this.canvas.height / (window.devicePixelRatio || 1)
            : 0;
        const canvasHeight =
            contentHeight > 0
                ? contentBottom
                : fallbackHeight > 0
                  ? fallbackHeight
                  : null;
        const desiredHandleScreenY = fontYToScreenY(lowestMetricY);
        const highestMetricScreenY = fontYToScreenY(highestMetricY);
        const handleViewportInset = 10;
        const bottomClampedHandleScreenY =
            canvasHeight === null
                ? desiredHandleScreenY
                : Math.min(
                      desiredHandleScreenY,
                      canvasHeight - handleViewportInset
                  );
        const clampedHandleScreenY = Math.max(
            highestMetricScreenY,
            bottomClampedHandleScreenY
        );
        const handleY = screenYToFontY(clampedHandleScreenY);
        const width = Number(currentDrawingData.width);
        const handles: VisibleSidebearingHandle[] = [];
        const docHandle = getRustDocHandle(
            fontManager.currentFont?.babelfontData
        );
        const hasComponents = Boolean(
            currentDrawingData.shapes?.some(
                (shape) =>
                    shape &&
                    typeof shape === 'object' &&
                    ('reference' in shape || 'Component' in shape)
            )
        );
        // For path-only drawings, handle visibility/editability depends only on
        // metrics keys and topology (not node coordinates), so keying on
        // docTopologyRevision keeps the cache warm across every drag/nudge frame.
        const cacheRevision =
            docHandle !== null && docHandle > 0
                ? hasComponents
                    ? getRustDocRevision(docHandle)
                    : getRustDocTopologyRevision(docHandle)
                : 0;
        const parsedStack = this.parseGlyphStack();
        const glyphName =
            parsedStack.length > 0
                ? parsedStack[parsedStack.length - 1].glyphName
                : this.glyphCanvas.getCurrentGlyphName() || '';
        const drawingId =
            this.getCurrentDrawingId() || this.selectedDrawingId || '';
        let leftVisible: boolean;
        let leftEditable: boolean;
        let rightVisible: boolean;
        let rightEditable: boolean;
        const cachedMeta = this._sidebearingHandleMetaCache;
        if (
            docHandle !== null &&
            docHandle > 0 &&
            glyphName &&
            drawingId &&
            cachedMeta &&
            cachedMeta.docHandle === docHandle &&
            cachedMeta.cacheRevision === cacheRevision &&
            cachedMeta.hasComponents === hasComponents &&
            cachedMeta.glyphName === glyphName &&
            cachedMeta.drawingId === drawingId
        ) {
            leftVisible = cachedMeta.leftVisible;
            leftEditable = cachedMeta.leftEditable;
            rightVisible = cachedMeta.rightVisible;
            rightEditable = cachedMeta.rightEditable;
        } else {
            const currentDrawingModel = this.getCurrentDrawingModel();
            if (!currentDrawingModel) return [];
            const automaticDrawing =
                currentDrawingModel.isAutomaticAlignedDrawing();
            const leftResolution =
                currentDrawingModel.resolveMetricsKey('left');
            leftVisible =
                !leftResolution.error && leftResolution.value !== null;
            leftEditable = !automaticDrawing && !leftResolution.input;
            const rightResolution =
                currentDrawingModel.resolveMetricsKey('right');
            rightVisible =
                !rightResolution.error && rightResolution.value !== null;
            rightEditable = !automaticDrawing && !rightResolution.input;
            if (docHandle !== null && docHandle > 0 && glyphName && drawingId) {
                this._sidebearingHandleMetaCache = {
                    docHandle,
                    cacheRevision,
                    hasComponents,
                    glyphName,
                    drawingId,
                    leftVisible,
                    leftEditable,
                    rightVisible,
                    rightEditable
                };
            }
        }
        if (leftVisible) {
            handles.push({
                side: 'left',
                x: 0,
                y: handleY,
                metricY: lowestMetricY,
                editable: leftEditable
            });
        }
        if (rightVisible && Number.isFinite(width)) {
            handles.push({
                side: 'right',
                x: width,
                y: handleY,
                metricY: lowestMetricY,
                editable: rightEditable
            });
        }
        return handles;
    }
    /**
     * Apply Rust-returned drawing data (interpolated or exact) to the editor.
     * Normalizes, parses component nodes, assigns drawingData, and sets vertical metrics.
     */
    private applyRustDrawingData(
        rustResult: any,
        isInterpolated: boolean
    ): void {
        const normalized = DrawingDataNormalizer.normalize(
            rustResult,
            isInterpolated
        );
        this.assignDrawingData(normalized, rustResult);
    }
    /**
     * Parse glyph_stack into structured components
     * @returns Array of stack items, each with glyphName, drawingId, and componentIndex
     */
    parseGlyphStack(): Array<{
        glyphName: string;
        layerId: string;
        componentIndex?: number;
    }> {
        if (!this.glyphStack) return [];
        const segments = this.glyphStack.split('>');
        const result: Array<{
            glyphName: string;
            layerId: string;
            componentIndex?: number;
        }> = [];
        for (let i = 0; i < segments.length; i++) {
            const segment = segments[i];
            const parsed = parseGlyphStackSegment(segment);
            if (parsed) {
                result.push({
                    glyphName: parsed.glyphName,
                    layerId: parsed.drawingId,
                    componentIndex: parsed.prefix
                        ? parseInt(parsed.prefix.slice(0, -1), 10)
                        : undefined
                });
                continue;
            }
            let glyphAndDrawing = segment;
            let componentIndex: number | undefined;
            if (segment.includes(':')) {
                const parts = segment.split(':');
                componentIndex = parseInt(parts[0], 10);
                glyphAndDrawing = parts[1];
            }
            const [glyphName, drawingId] = glyphAndDrawing.split('@');
            result.push({
                glyphName,
                layerId: drawingId,
                componentIndex
            });
        }
        return result;
    }
    /**
     * Check if currently editing a nested component
     * @returns true if inside one or more nested components
     */
    isEditingComponent(): boolean {
        const parsed = this.parseGlyphStack();
        return parsed.length > 1; // More than just root means we're in a component
    }
    /**
     * Get component nesting depth from glyphStack
     * @returns Number of nested component levels (0 = root, 1 = one level deep, etc.)
     */
    getComponentDepth(): number {
        const parsed = this.parseGlyphStack();
        return Math.max(0, parsed.length - 1); // Subtract 1 for root
    }
    /**
     * Build glyph_stack string from current state
     * @param rootGlyphName - Name of the root glyph
     * @param drawingId - Current drawing ID
     * @param componentPath - Array of component indices representing the nesting path
     */
    buildGlyphStack(
        rootGlyphName: string,
        drawingId: string | null,
        componentPath: number[] = []
    ): void {
        let stack = `${rootGlyphName}@${this.normalizeGlyphStackDrawingId(drawingId)}`;
        // Add each nested component to the stack
        let currentDrawingData = this.drawingData;
        for (let i = 0; i < componentPath.length; i++) {
            const compIndex = componentPath[i];
            if (
                !currentDrawingData ||
                !currentDrawingData.shapes ||
                !currentDrawingData.shapes[compIndex]
            ) {
                console.error(
                    '[GlyphStack] Invalid component path at index',
                    i,
                    compIndex
                );
                break;
            }
            const shape = currentDrawingData.shapes[compIndex];
            if (!('reference' in shape)) {
                console.error(
                    '[GlyphStack] Shape at index',
                    compIndex,
                    'is not a component'
                );
                break;
            }
            const componentGlyphName = shape.reference;
            // Move to the nested component's drawing data for the next iteration
            currentDrawingData = shape.layerData || null;
            // Resolve the nested component against the current variation location
            // from the font model, rather than trusting interpolated drawing data,
            // which may not carry a stable exact drawing id.
            const componentDrawingId = this.normalizeGlyphStackDrawingId(
                this.findMatchingDrawing(componentGlyphName)?.id || null
            );
            stack += `>${compIndex}:${componentGlyphName}@${componentDrawingId}`;
        }
        this.glyphStack = stack;
        console.log('[GlyphStack] Built stack:', this.glyphStack);
        this.notifyGlyphStackChanged();
    }
    private notifyGlyphStackChanged(): void {
        window.dispatchEvent(
            new CustomEvent('glyphStackChanged', {
                detail: { glyphStack: this.glyphStack }
            })
        );
        this.updateEditorTitleBar();
    }
    /**
     * Rebuild glyph_stack with new drawing IDs when switching drawings
     * This method does NOT depend on this.drawingData, so it works even when drawing data hasn't been fetched yet
     * Preserves the component navigation path
     */
    rebuildGlyphStackWithNewDrawing(
        newDrawingId: string,
        options?: { rootDrawingId?: string | null }
    ): void {
        if (!this.glyphStack) return;
        // Update the active stack segment only.
        // Root editing updates the root glyph drawing token; nested editing updates
        // the innermost component segment and preserves the outer root token.
        // Split by '>' to get segments
        const segments = this.glyphStack.split('>');
        const targetIndex = this.isEditingComponent() ? segments.length - 1 : 0;
        const newSegments = segments.map((segment, index) => {
            if (index === 0 && options && 'rootDrawingId' in options) {
                const atIndex = segment.lastIndexOf('@');
                const prefix = segment.substring(0, atIndex);
                return `${prefix}@${this.normalizeGlyphStackDrawingId(options.rootDrawingId)}`;
            }
            if (index === targetIndex) {
                const atIndex = segment.lastIndexOf('@');
                const prefix = segment.substring(0, atIndex);
                return `${prefix}@${newDrawingId}`;
            } else return segment;
        });
        this.glyphStack = newSegments.join('>');
        console.log(
            '[GlyphStack] Rebuilt stack with updated drawing ID:',
            this.glyphStack
        );
        this.notifyGlyphStackChanged();
    }
    reconcileSelectionAfterModelSync(options?: {
        skipRender?: boolean;
    }): boolean | Promise<boolean> {
        this.reconcileRootFeatureVariationSelectionAfterModelSync();
        const parsedStack = this.parseGlyphStack();
        const rootGlyphName =
            parsedStack[0]?.glyphName ?? this.glyphCanvas.getCurrentGlyphName();
        const currentDrawingId = this.getCurrentDrawingId();
        if (!this.active || !rootGlyphName || !currentDrawingId) return false;
        if (
            this.selectedDrawingId === null &&
            (this.isInterpolating || this.drawingData?.isInterpolated === true)
        )
            return false;
        let brokenStackDepth = -1;
        if (parsedStack.length > 1) {
            const fontModel = window.currentFontModel;
            let walkedDrawing: any = this.getRootDrawingModel();
            for (let i = 1; i < parsedStack.length; i++) {
                const item = parsedStack[i];
                const compIdx = item.componentIndex;
                const shape =
                    typeof compIdx === 'number'
                        ? walkedDrawing?.shapes?.[compIdx]
                        : null;
                const compRef = shape?.isComponent?.()
                    ? shape.asComponent()?.reference
                    : (shape as { reference?: string } | null)?.reference;
                if (!walkedDrawing || !compRef || compRef !== item.glyphName) {
                    brokenStackDepth = i;
                    break;
                }
                const nextGlyph = fontModel?.findGlyph?.(item.glyphName);
                walkedDrawing =
                    (item.layerId
                        ? nextGlyph?.findDrawingById?.(item.layerId)
                        : null) ?? null;
            }
        }
        if (brokenStackDepth < 0 && this.getCurrentDrawingModel()) {
            this.selectedDrawingId = currentDrawingId;
            return false;
        }
        const componentPath = (
            brokenStackDepth >= 0
                ? parsedStack.slice(1, brokenStackDepth)
                : parsedStack
        )
            .filter(
                (item): item is typeof item & { componentIndex: number } =>
                    item.componentIndex !== undefined
            )
            .map((item) => item.componentIndex);
        const targetDrawingId =
            brokenStackDepth >= 0
                ? (parsedStack[brokenStackDepth - 1]?.layerId ?? null)
                : null;
        const pendingState = this._keyboardPreviewCommitState;
        if (pendingState.kind === 'pending' && pendingState.guard) {
            // The drawing the pending arrow-key edit belongs to is gone.
            this.reportPreviewEditLost(
                pendingState.guard,
                'drawing-removed',
                'reconcile-selection'
            );
            this.abandonPendingKeyboardPreviewCommit();
        }
        this.selectedDrawingId = null;
        this.drawingData = null;
        this.renderVerticalMetrics = null;
        this.clearAllSelections();
        this.buildGlyphStack(rootGlyphName, targetDrawingId, componentPath);
        return this.autoSelectMatchingDrawing({
            skipRender: options?.skipRender === true
        }).then(() => true);
    }
    private reconcileRootFeatureVariationSelectionAfterModelSync(): void {
        const rootStackGlyphName = this.parseGlyphStack()[0]?.glyphName;
        if (!parseFeatureVariationGlyphName(rootStackGlyphName)) return;
        const rootGlyphName = this.getAuthoringRootGlyphName();
        if (
            !this.rootFeatureVariationSelection ||
            this.rootFeatureVariationSelection.glyphName !== rootGlyphName
        ) {
            this.rootFeatureVariationSelection = null;
            return;
        }
        const featureVariationIndex =
            this.getRootGlyphModel()?.featureVariations?.findIndex(
                (candidate: FeatureVariationGlyph) =>
                    candidate.id ===
                    this.rootFeatureVariationSelection?.featureVariationId
            ) ?? -1;
        const nextRootGlyphName =
            featureVariationIndex >= 0
                ? formatFeatureVariationGlyphName(
                      rootGlyphName,
                      featureVariationIndex
                  )
                : rootGlyphName;
        if (nextRootGlyphName !== rootStackGlyphName)
            this.replaceRootGlyphStackName(nextRootGlyphName);
        if (featureVariationIndex < 0)
            this.rootFeatureVariationSelection = null;
    }
    private clearSnapDragState(): void {
        this.activeSnapTarget = null;
        this.snapDraggedNaturalPos = null;
        this._snapDragStartMouseX = null;
        this._snapDragStartMouseY = null;
        this._snapDragStartNodePos = null;
        this._snapCandidateCache = null;
    }
    private clearHoverState(includeIndices: boolean = false): void {
        this.hoveredPointIndex = null;
        this.hoveredPathSegment = null;
        this.hoveredAddPointPreview = null;
        this.hoveredCommandCurvePreview = null;
        this.hoveredSidebearingHandle = null;
        this.hoveredGuideHandle = null;
        this.hoveredPenPointHandle = null;
        this.hoveredPenTarget = null;
        this.hoveredPenAddPreview = null;
        if (includeIndices) {
            this.hoveredAnchorIndex = null;
            this.hoveredComponentIndex = null;
            this.hoveredResizeHandle = null;
            this.hoveredGlyphIndex = -1;
        }
    }
    private resetDragTeardownFlags(): void {
        this.isSlidingSmoothPointAlongCurve = false;
        this.isSnappedToCloseOpenPath = false;
        this._snappedOpenPathEndpointTarget = null;
        this._dragConnectionSourcePoint = null;
        this._dragStartPointPosition = null;
        this._dragSeparatedFromCoincidentEndpointPair = false;
    }
    clearState() {
        this._pointerReleaseGeneration =
            (this._pointerReleaseGeneration ?? 0) + 1;
        this._dragTransactionGeneration =
            (this._dragTransactionGeneration ?? 0) + 1;
        const hadOpenTx = this._hasOpenDragTransaction;
        const hadCompilingDrag = this._hasMoved && this._dragType !== 'guide';
        if (hadOpenTx) {
            this.abortActiveDragTransaction();
            fontManager.clearLiveDragPreview?.({ recompile: hadCompilingDrag });
            this._dragType = null;
            this._hasMoved = false;
            this._preDragDesc = null;
        }
        this.keyboardPreviewEditFunnel?.cancelPendingCommit?.();
        this.cancelTransientAnchorKeyboardCommit();
        if (
            this._keyboardPreviewCommitState &&
            this._keyboardPreviewCommitState.kind !== 'idle'
        )
            this.finishKeyboardPreviewCommit({ discardPending: true });
        this.canvasContextMenuTippy?.hide();
        this.canvasContextMenuTarget = null;
        this.drawingData = null;
        this.selectedPoints = [];
        this.selectedSidebearingHandle = null;
        this.selectedPenPoint = null;
        this.selectedPenPointIds?.clear();
        this.draggingPenPoint = null;
        this.clearHoverState();
        this.altKeyPressed = false;
        this.cmdKeyPressed = false;
        this.shiftKeyPressed = false;
        this.hoveredPenTarget = null;
        this.hoveredPenAddPreview = null;
        const cancelledPen = this.cancelPenEditDragState();
        if (cancelledPen.wasActive)
            fontManager.clearLiveDragPreview?.({ recompile: true });
        this._restorePenDragGlyphsIfNeeded(cancelledPen, hadOpenTx);
        this.resetInteractionState();
        this.isSlidingSmoothPointAlongCurve = false;
        this.isSnappedToCloseOpenPath = false;
        this.selectedGuideHandle = null;
        this.clearSnapDragState();
        this._lastDragSaveTime = 0;
        this._lastPropertyPanelUpdateTime = 0;
        this._resetDragInteractionState();
        this.pendingRemoteRefreshAfterDrag = false;
        this._pointDragPreserveHandlePositions = false;
        this.activePathDrawingSession = null;
        this.suppressSelectedEndpointCommandSeedUntilCommandRelease = false;
        this.pendingCommandPathEdit = null;
        this.resetMarqueeSelection();
        this.drawingDataDirty = false;
        this.notifyEditToolsChanged();
    }
    notifyEditToolsChanged(): void {
        window.dispatchEvent(new CustomEvent('editorEditToolsChanged'));
    }
    requestEditToolFlash(toolId: EditToolId): void {
        window.dispatchEvent(
            new CustomEvent('editorEditToolFlash', {
                detail: { toolId }
            })
        );
    }
    getEditToolAvailability(): EditToolAvailability {
        if (!this.active) {
            return {
                text: true,
                select: false,
                pen: false,
                insert: false,
                convert: false,
                cut: false
            };
        }
        const drawingData =
            this.getCurrentDrawingDataFromStack() || this.drawingData;
        let hasContours = false;
        let hasPathSegments = false;
        let hasLineSegments = false;
        if (drawingData) {
            const shapes = drawingData.shapes || [];
            for (const shape of shapes) {
                if (this.isComponentShape(shape)) continue;
                const contour = getEditableContour(shape);
                if (!contour?.nodes?.length) continue;
                hasContours = true;
                if (contour.nodes.length < 2) continue;
                const descriptors = Drawing.getPathSegmentDescriptors({
                    nodes: contour.nodes,
                    closed: contour.closed
                });
                if (descriptors.length > 0) hasPathSegments = true;
                if (
                    descriptors.some((descriptor) => descriptor.type === 'line')
                )
                    hasLineSegments = true;
            }
        }
        return {
            text: true,
            select: true,
            pen: true,
            insert: hasPathSegments,
            convert: hasLineSegments,
            cut: hasContours
        };
    }
    getEditToolUiSnapshot(): EditToolUiSnapshot {
        const availability = this.getEditToolAvailability();
        const stickyTool = this.active
            ? ensureStickyEditToolAvailable(this.activeEditTool, availability)
            : this.activeEditTool;
        if (this.active && stickyTool !== this.activeEditTool)
            this.activeEditTool = stickyTool;
        const highlightedTool = resolveHighlightedEditTool({
            isEditMode: this.active,
            stickyTool,
            cmdKeyPressed: this.cmdKeyPressed,
            altKeyPressed: this.altKeyPressed,
            hasAddPointPreview: !!this.hoveredAddPointPreview,
            hoveringStraightSegment: this.hoveredPathSegment?.type === 'line'
        });
        return {
            isEditMode: this.active,
            stickyTool,
            highlightedTool,
            availability,
            pointerBadge: resolvePointerBadge({
                highlightedTool,
                cmdKeyPressed: this.cmdKeyPressed,
                altKeyPressed: this.altKeyPressed,
                hoveringCuttableNode: this.isCuttablePoint(
                    this.hoveredPointIndex
                ),
                hoveringSlideableSmoothNode: this.hoveredPointIndex
                    ? this.canSlideSmoothPointOnCurve(this.hoveredPointIndex)
                    : false,
                hoveringProportionalNudgeNode: this.hoveredPointIndex
                    ? this.canProportionalNudgePoint(this.hoveredPointIndex)
                    : false,
                hoveringOnCurveNode: this.isHoveredOnCurveNode(),
                hoveringCurveSegment:
                    this.hoveredPathSegment?.type === 'cubic' ||
                    this.hoveredPathSegment?.type === 'quadratic',
                hoveringCommandContinueEndpoint:
                    this.isHoveredCommandContinueEndpoint()
            })
        };
    }
    syncEditToolAvailability(forceDefault: boolean = false): void {
        if (!this.active) {
            clearToolCursorBadge();
            this.notifyEditToolsChanged();
            return;
        }
        const availability = this.getEditToolAvailability();
        const nextTool = forceDefault
            ? chooseDefaultStickyEditTool(availability)
            : ensureStickyEditToolAvailable(this.activeEditTool, availability);
        if (nextTool !== this.activeEditTool) {
            this.activeEditTool = nextTool;
            this.performHitDetection(null);
            this.glyphCanvas.updateCursorStyle();
        }
        this.notifyEditToolsChanged();
        if (forceDefault) this.requestEditToolFlash('select');
    }
    setActiveEditTool(
        tool: StickyEditTool,
        options?: { flash?: boolean }
    ): boolean {
        if (!this.active) return false;
        const availability = this.getEditToolAvailability();
        if (!availability[tool]) return false;
        if (tool === this.activeEditTool) {
            this.notifyEditToolsChanged();
            if (options?.flash) this.requestEditToolFlash(tool);
            return true;
        }
        const previousTool = this.activeEditTool;
        if (
            previousTool === 'pen' ||
            previousTool === 'insert' ||
            previousTool === 'convert' ||
            previousTool === 'cut'
        )
            this.finalizePendingCommandPathEdit();
        this.activeEditTool = tool;
        this.performHitDetection(null);
        this.glyphCanvas.updateCursorStyle();
        this.glyphCanvas.render();
        this.notifyEditToolsChanged();
        if (options?.flash) this.requestEditToolFlash(tool);
        return true;
    }
    private isCmdOrToolArmed(tool: 'pen' | 'insert'): boolean {
        if (!this.active || this.isPreviewMode) return false;
        if (this.cmdKeyPressed && !this.altKeyPressed) return true;
        return this.activeEditTool === tool;
    }
    isPenDrawArmed(): boolean {
        return this.isCmdOrToolArmed('pen');
    }
    isInsertArmed(): boolean {
        return this.isCmdOrToolArmed('insert');
    }
    isConvertArmed(): boolean {
        if (!this.active || this.isPreviewMode) return false;
        if (this.activeEditTool === 'convert') return true;
        return (
            this.altKeyPressed &&
            !this.cmdKeyPressed &&
            this.hoveredPathSegment?.type === 'line'
        );
    }
    private isHoveredOnCurveNode(): boolean {
        if (!this.hoveredPointIndex) return false;
        const contour = getEditableContour(
            this.getCurrentDrawingDataFromStack()?.shapes?.[
                this.hoveredPointIndex.contourIndex
            ]
        );
        return isOnCurveNode(
            contour?.nodes?.[this.hoveredPointIndex.nodeIndex]
        );
    }
    private isHoveredCommandContinueEndpoint(): boolean {
        const hovered = this.hoveredPointIndex;
        const endpoint = this.getCommandPathPreviewEndpointPoint();
        if (!hovered || !endpoint) return false;
        return (
            hovered.contourIndex === endpoint.contourIndex &&
            hovered.nodeIndex === endpoint.nodeIndex
        );
    }
    isCutArmed(): boolean {
        if (!this.active || this.isPreviewMode) return false;
        return this.activeEditTool === 'cut';
    }
    private flushPendingEditsBeforeModeChange(): Promise<boolean> | null {
        const needsDragFlush = this.isDragLifecycleBusy();
        const needsKeyboardFlush = this.hasPendingKeyboardPreviewCommit();
        if (!needsDragFlush && !needsKeyboardFlush) return null;
        return (async () => {
            if (needsDragFlush) {
                await this.prepareForHistoryUndoRedo();
                if (!this.active) return false;
            }
            if (this.hasPendingKeyboardPreviewCommit()) {
                await this.flushPendingKeyboardPreviewCommit();
                if (!this.active) return false;
            }
            return true;
        })();
    }
    async requestExitGlyphEditMode(): Promise<void> {
        if (!this.active) return;
        const flushPromise = this.flushPendingEditsBeforeModeChange();
        if (flushPromise && !(await flushPromise)) return;
        if (this.glyphCanvas.axesManager?.isLoopAnimating) {
            this.glyphCanvas.axesManager.stopAllLoopAnimations();
            return;
        }
        const previousState = this.escapeState.peek();
        if (previousState) {
            if (this.escapeState.matchesCurrent(this.selectedDrawingId)) {
                console.log(
                    'Already on previous drawing, clearing state and continuing to exit'
                );
                this.escapeState.clear();
            } else {
                console.log('Restoring previous drawing by selecting it');
                const drawingToSelect = this.getFullDrawingData(
                    previousState.selectionId
                );
                if (drawingToSelect) {
                    console.log('Found previous drawing:', drawingToSelect.id);
                    this.isInterpolating = false;
                    this.escapeState.clear();
                    await this.selectDrawing(drawingToSelect);
                    return;
                }
                console.warn('Previous drawing not found, clearing state');
                this.escapeState.clear();
            }
        }
        if (this.isEditingComponent()) {
            await this.exitComponentEditing();
            return;
        }
        this.finalizePendingCommandPathEdit();
        this.glyphCanvas.exitGlyphEditMode();
    }
    clearAllSelections() {
        this.resetMarqueeSelection();
        this.selectedPoints = [];
        this.selectedAnchors = [];
        this.selectedComponents = [];
        this.selectedSidebearingHandle = null;
        this.selectedGuideHandle = null;
        this.selectedPenPointIds.clear();
        this.hoveredPointIndex = null;
        this.clearHoverState(true);
        this.flushTransientAnchorKeyboardCommit();
        this.selectedTransientAnchor = null;
        this.selectionResizeSnapshot = null;
        this.isResizingSelection = false;
        this.glyphCanvas.updatePropertyPanel();
    }
    async onEscapeKey(e: KeyboardEvent) {
        if (!this.active) return;
        // Check if editor view is focused
        if (!isViewFocused('view-editor')) {
            return; // Don't handle Escape if editor view is not focused
        }
        // Priority -1: Exit stack preview mode if active (handled in glyph-canvas.ts)
        // This is checked before reaching here
        e.preventDefault();
        console.log(
            'Escape pressed. Component stack depth:',
            this.getComponentDepth()
        );
        await this.requestExitGlyphEditMode();
        if (!this.active) this.requestEditToolFlash('text');
    }
    restoreFocus() {
        setTimeout(() => {
            this.canvas!.focus();
        }, 0);
    }
    onSliderMouseDown() {
        if (!this.active) return;
        if (this.isDragLifecycleBusy()) return;
        this.settlePendingKeyboardPreviewBeforeAction('axis-slider');
        this.captureInterpolationBboxCenterAnchor();
        // Remember if preview was already on (from keyboard toggle)
        this.previewModeBeforeSlider = this.isPreviewMode;
        // Set interpolating flag (don't change preview mode)
        this.isInterpolating = true;
        // Leave object-model color in place until the slider actually leaves
        // this stored drawing. Mark interpolated (monochrome) only off-drawing.
        if (
            !this.isPreviewMode &&
            this.drawingData &&
            !this.findMatchingDrawingForActiveEdit()
        ) {
            this.drawingData.isInterpolated = true;
            this.glyphCanvas.render();
        }
    }
    async onSliderMouseUp() {
        console.log('[OutlineEditor] onSliderMouseUp called', {
            active: this.active,
            isPreviewMode: this.isPreviewMode,
            isInterpolating: this.isInterpolating,
            selectedDrawingId: this.selectedDrawingId
        });
        this._deferredSliderChangeAfterDragCommit = null;
        if (this.active) {
            await this.flushKeyboardPreviewIfBusy({
                includeDragCommitInFlight: true
            });
        }
        if (this.active && this.isPreviewMode) {
            // Only exit preview mode if we entered it via slider
            // If it was already on (from keyboard), keep it on
            const shouldExitPreview = !this.previewModeBeforeSlider;
            if (shouldExitPreview) this.glyphCanvas.setPreviewMode(false);
            // Check if we're on an exact drawing
            await this.autoSelectMatchingDrawing();
            // Note: Don't clear isInterpolating here - let it stay true until animation completes
            // so auto-panning continues working. It will be cleared in animationComplete handler.
            // If we landed on an exact drawing, update the saved state to this new drawing
            // so Escape will return here, not to the original drawing
            if (this.selectedDrawingId)
                await this.settleExactDrawingAfterSliderRelease();
            else if (this.drawingData && this.drawingData.isInterpolated) {
                // No exact drawing match - keep interpolated data
                // Only restore if shapes are empty/missing
                if (
                    !this.drawingData.shapes ||
                    this.drawingData.shapes.length === 0
                )
                    await DrawingDataNormalizer.restoreExactDrawing(this);
                // Keep the latest worker request alive through slider release.
            }
            this.reapplyInterpolationBboxCenterAnchor();
            // Always render to update colors after clearing isInterpolating flag
            this.glyphCanvas.render();
        } else if (this.active) {
            this.isPreviewMode = false;
            // Check if we're on an exact drawing
            console.log(
                '[OutlineEditor] About to call autoSelectMatchingDrawing from onSliderMouseUp (non-preview mode)'
            );
            await this.autoSelectMatchingDrawing();
            console.log(
                '[OutlineEditor] After autoSelectMatchingDrawing, selectedDrawingId:',
                this.selectedDrawingId
            );
            // Note: Don't clear isInterpolating here - let it stay true until animation completes
            // so auto-panning continues working. It will be cleared in animationComplete handler.
            // If we landed on an exact drawing, update the saved state to this new drawing
            // so Escape will return here, not to the original drawing
            if (this.selectedDrawingId)
                await this.settleExactDrawingAfterSliderRelease();
            // If no exact drawing match, keep showing interpolated data
            this.reapplyInterpolationBboxCenterAnchor();
            // Render with updated data and cleared flags
            this.glyphCanvas.render();
            // Restore focus to canvas
            setTimeout(() => this.canvas!.focus(), 0);
        }
        if (
            this.active &&
            !this.glyphCanvas.axesManager!.isAnimating &&
            !this.isDrawingSwitchAnimating &&
            !this.glyphCanvas.axesManager!.isLoopAnimating
        )
            this.clearInterpolationBboxCenterAnchor();
    }
    // Real-time interpolation during slider movement
    // Skip interpolation if in preview mode (HarfBuzz handles interpolation)
    onSliderChange(axisTag: string, value: number) {
        if (this.isDragLifecycleBusy()) {
            const pendingCommit = this._activeDragCommitPromise;
            if (pendingCommit) {
                const alreadyScheduled = Boolean(
                    this._deferredSliderChangeAfterDragCommit
                );
                this._deferredSliderChangeAfterDragCommit = {
                    axisTag,
                    value
                };
                if (!alreadyScheduled) {
                    void pendingCommit.finally(() => {
                        const deferred =
                            this._deferredSliderChangeAfterDragCommit;
                        this._deferredSliderChangeAfterDragCommit = null;
                        if (
                            deferred &&
                            this.active &&
                            !this.isDragLifecycleBusy()
                        ) {
                            this.onSliderChange(
                                deferred.axisTag,
                                deferred.value
                            );
                        }
                    });
                }
            }
            return;
        }
        console.log('[OutlineEditor] onSliderChange called', {
            axisTag,
            value,
            selectedDrawingId: this.selectedDrawingId,
            isInterpolating: this.isInterpolating,
            active: this.active
        });
        const matchingDrawing = this.active
            ? this.findMatchingDrawingForActiveEdit()
            : null;
        // Save current state before leaving a selected drawing (once per session).
        // Stay selected when the slider is still on that stored location.
        this.settlePendingKeyboardPreviewBeforeAction('axis-slider');
        if (this.selectedDrawingId !== null) {
            if (
                this.escapeState.save(
                    this.selectedDrawingId,
                    this.glyphCanvas.axesManager!.variationSettings
                )
            ) {
                console.log(
                    '[OutlineEditor] Saved previous state for Escape:',
                    {
                        layerId: this.selectedDrawingId,
                        settings:
                            this.glyphCanvas.axesManager!.variationSettings
                    }
                );
            }
            if (!matchingDrawing) {
                this.selectedDrawingId = null;
                console.log(
                    '[OutlineEditor] Deselected drawing, selectedDrawingId is now null'
                );
                this.updateDrawingSelection();
            }
        }
        if (
            this.active &&
            this.isInterpolating &&
            !this.isPreviewMode &&
            this.currentGlyphName
        ) {
            if (matchingDrawing) return;
            console.log(
                '[OutlineEditor] Calling interpolateCurrentGlyph from onSliderChange'
            );
            this.interpolateCurrentGlyph();
        }
    }
    animationInProgress() {
        // Interpolate during both slider dragging AND drawing switch animations
        console.log('[OutlineEditor] animationInProgress called:', {
            active: this.active,
            hasGlyphName: !!this.currentGlyphName,
            isInterpolating: this.isInterpolating,
            isDrawingSwitchAnimating: this.isDrawingSwitchAnimating
        });
        if (this.active && this.currentGlyphName) {
            if (!this.interpolationBboxCenterAnchorScreen)
                this.captureInterpolationBboxCenterAnchor();
            if (
                this.isInterpolating ||
                this.isDrawingSwitchAnimating ||
                this.glyphCanvas.axesManager?.isLoopAnimating
            ) {
                // Interpolate at current position for smooth animation
                console.log(
                    '[OutlineEditor] Calling interpolateCurrentGlyph from animationInProgress'
                );
                this.interpolateCurrentGlyph();
            }
        }
    }
    onDoubleClick(e: MouseEvent): boolean {
        console.log(
            '[OutlineEditor] Double-click detected. isGlyphEditMode:',
            this.active,
            'selectedDrawingId:',
            this.selectedDrawingId,
            'hoveredGlyphIndex:',
            this.hoveredGlyphIndex,
            'hoveredComponentIndex:',
            this.hoveredComponentIndex
        );
        // Stack preview mode: double-click enters component editing at hovered stack node.
        if (this.glyphCanvas.stackPreviewAnimator.shouldRenderStackPreview()) {
            if (this.glyphCanvas.stackPreviewAnimator.isInputBlocked())
                return true;
            const hoveredDrawingTreeIndex =
                this.glyphCanvas.stackPreviewAnimator.hoveredDrawingTreeIndex;
            if (hoveredDrawingTreeIndex === null) return true;
            const node =
                this.glyphCanvas.stackPreviewAnimator.drawingTree[
                    hoveredDrawingTreeIndex
                ];
            if (!node) return true;
            const componentPath = [...node.componentPath];
            this.glyphCanvas.stackPreviewAnimator.reverseAnimation(() => {
                void this.enterComponentEditingByPath(componentPath);
            }, componentPath);
            return true;
        }
        // If in edit mode with a component/point/anchor hovered, prioritize that over glyph switching
        if (this.active && this.drawingData && !this.isPreviewMode) {
            // Double-click on point - toggle smooth for all selected points
            if (this.hoveredPointIndex) {
                this.togglePointSmoothSelection(
                    this.selectedPoints.length > 0
                        ? this.selectedPoints
                        : [this.hoveredPointIndex]
                );
                return true; // Event handled - skip single-click
            }
            if (
                this.hoveredGuideHandle === null &&
                this.hoveredSidebearingHandle === null &&
                this.hoveredComponentIndex === null &&
                this.hoveredAnchorIndex === null
            ) {
                const segmentClick = this.resolvePathSegmentClick();
                if (segmentClick) {
                    return this.selectAllNodesInContour(
                        segmentClick.shapeIndex
                    );
                }
            }
            // Double-click on component - enter nested editing (after nodes)
            if (this.hoveredComponentIndex !== null) {
                console.log(
                    '[OutlineEditor] Entering component editing for index:',
                    this.hoveredComponentIndex
                );
                void this.enterComponentEditingFromHover(
                    this.hoveredComponentIndex,
                    e
                );
                return true;
            }
        }
        // Double-click on other glyph - switch to that glyph
        // Check this after edit mode interactions, but before checking selectedDrawingId,
        // so it works even when interpolating
        if (this.hoveredGlyphIndex >= 0) {
            console.log(
                '[OutlineEditor] Double-clicking on glyph:',
                this.hoveredGlyphIndex
            );
            this.glyphCanvas.doubleClickOnGlyph(this.hoveredGlyphIndex);
            return true; // Event handled - skip single-click
        }
        return false; // Event not handled
    }
    async onSingleClick(e: MouseEvent) {
        const releaseGen = this._pointerReleaseGeneration ?? 0;
        if (this.hasPendingKeyboardPreviewCommit())
            await this.flushPendingKeyboardPreviewCommit();
        if (this._activeDragCommitPromise) await this._activeDragCommitPromise;
        if ((this._pointerReleaseGeneration ?? 0) !== releaseGen) return;
        if (
            !this.active ||
            !this.selectedDrawingId ||
            !this.drawingData ||
            this.isPreviewMode
        )
            return;
        if (this.handlePenEditMouseDown(e)) {
            return;
        }
        if ((this.selectedPenPointIds?.size ?? 0) > 0) {
            this.selectedPenPointIds.clear();
        }
        if (this.handleAltCurveConversionGesture(e)) {
            this.syncEditToolAvailability();
            return;
        }
        if (this.handleCutToolGesture(e)) return;
        if (this.handleCommandPathGesture(e)) {
            this.syncEditToolAvailability();
            return;
        }
        const selectedGlyphIndex =
            this.glyphCanvas.textRunEditor?.selectedGlyphIndex ?? -1;
        const isHoveringOtherGlyph =
            this.hoveredGlyphIndex >= 0 &&
            this.hoveredGlyphIndex !== selectedGlyphIndex;
        const isCmdClick = this.isPlainCommandPointer(e);
        const isInsertToolClick =
            this.activeEditTool === 'insert' &&
            !e.metaKey &&
            !e.ctrlKey &&
            !e.altKey &&
            !this.altKeyPressed &&
            !e.shiftKey;
        if ((isCmdClick || isInsertToolClick) && this.hoveredAddPointPreview) {
            void this.commitHoveredAddPointPreview().then(() => {
                if (isInsertToolClick && !this.cmdKeyPressed)
                    this.finalizePendingCommandPathEdit();
                this.syncEditToolAvailability();
            });
            return;
        }
        // Sticky insert/convert/cut only perform their gestures; otherwise no-op.
        if (
            this.activeEditTool === 'insert' ||
            this.activeEditTool === 'convert' ||
            this.activeEditTool === 'cut'
        )
            return;
        if (this.hoveredResizeHandle) {
            this.beginSelectionResize(e);
            return;
        }
        if (this.hoveredPenPointHandle) {
            this.beginPenPointDrag(e);
            return;
        }
        if (
            e.altKey &&
            !e.metaKey &&
            !e.ctrlKey &&
            this.hoveredPathSegment &&
            !this.hoveredPointIndex
        ) {
            const seg = this.hoveredPathSegment;
            const currentDrawingData = this.getCurrentDrawingDataFromStack();
            const shape = currentDrawingData?.shapes?.[seg.shapeIndex] as any;
            const fs = shape?.format_specific ?? shape?.Path?.format_specific;
            const nodes = shape?.nodes || shape?.Path?.nodes;
            if (pathHasStrokeFlag(fs) && Array.isArray(nodes)) {
                const closed = Boolean(shape?.closed ?? shape?.Path?.closed);
                const { glyphX, glyphY } =
                    this.transformMouseToComponentSpace();
                const t = this.projectPointOntoIncomingSegment(
                    nodes,
                    closed,
                    seg.endNodeIndex,
                    glyphX,
                    glyphY
                );
                if (
                    this.addPenPointAtSegmentParam(
                        seg.shapeIndex,
                        seg.endNodeIndex,
                        t
                    )
                ) {
                    return;
                }
            }
        }
        this.selectedPenPoint = null;
        if (this.hoveredTransientAnchor) {
            this.selectedGuideHandle = null;
            this.selectedSidebearingHandle = null;
            this.selectedPoints = [];
            this.selectedAnchors = [];
            this.selectedComponents = [];
            this.selectedTransientAnchor = { ...this.hoveredTransientAnchor };
            this.isDraggingTransientAnchor = true;
            this._hasMoved = false;
            this._dragType = 'transient-anchor';
            this._transientDrag = { ...this.hoveredTransientAnchor };
            this.glyphCanvas.lastMouseX = e.clientX;
            this.glyphCanvas.lastMouseY = e.clientY;
            this.resetDragGestureState();
            this.glyphCanvas.render();
            return;
        }
        if (this.hoveredGuideHandle) {
            this.selectedGuideHandle = { ...this.hoveredGuideHandle };
            this.selectedPoints = [];
            this.selectedAnchors = [];
            this.selectedComponents = [];
            this.selectedSidebearingHandle = null;
            this.isDraggingGuide = true;
            this.beginPointerDragTransaction(e, {
                dragType: 'guide',
                label: 'Drag guide',
                compileChangeSource: 'mouse-drag-guide',
                compileEditType: 'guide',
                preDragDesc: this._buildGuideDesc()
            });
            return;
        }
        if (this.hoveredSidebearingHandle) {
            if (!this.hoveredSidebearingHandle.editable) {
                this.glyphCanvas.updatePropertyPanel();
                this.glyphCanvas.render();
                return;
            }
            this.selectedGuideHandle = null;
            this.selectedSidebearingHandle = {
                ...this.hoveredSidebearingHandle
            };
            this.selectedPoints = [];
            this.selectedAnchors = [];
            this.selectedComponents = [];
            this.clearPendingSidebearingBboxCenterAnchor();
            this.isDraggingSidebearing = true;
            this._metricsKeyInteractionSide = null;
            this._sidebearingPointerBaselineReady = false;
            this._pendingSidebearingBackgroundDeltaX = 0;
            const startingSidebearing = this.getCurrentDirectSidebearing(
                this.hoveredSidebearingHandle.side
            );
            this.beginPointerDragTransaction(e, {
                dragType: 'sidebearing',
                label: getSidebearingTransactionLabel(
                    this.hoveredSidebearingHandle.side
                ),
                compileChangeSource: 'mouse-drag-sidebearing',
                preDragDesc:
                    startingSidebearing === null
                        ? null
                        : formatSidebearingHistoryValue(
                              this.hoveredSidebearingHandle.side,
                              startingSidebearing
                          )
            });
            return;
        }
        // Check if clicking on an anchor (anchors take priority over points)
        if (
            this.handleIndexedSelectionPointerDown(
                e,
                this.hoveredAnchorIndex,
                this.selectedAnchors,
                () => {
                    this.selectedAnchors = [this.hoveredAnchorIndex!];
                    this.selectedPoints = [];
                    this.selectedComponents = [];
                },
                () => {
                    this.isDraggingAnchor = true;
                    this.resetLiveAnchorRefreshState();
                    this.beginPointerDragTransaction(e, {
                        dragType: 'anchor',
                        label: 'Drag anchor',
                        compileChangeSource: 'mouse-drag-anchor',
                        preDragDesc: this._buildAnchorDesc()
                    });
                }
            )
        ) {
            return; // Don't start canvas panning
        }
        // Check if clicking on a point
        if (this.hoveredPointIndex) {
            this.selectedGuideHandle = null;
            this.selectedSidebearingHandle = null;
            this.selectedTransientAnchor = null;
            const hoveredPoint = this.hoveredPointIndex;
            const existingIndex = this.selectedPoints.findIndex(
                (p) =>
                    p.contourIndex === hoveredPoint.contourIndex &&
                    p.nodeIndex === hoveredPoint.nodeIndex
            );
            const isInSelection = existingIndex >= 0;
            // Cmd+Alt: proportional curve nudge for multi-node selections or
            // non-slideable curve-adjacent on-curve nodes; slides a single
            // smooth node between two curves along the combined curve.
            if (this.isCommandAltPointer(e)) {
                if (
                    isInSelection &&
                    this.selectedPoints.length > 1 &&
                    this._captureProportionalNudgeDrag(this.selectedPoints)
                ) {
                    this.isDraggingPoint = true;
                    this._metricsKeyInteractionSide = null;
                    this._pointDragDeltaX = 0;
                    this.lastPointDragShiftKey = e.shiftKey;
                    this._pointDragPreserveHandlePositions = false;
                    this.beginPointerDragTransaction(e, {
                        dragType: 'point',
                        label: 'Nudge curve',
                        compileChangeSource: 'mouse-drag-outline',
                        preDragDesc: this._buildNodeDesc()
                    });
                    return;
                }
                if (this.canSlideSmoothPointOnCurve(hoveredPoint)) {
                    this.selectedPoints = [{ ...hoveredPoint }];
                    this.selectedAnchors = [];
                    this.selectedComponents = [];
                    this.isDraggingPoint = true;
                    this.isSlidingSmoothPointAlongCurve = true;
                    this._metricsKeyInteractionSide = null;
                    this.lastPointDragShiftKey = e.shiftKey;
                    this._pointDragPreserveHandlePositions = false;
                    this.beginPointerDragTransaction(e, {
                        dragType: 'slide-point',
                        label: 'Move point along curve',
                        compileChangeSource: 'mouse-drag-outline',
                        preDragDesc: this._buildNodeDesc()
                    });
                    return;
                }
                if (this._captureProportionalNudgeDrag([hoveredPoint])) {
                    this.selectedPoints = [{ ...hoveredPoint }];
                    this.selectedAnchors = [];
                    this.selectedComponents = [];
                    this.isDraggingPoint = true;
                    this._metricsKeyInteractionSide = null;
                    this._pointDragDeltaX = 0;
                    this.lastPointDragShiftKey = e.shiftKey;
                    this._pointDragPreserveHandlePositions = false;
                    this.beginPointerDragTransaction(e, {
                        dragType: 'point',
                        label: 'Nudge curve',
                        compileChangeSource: 'mouse-drag-outline',
                        preDragDesc: this._buildNodeDesc()
                    });
                    return;
                }
            }
            if (
                this.isPlainCommandPointer(e) &&
                this.cutPathAtNode(hoveredPoint)
            )
                return;
            const currentDrawingData = this.getCurrentDrawingDataFromStack();
            const contour = getEditableContour(
                currentDrawingData?.shapes?.[hoveredPoint.contourIndex]
            );
            const hoveredNode = contour?.nodes[hoveredPoint.nodeIndex];
            const canStartShiftOffCurveDrag =
                e.shiftKey &&
                isOffCurveNode(hoveredNode) &&
                ((this.selectedPoints.length === 0 &&
                    this.selectedAnchors.length === 0) ||
                    (isInSelection &&
                        this.selectedPoints.length === 1 &&
                        this.selectedAnchors.length === 0));
            if (e.shiftKey && !canStartShiftOffCurveDrag) {
                // Shift-click: add to or remove from selection (keep anchors selected for mixed selection)
                if (existingIndex >= 0) {
                    // Remove from selection
                    this.selectedPoints.splice(existingIndex, 1);
                } else {
                    // Add to selection
                    this.selectedPoints.push({ ...hoveredPoint });
                }
                this.glyphCanvas.updatePropertyPanel();
                this.glyphCanvas.render();
            } else {
                // Check if clicked point is already in selection
                if (!isInSelection || canStartShiftOffCurveDrag) {
                    // Regular click on unselected point: select only this point, clear anchors and components
                    this.selectedPoints = [{ ...hoveredPoint }];
                    this.selectedAnchors = []; // Clear anchor selection
                    this.selectedComponents = [];
                }
                // If already in selection, keep all selected points and anchors
                // Start dragging (all selected points and anchors)
                this.isDraggingPoint = true;
                this._metricsKeyInteractionSide = null;
                this._dragConnectionSourcePoint = this.getOpenPathEndpointRef(
                    hoveredPoint.contourIndex,
                    hoveredPoint.nodeIndex
                )
                    ? { ...hoveredPoint }
                    : null;
                this._dragStartEndpointsCoincident =
                    this._areOpenPathEndpointsCoincident(
                        this._dragConnectionSourcePoint
                    );
                this._dragSeparatedFromCoincidentEndpointPair =
                    !this._dragStartEndpointsCoincident;
                const dragStartDrawingData =
                    this.getCurrentDrawingDataFromStack();
                const dragStartContour = getEditableContour(
                    dragStartDrawingData?.shapes?.[hoveredPoint.contourIndex]
                );
                const dragStartNode =
                    dragStartContour?.nodes?.[hoveredPoint.nodeIndex];
                this._dragStartPointPosition = dragStartNode
                    ? { x: dragStartNode.x, y: dragStartNode.y }
                    : null;
                this._pointDragDeltaX = 0;
                this.lastPointDragShiftKey = e.shiftKey;
                this.altKeyPressed = e.altKey;
                this._pointDragPreserveHandlePositions = false;
                this._captureSmoothOnCurveAltDragConstraint();
                this._captureOffCurveAltDragConstraint();
                this._capturePendingAltDuplicateDrag(e);
                this.beginPointerDragTransaction(e, {
                    dragType: 'point',
                    label: 'Drag point',
                    compileChangeSource: 'mouse-drag-outline',
                    preDragDesc: this._buildNodeDesc()
                });
            }
            return; // Don't start canvas panning
        }
        if (this.handlePathSegmentSelectionClick(e)) return;
        // Components hit last: nodes, anchors, and segments sit on top of fills.
        if (
            this.handleIndexedSelectionPointerDown(
                e,
                this.hoveredComponentIndex,
                this.selectedComponents,
                () => {
                    this.selectedComponents = [this.hoveredComponentIndex!];
                    this.selectedPoints = [];
                    this.selectedAnchors = [];
                },
                () => {
                    if (this.isAutomaticComposedDrawing()) {
                        this.glyphCanvas.updatePropertyPanel();
                        this.glyphCanvas.render();
                        return;
                    }
                    this.isDraggingComponent = true;
                    this._metricsKeyInteractionSide = null;
                    this._componentDragDeltaX = 0;
                    this._capturePendingAltDuplicateDrag(e);
                    this.beginPointerDragTransaction(e, {
                        dragType: 'component',
                        label: 'Drag component',
                        compileChangeSource: 'mouse-drag-outline',
                        preDragDesc: this._buildComponentDesc()
                    });
                }
            )
        ) {
            return;
        }
        // Do not start a marquee selection when clicking empty space over
        // another glyph in the text run; active-glyph handles/points/anchors/
        // segments/components above still take priority when overlapping.
        if (isHoveringOtherGlyph) return;
        this.beginMarqueeSelection(e);
    }
    private handleIndexedSelectionPointerDown(
        e: MouseEvent,
        hoveredIndex: number | null,
        selectedIndices: number[],
        selectSole: () => void,
        startDrag: () => void
    ): boolean {
        if (hoveredIndex === null) return false;
        this.selectedGuideHandle = null;
        this.selectedSidebearingHandle = null;
        this.selectedTransientAnchor = null;
        if (e.shiftKey) {
            const existingIndex = selectedIndices.indexOf(hoveredIndex);
            if (existingIndex >= 0) selectedIndices.splice(existingIndex, 1);
            else selectedIndices.push(hoveredIndex);
            this.glyphCanvas.updatePropertyPanel();
            this.glyphCanvas.render();
        } else {
            if (!selectedIndices.includes(hoveredIndex)) selectSole();
            startDrag();
        }
        return true;
    }
    private async settleExactDrawingAfterSliderRelease(): Promise<void> {
        if (!this.selectedDrawingId) return;
        this.escapeState.sync(
            this.selectedDrawingId,
            this.glyphCanvas.axesManager!.variationSettings
        );
        console.log('Updated previous state to new drawing:', {
            layerId: this.selectedDrawingId,
            settings: this.glyphCanvas.axesManager!.variationSettings
        });
        await this.fetchDrawingData(true);
        this.clearQueuedInterpolationRequest();
        fontInterpolation.resetRequestTracking();
        this.isInterpolating = false;
    }
    private beginPointerDragTransaction(
        e: MouseEvent,
        options: {
            dragType: NonNullable<OutlineEditor['_dragType']>;
            label: string;
            compileChangeSource: string;
            compileEditType?: 'guide' | null;
            preDragDesc: string | null;
        }
    ): void {
        if (this._hasOpenDragTransaction) this.abortActiveDragTransaction();
        this._dragTransactionGeneration =
            (this._dragTransactionGeneration ?? 0) + 1;
        this._hasMoved = false;
        this._dragType = options.dragType;
        this._preDragDesc = options.preDragDesc;
        window.patchSyncEngine?.beginTransaction(options.label, null, {
            compileChangeSource: options.compileChangeSource,
            compileEditType: options.compileEditType ?? null
        });
        this._hasOpenDragTransaction = !!window.patchSyncEngine;
        this.glyphCanvas.lastMouseX = e.clientX;
        this.glyphCanvas.lastMouseY = e.clientY;
        this.lastGlyphX = null;
        this.lastGlyphY = null;
        this.glyphCanvas.updatePropertyPanel();
        this.glyphCanvas.render();
    }
    private async ensureDrawingSelectedForEditing(): Promise<boolean> {
        if (this.selectedDrawingId) return true;
        if (this.active && !!this.drawingData) return true;
        await this.autoSelectMatchingDrawing();
        if (this.selectedDrawingId) return true;
        const sortedDrawings = this.glyphCanvas.getSortedDrawings();
        if (sortedDrawings.length === 0) return false;
        const fallbackDrawing = this.getFullDrawingData(sortedDrawings[0].id);
        if (!fallbackDrawing) return false;
        await this.selectDrawing(fallbackDrawing);
        return !!this.selectedDrawingId;
    }
    private async enterComponentEditingFromHover(
        componentIndex: number,
        e: MouseEvent | null
    ): Promise<void> {
        const hasDrawing = await this.ensureDrawingSelectedForEditing();
        if (!hasDrawing) {
            console.warn(
                '[OutlineEditor] Cannot enter component editing: no selectable drawing available'
            );
            return;
        }
        this.selectedComponents = [];
        await this.enterComponentEditing(componentIndex, false, e);
    }
    private async enterComponentEditingByPath(
        componentPath: number[]
    ): Promise<void> {
        const hasDrawing = await this.ensureDrawingSelectedForEditing();
        if (!hasDrawing) {
            console.warn(
                '[OutlineEditor] Cannot enter component editing path: no selectable drawing available'
            );
            return;
        }
        if (componentPath.length === 0) {
            await this.exitAllComponentEditing();
            this.clearAllSelections();
            this.currentGlyphName = this.glyphCanvas.getCurrentGlyphName();
            this.glyphCanvas.updateComponentBreadcrumb();
            await this.glyphCanvas.updatePropertiesUI();
            this.glyphCanvas.render();
            return;
        }
        await this.exitAllComponentEditing();
        this.selectedComponents = [];
        for (let i = 0; i < componentPath.length; i++) {
            const depthBefore = this.getComponentDepth();
            const skipUIUpdate = i < componentPath.length - 1;
            await this.enterComponentEditing(
                componentPath[i],
                skipUIUpdate,
                null
            );
            // Abort if path navigation failed at this depth.
            if (this.getComponentDepth() === depthBefore) {
                console.warn(
                    '[OutlineEditor] Failed to enter component path at depth',
                    i,
                    'componentIndex:',
                    componentPath[i]
                );
                break;
            }
        }
    }
    /**
     * Collect on-curve node positions as snap candidates.
     *
     * Returns positions in **active-glyph-local** coordinates:
     * - Nodes from the active glyph's current edited drawing (all, or minus dragged when excludeDraggedPoints=true)
     * - Nodes from the directly adjacent left/right glyphs in the text run (offset to active-glyph space)
     *
     * @param excludeDraggedPoints - when true, skip the currently-selected (dragged) nodes
     */
    private _collectOnCurveCandidatesFromShapes(
        shapes: Babelfont.Shape[] | undefined,
        source: SnapCandidate['source'],
        parentTransform: Transform = [1, 0, 0, 1, 0, 0],
        stationId: string | null | undefined = null,
        fontModel: any = (window as any).currentFontModel
    ): SnapCandidate[] {
        fontModel = fontModel || fontManager.currentFont?.fontModel;
        if (!shapes?.length) return [];
        const candidates: SnapCandidate[] = [];
        for (const shape of shapes) {
            const componentData = getComponentShapeData(shape);
            if (
                componentData &&
                typeof componentData === 'object' &&
                'reference' in componentData
            ) {
                const combinedTransform = multiplyAffineTransforms(
                    parentTransform,
                    normalizeAffineTransform(componentData.transform)
                );
                let componentShapes = componentData.layerData?.shapes;
                if (!componentShapes && fontModel && componentData.reference) {
                    const componentGlyph = fontModel.findGlyph(
                        componentData.reference
                    );
                    if (componentGlyph?.drawings?.length) {
                        const componentDrawing =
                            (stationId && componentGlyph.findDrawingByStationId
                                ? componentGlyph.findDrawingByStationId(
                                      stationId
                                  )
                                : undefined) ||
                            (stationId
                                ? componentGlyph.drawings.find(
                                      (candidate: any) =>
                                          candidate.station?.master ===
                                          stationId
                                  )
                                : undefined) ||
                            componentGlyph.drawings[0];
                        componentShapes = componentDrawing?.shapes;
                    }
                }
                candidates.push(
                    ...this._collectOnCurveCandidatesFromShapes(
                        componentShapes,
                        source,
                        combinedTransform,
                        stationId,
                        fontModel
                    )
                );
                continue;
            }
            const contour = getEditableContour(shape);
            if (!contour) continue;
            for (const node of contour.nodes) {
                if (!isOnCurveNode(node)) continue;
                const point = transformPointWithAffine(
                    parentTransform,
                    node.x,
                    node.y
                );
                candidates.push({ x: point.x, y: point.y, source });
            }
        }
        return candidates;
    }
    private _beginAdjacentSnapInterpolationSession(): void {
        this._adjacentSnapInterpolationSessionId += 1;
        this._adjacentSnapInterpolatedDrawingCache.clear();
        this._pendingAdjacentSnapInterpolatedDrawingRequests.clear();
    }
    private _serializeAdjacentSnapUserspaceLocation(
        location: UserspaceLocation
    ): string {
        const keys = Object.keys(location).sort();
        const normalized: Record<string, number> = {};
        for (const key of keys) normalized[key] = Number(location[key]);
        return JSON.stringify(normalized);
    }
    private _makeAdjacentSnapInterpolationCacheKey(
        glyphName: string,
        location: UserspaceLocation
    ): string {
        return `${glyphName}|${this._serializeAdjacentSnapUserspaceLocation(location)}`;
    }
    private _getEffectiveDesignLocationForDrawingMatch(
        drawing: any,
        stations: Babelfont.Master[]
    ): DesignspaceLocation | undefined {
        const hasDrawingLocation =
            !!drawing?.location && Object.keys(drawing.location).length > 0;
        if (hasDrawingLocation) return drawing.location;
        const stationId =
            drawing?.station?.master || (drawing as any)?._station;
        if (!stationId) return undefined;
        return stations.find((candidate) => candidate.id === stationId)
            ?.location;
    }
    private _logDrawingMatchDiagnostics(
        glyphName: string,
        userspaceLocation: UserspaceLocation,
        currentDesignspaceLocation: DesignspaceLocation,
        drawings: any[],
        stations: Babelfont.Master[],
        axisTags: string[],
        options?: {
            excludeDrawingId?: string | null;
            excludeGlyphName?: string | null;
        },
        selectedDrawing?: any | null
    ): void {
        const shouldExcludeCurrentGlyphDrawing =
            !options?.excludeGlyphName ||
            glyphName === options.excludeGlyphName;
        const candidateSummary = drawings.map((drawing: any) => {
            const effectiveDesignLocation =
                this._getEffectiveDesignLocationForDrawingMatch(
                    drawing,
                    stations
                );
            const hasDrawingLocation =
                !!drawing?.location && Object.keys(drawing.location).length > 0;
            const stationId =
                drawing?.station?.master || (drawing as any)?._station;
            return {
                id: drawing?.id || null,
                name: drawing?.name || null,
                stationType: drawing?.station?.type || null,
                masterId: stationId,
                hasLayerLocation: hasDrawingLocation,
                drawingLocation: drawing?.location || null,
                effectiveDesignLocation: effectiveDesignLocation || null,
                matches: designspaceLocationsMatch(
                    effectiveDesignLocation,
                    currentDesignspaceLocation,
                    axisTags,
                    DRAWING_LOCATION_MATCH_EPSILON
                ),
                excluded: !!(
                    shouldExcludeCurrentGlyphDrawing &&
                    options?.excludeDrawingId &&
                    drawing?.id === options.excludeDrawingId
                )
            };
        });
        console.log('[OutlineEditor] Root drawing match diagnostics', {
            glyphName,
            stack: this.glyphStack,
            selectedDrawingId: this.selectedDrawingId,
            clickedDrawingId: selectedDrawing?.id || null,
            excludeDrawingId: options?.excludeDrawingId || null,
            excludeGlyphName: options?.excludeGlyphName || null,
            userspaceLocation,
            currentDesignspaceLocation,
            candidateSummary
        });
    }
    private _getCurrentAdjacentSnapUserspaceLocation(): UserspaceLocation | null {
        const rootGlyphName =
            this.parseGlyphStack()[0]?.glyphName ||
            this.glyphCanvas.getCurrentGlyphName();
        if (this.selectedDrawingId && rootGlyphName) {
            const drawingLocation = this.getUserspaceLocationForDrawing(
                this.selectedDrawingId,
                rootGlyphName
            );
            if (drawingLocation) return drawingLocation;
        }
        const textRunLocation =
            this.glyphCanvas.textRunEditor?.getCurrentVariationLocationSnapshot?.();
        return textRunLocation && Object.keys(textRunLocation).length >= 0
            ? textRunLocation
            : null;
    }
    private _findMatchingDrawingForGlyphAtUserspaceLocation(
        glyphName: string,
        userspaceLocation: UserspaceLocation,
        options?: {
            excludeDrawingId?: string | null;
            excludeGlyphName?: string | null;
            allowedDrawingIds?: string[];
        }
    ): any | null {
        const fontModel = fontManager.currentFont?.fontModel;
        if (!fontModel) return null;
        if (
            typeof fontModel.glyphCount === 'number' &&
            fontModel.glyphCount === 0
        )
            return null;
        const glyph =
            typeof fontModel.findGlyph === 'function'
                ? fontModel.findGlyph(glyphName)
                : fontModel.glyphs?.find(
                      (candidate: any) => candidate.name === glyphName
                  );
        if (!glyph?.drawings?.length) return null;
        const stations: Babelfont.Master[] = (fontModel.stations || []) as any;
        if (!stations.length) return null;
        const currentDesignspaceLocation = userspaceToDesignspace(
            userspaceLocation,
            fontModel.axes || []
        );
        const axisTags = (fontModel.axes || []).map((axis) => axis.tag);
        const shouldExcludeCurrentGlyphDrawing =
            !options?.excludeGlyphName ||
            glyphName === options.excludeGlyphName;
        const shouldLogDiagnostics =
            this.isEditingComponent() &&
            glyphName ===
                (this.parseGlyphStack()[0]?.glyphName ||
                    this.glyphCanvas.getCurrentGlyphName()) &&
            !!options?.excludeDrawingId;
        if (shouldLogDiagnostics) {
            this._logDrawingMatchDiagnostics(
                glyphName,
                userspaceLocation,
                currentDesignspaceLocation,
                glyph.drawings,
                stations,
                axisTags,
                options,
                this.resolveDrawingModel(this.selectedDrawingId)
            );
        }
        const candidateDrawings = options?.allowedDrawingIds
            ? glyph.featureVariations
                  .flatMap((featureVariation: any) => featureVariation.drawings)
                  .filter((drawing: any) =>
                      options.allowedDrawingIds!.includes(drawing.id)
                  )
            : glyph.drawings;
        const matchingDrawings = candidateDrawings.filter((drawing: any) => {
            if (
                options?.allowedDrawingIds &&
                !options.allowedDrawingIds.includes(drawing.id)
            )
                return false;
            if (
                shouldExcludeCurrentGlyphDrawing &&
                options?.excludeDrawingId &&
                drawing.id === options.excludeDrawingId
            )
                return false;
            const effectiveDesignLocation =
                this._getEffectiveDesignLocationForDrawingMatch(
                    drawing,
                    stations
                );
            return designspaceLocationsMatch(
                effectiveDesignLocation,
                currentDesignspaceLocation,
                axisTags,
                DRAWING_LOCATION_MATCH_EPSILON
            );
        });
        if (!matchingDrawings.length) return null;
        matchingDrawings.sort((left: any, right: any) => {
            const leftPriority = getDrawingStationMatchPriority(left);
            const rightPriority = getDrawingStationMatchPriority(right);
            if (leftPriority !== rightPriority)
                return leftPriority - rightPriority;
            return String(left.id || '').localeCompare(String(right.id || ''));
        });
        const bestMatch = matchingDrawings[0] || null;
        if (!bestMatch) return null;
        return bestMatch;
    }
    private _requestAdjacentSnapInterpolatedDrawing(
        glyphName: string,
        userspaceLocation: UserspaceLocation
    ): void {
        const fontCompilation = (window as any).fontCompilation;
        if (!fontCompilation?.sendMessage) return;
        const cacheKey = this._makeAdjacentSnapInterpolationCacheKey(
            glyphName,
            userspaceLocation
        );
        if (
            this._adjacentSnapInterpolatedDrawingCache.has(cacheKey) ||
            this._pendingAdjacentSnapInterpolatedDrawingRequests.has(cacheKey)
        )
            return;
        const sessionId = this._adjacentSnapInterpolationSessionId;
        this._pendingAdjacentSnapInterpolatedDrawingRequests.add(cacheKey);
        void fontCompilation
            .sendMessage({
                type: 'getGlyphOutlines',
                glyphNames: [glyphName],
                location: userspaceLocation,
                flattenComponents: true
            })
            .then((response: any) => {
                if (sessionId !== this._adjacentSnapInterpolationSessionId)
                    return;
                if (response?.error) {
                    console.warn(
                        '[OutlineEditor] Failed to fetch adjacent snap outlines:',
                        response.error
                    );
                    this._setAdjacentSnapInterpolatedDrawingCache(
                        cacheKey,
                        null
                    );
                    return;
                }
                const outlines = JSON.parse(response?.outlinesJson || '[]');
                const outline = outlines.find(
                    (candidate: any) => candidate?.name === glyphName
                );
                if (!outline) {
                    this._setAdjacentSnapInterpolatedDrawingCache(
                        cacheKey,
                        null
                    );
                    return;
                }
                const normalizedDrawing = DrawingDataNormalizer.normalize(
                    {
                        width: outline.width ?? 0,
                        shapes: outline.shapes || []
                    },
                    true
                );
                this._setAdjacentSnapInterpolatedDrawingCache(
                    cacheKey,
                    normalizedDrawing
                );
            })
            .catch((error: any) => {
                if (sessionId !== this._adjacentSnapInterpolationSessionId)
                    return;
                console.warn(
                    '[OutlineEditor] Adjacent snap outline request failed:',
                    error
                );
                this._setAdjacentSnapInterpolatedDrawingCache(cacheKey, null);
            })
            .finally(() => {
                if (sessionId !== this._adjacentSnapInterpolationSessionId)
                    return;
                this._pendingAdjacentSnapInterpolatedDrawingRequests.delete(
                    cacheKey
                );
                if (this.usesSharedSnapDrag() && this._snapDragStartNodePos) {
                    this._rebuildSnapCandidateCache();
                    this.glyphCanvas.render();
                }
            });
    }
    private _resolveAdjacentSnapLayerData(
        glyphName: string,
        stationId: string | null | undefined,
        fontModel: any
    ): Babelfont.Layer | null {
        const userspaceLocation =
            this._getCurrentAdjacentSnapUserspaceLocation();
        if (userspaceLocation) {
            const matchingDrawing =
                this._findMatchingDrawingForGlyphAtUserspaceLocation(
                    glyphName,
                    userspaceLocation
                );
            if (matchingDrawing?.id) {
                const exactDrawingData = this.buildExactDrawingDataFromModel(
                    glyphName,
                    matchingDrawing.id
                );
                if (exactDrawingData) return exactDrawingData;
            }
            const cacheKey = this._makeAdjacentSnapInterpolationCacheKey(
                glyphName,
                userspaceLocation
            );
            if (this._adjacentSnapInterpolatedDrawingCache.has(cacheKey)) {
                return (
                    this._adjacentSnapInterpolatedDrawingCache.get(cacheKey) ||
                    null
                );
            }
            this._requestAdjacentSnapInterpolatedDrawing(
                glyphName,
                userspaceLocation
            );
            return null;
        }
        const glyphWrapper = glyphName ? fontModel?.findGlyph(glyphName) : null;
        if (!glyphWrapper?.drawings?.length) return null;
        const drawing =
            (stationId && glyphWrapper.findDrawingByStationId
                ? glyphWrapper.findDrawingByStationId(stationId)
                : undefined) ||
            (stationId
                ? glyphWrapper.drawings.find(
                      (candidate: any) =>
                          candidate.station?.master === stationId
                  )
                : undefined) ||
            glyphWrapper.drawings[0];
        if (drawing?.id)
            return this.buildExactDrawingDataFromModel(glyphName, drawing.id);
        return null;
    }
    private _getBufferedAdjacentSnapCandidates(
        glyphIndex: number,
        source: 'left' | 'right',
        activeWorldX: number,
        activeWorldY: number,
        stationId: string | null | undefined
    ): SnapCandidate[] {
        const tre = this.glyphCanvas.textRunEditor;
        if (!tre || glyphIndex < 0 || glyphIndex >= tre.shapedGlyphs.length)
            return [];
        const glyphPosition = tre._getGlyphPosition(glyphIndex);
        const offsetX =
            glyphPosition.xPosition + glyphPosition.xOffset - activeWorldX;
        const offsetY = glyphPosition.yOffset - activeWorldY;
        const shapedGlyph = tre.shapedGlyphs[glyphIndex];
        const fontModel =
            fontManager.currentFont?.fontModel ||
            (window as any).currentFontModel;
        const explicitGlyphName = shapedGlyph.explicitGlyphName;
        if (explicitGlyphName && shapedGlyph.g === 0) {
            const explicitOutline =
                tre.getCachedExplicitGlyphOutline(explicitGlyphName);
            if (explicitOutline?.shapes?.length) {
                return this._collectOnCurveCandidatesFromShapes(
                    explicitOutline.shapes as Babelfont.Shape[],
                    source,
                    [1, 0, 0, 1, offsetX, offsetY],
                    stationId,
                    fontModel
                );
            }
        }
        const glyphName =
            explicitGlyphName || tre.glyphNameBuffer[glyphIndex] || null;
        if (!glyphName) return [];
        const drawing = this._resolveAdjacentSnapLayerData(
            glyphName,
            stationId,
            fontModel
        );
        if (!drawing?.shapes?.length) return [];
        return this._collectOnCurveCandidatesFromShapes(
            drawing?.shapes,
            source,
            [1, 0, 0, 1, offsetX, offsetY],
            stationId,
            fontModel
        );
    }
    collectDebugSnapCandidates(): SnapCandidate[] {
        // Show only during active point/anchor drag; use cached data only.
        if (!this.usesSharedSnapDrag() || !this._snapCandidateCache) return [];
        // Filter out active-glyph nodes: they are identical to the visible
        // node handles already drawn by the outline editor.
        return this._snapCandidateCache.debugCandidates
            .filter((c) => c.source !== 'active')
            .map((candidate) =>
                this._neighborCandidateInEditedSpace(candidate)
            );
    }
    private _isDraggingOpenPathEndpoint(): boolean {
        if (!this.isDraggingPoint || this.selectedPoints.length < 1)
            return false;
        const source =
            this._dragConnectionSourcePoint ||
            (this.selectedPoints.length === 1 ? this.selectedPoints[0] : null);
        if (!source) return false;
        return !!this.getOpenPathEndpointRef(
            source.contourIndex,
            source.nodeIndex
        );
    }
    private _shouldShowCloseTargetMarkers(): boolean {
        return this.isPenDrawArmed() || this._isDraggingOpenPathEndpoint();
    }
    private _collectOpenContourCloseTargets(): CloseTargetMarker[] {
        if (!this._shouldShowCloseTargetMarkers()) return [];
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData?.shapes) return [];
        const session = this.getCommandPathPreviewSeed();
        const drawingTip = this.getCommandPathPreviewEndpointPoint();
        const hovered = this.hoveredPointIndex;
        const draggedKeys = this._isDraggingOpenPathEndpoint()
            ? new Set(
                  (this._dragConnectionSourcePoint
                      ? [this._dragConnectionSourcePoint]
                      : this.selectedPoints
                  ).map((point) => `${point.contourIndex}:${point.nodeIndex}`)
              )
            : new Set<string>();
        const targets: CloseTargetMarker[] = [];
        currentDrawingData.shapes.forEach((shape, contourIndex) => {
            const contour = getEditableContour(shape);
            if (!contour || contour.closed || contour.nodes.length < 1) return;
            const endIndexes = new Set<number>([0, contour.nodes.length - 1]);
            for (const nodeIndex of endIndexes) {
                if (
                    drawingTip &&
                    drawingTip.contourIndex === contourIndex &&
                    drawingTip.nodeIndex === nodeIndex
                )
                    continue;
                if (draggedKeys.has(`${contourIndex}:${nodeIndex}`)) continue;
                const node = contour.nodes[nodeIndex];
                if (!node || !isOnCurveNode(node)) continue;
                const isDrawingStart =
                    !!session && session.shapeIndex === contourIndex;
                const active =
                    hovered?.contourIndex === contourIndex &&
                    hovered?.nodeIndex === nodeIndex;
                targets.push({
                    x: node.x,
                    y: node.y,
                    contourIndex,
                    nodeIndex,
                    role: isDrawingStart ? 'drawing-start' : 'other-end',
                    active
                });
            }
        });
        return targets;
    }
    private _findCloseTargetSnap(
        naturalX: number,
        naturalY: number
    ): CloseTargetMarker | null {
        const targets = this._collectOpenContourCloseTargets();
        if (targets.length === 0) return null;
        const hovered = this.hoveredPointIndex;
        if (hovered) {
            const hoveredTarget = targets.find(
                (target) =>
                    target.contourIndex === hovered.contourIndex &&
                    target.nodeIndex === hovered.nodeIndex
            );
            if (hoveredTarget) return hoveredTarget;
        }
        const scale = this.glyphCanvas.viewportManager?.scale || 1;
        const snapDist = APP_SETTINGS.OUTLINE_EDITOR.SNAP_DISTANCE_PX / scale;
        let best: CloseTargetMarker | null = null;
        let bestDist = Number.POSITIVE_INFINITY;
        for (const target of targets) {
            const dist = Math.hypot(naturalX - target.x, naturalY - target.y);
            if (dist > snapDist || dist >= bestDist) continue;
            best = target;
            bestDist = dist;
        }
        return best;
    }
    private _applyCloseTargetSnap(
        naturalX: number,
        naturalY: number,
        resolved: {
            snappedX: number;
            snappedY: number;
            xSource: SnapCandidate | null;
            ySource: SnapCandidate | null;
        }
    ): {
        snappedX: number;
        snappedY: number;
        xSource: SnapCandidate | null;
        ySource: SnapCandidate | null;
    } {
        const closeTarget = this._findCloseTargetSnap(naturalX, naturalY);
        if (!closeTarget) return resolved;
        const source: SnapCandidate = {
            x: closeTarget.x,
            y: closeTarget.y,
            source: closeTarget.role === 'drawing-start' ? 'origin' : 'active',
            allowAxisSnap: false
        };
        return {
            snappedX: closeTarget.x,
            snappedY: closeTarget.y,
            xSource: source,
            ySource: source
        };
    }
    private _withCloseTargetActivity(
        targets: CloseTargetMarker[],
        snapTarget: ActiveSnapTarget | null
    ): CloseTargetMarker[] {
        const marked = !snapTarget
            ? targets
            : targets.map((target) => {
                  if (
                      target.x === snapTarget.snappedX &&
                      target.y === snapTarget.snappedY
                  )
                      return { ...target, active: true };
                  return target;
              });
        return marked.filter(
            (target) => target.role !== 'drawing-start' || target.active
        );
    }
    private _buildSnapCandidateCache(
        anchor: {
            x: number;
            y: number;
        },
        includeOriginCandidate: boolean = true,
        originCandidatePosition?: {
            x: number;
            y: number;
        },
        originAllowsAxisSnap: boolean = true
    ): SnapCandidateCache {
        const distFn = (c: SnapCandidate) =>
            Math.hypot(c.x - anchor.x, c.y - anchor.y);
        const sortByDist = (arr: SnapCandidate[]) =>
            arr.sort((a, b) => distFn(a) - distFn(b));
        const includeGeneralSnapCandidates = isNodeSnappingEnabled();
        const drawingTip = this.getCommandPathPreviewEndpointPoint();
        // Origin: always first so snapping back to start is never blocked.
        const originCandidate: SnapCandidate = {
            x: originCandidatePosition?.x ?? anchor.x,
            y: originCandidatePosition?.y ?? anchor.y,
            source: 'origin',
            allowAxisSnap: originAllowsAxisSnap
        };
        // Active glyph on-curve nodes (split into dragged vs non-dragged)
        const draggedKeys =
            this.isDraggingPoint || this.isDraggingAnchor
                ? new Set(
                      this.selectedPoints.map(
                          (p) => `${p.contourIndex}:${p.nodeIndex}`
                      )
                  )
                : new Set<string>();
        const activeNonDragged: SnapCandidate[] = [];
        const activeDragged: SnapCandidate[] = [];
        const activeDrawingData = this.getCurrentDrawingDataFromStack();
        if (includeGeneralSnapCandidates && activeDrawingData) {
            if (activeDrawingData.shapes) {
                activeDrawingData.shapes.forEach((shape, ci) => {
                    const contour = getEditableContour(shape);
                    if (!contour) return;
                    contour.nodes.forEach((node, ni) => {
                        if (!isOnCurveNode(node)) return;
                        if (
                            drawingTip &&
                            drawingTip.contourIndex === ci &&
                            drawingTip.nodeIndex === ni
                        )
                            return;
                        const c: SnapCandidate = {
                            x: node.x,
                            y: node.y,
                            source: 'active'
                        };
                        if (draggedKeys.has(`${ci}:${ni}`))
                            activeDragged.push(c);
                        else activeNonDragged.push(c);
                    });
                });
            }
            const draggedAnchorIndices = this.isDraggingAnchor
                ? new Set(this.selectedAnchors)
                : null;
            (activeDrawingData.anchors || []).forEach(
                (anchor: { x?: number; y?: number }, index: number) => {
                    const x = anchor?.x;
                    const y = anchor?.y;
                    if (
                        typeof x !== 'number' ||
                        typeof y !== 'number' ||
                        !Number.isFinite(x) ||
                        !Number.isFinite(y)
                    )
                        return;
                    const candidate: SnapCandidate = {
                        x,
                        y,
                        source: 'active'
                    };
                    if (draggedAnchorIndices?.has(index))
                        activeDragged.push(candidate);
                    else activeNonDragged.push(candidate);
                }
            );
            for (const anchor of this._transientAnchors) {
                if (
                    this._transientDrag &&
                    anchor.pluginId === this._transientDrag.pluginId &&
                    anchor.name === this._transientDrag.name
                )
                    continue;
                if (!Number.isFinite(anchor.x) || !Number.isFinite(anchor.y))
                    continue;
                activeNonDragged.push({
                    x: anchor.x,
                    y: anchor.y,
                    source: 'active'
                });
            }
        }
        const pairedCandidates: SnapCandidate[] = [];
        const leftCandidates: SnapCandidate[] = [];
        const rightCandidates: SnapCandidate[] = [];
        if (includeGeneralSnapCandidates) {
            if (this.isPairedDrawingVisible()) {
                for (const path of this.getPairedDrawingGhostPaths()) {
                    for (const node of path.nodes) {
                        if (isOnCurveNode(node)) {
                            pairedCandidates.push({
                                x: node.x,
                                y: node.y,
                                source: 'paired'
                            });
                        }
                    }
                }
            }
            const tre = this.glyphCanvas.textRunEditor;
            const fontModel =
                fontManager.currentFont?.fontModel ||
                (window as any).currentFontModel;
            if (tre && tre.selectedGlyphIndex >= 0 && fontModel) {
                const idx = tre.selectedGlyphIndex;
                const stationId =
                    this.getCurrentDrawingModel()?.station?.master ||
                    tre.selectedStationId ||
                    fontModel.stations?.[0]?.id;
                const activePos = tre._getGlyphPosition(idx);
                const wx = activePos.xPosition + activePos.xOffset;
                const wy = activePos.yOffset;
                for (const adjIdx of [idx - 1, idx + 1]) {
                    if (adjIdx < 0 || adjIdx >= tre.shapedGlyphs.length)
                        continue;
                    const bucket =
                        adjIdx < idx ? leftCandidates : rightCandidates;
                    bucket.push(
                        ...this._getBufferedAdjacentSnapCandidates(
                            adjIdx,
                            adjIdx < idx ? 'left' : 'right',
                            wx,
                            wy,
                            stationId
                        )
                    );
                }
            }
        }
        const includeOrigin =
            includeGeneralSnapCandidates && includeOriginCandidate;
        const activeOnlyDragCandidates = includeOrigin
            ? [originCandidate, ...activeNonDragged]
            : [...activeNonDragged];
        const allDragCandidates = includeOrigin
            ? [
                  originCandidate,
                  ...activeNonDragged,
                  ...pairedCandidates,
                  ...leftCandidates,
                  ...rightCandidates
              ]
            : [
                  ...activeNonDragged,
                  ...pairedCandidates,
                  ...leftCandidates,
                  ...rightCandidates
              ];
        // Debug includes ALL active nodes (including dragged ones) + neighbors
        const debugCandidates = includeOrigin
            ? [
                  originCandidate,
                  ...activeNonDragged,
                  ...activeDragged,
                  ...pairedCandidates,
                  ...leftCandidates,
                  ...rightCandidates
              ]
            : [
                  ...activeNonDragged,
                  ...activeDragged,
                  ...pairedCandidates,
                  ...leftCandidates,
                  ...rightCandidates
              ];
        sortByDist(activeOnlyDragCandidates);
        sortByDist(allDragCandidates);
        sortByDist(debugCandidates);
        const scale = this.glyphCanvas.viewportManager?.scale || 1;
        const snapDistFontUnits =
            APP_SETTINGS.OUTLINE_EDITOR.SNAP_DISTANCE_PX / scale;
        const width = activeDrawingData?.width;
        const edgeXValues = !includeGeneralSnapCandidates
            ? []
            : typeof width === 'number' && Number.isFinite(width)
              ? Array.from(
                    new Set(
                        [0, Math.round(width)].filter((value) =>
                            Number.isFinite(value)
                        )
                    )
                )
              : [0];
        const metricsYValues = includeGeneralSnapCandidates
            ? getSnappableVerticalMetricValues(
                  this.renderVerticalMetrics,
                  isShowAllMetricsEnabled()
              )
            : [];
        return {
            activeOnlyDragCandidates,
            allDragCandidates,
            debugCandidates,
            snapDistFontUnits,
            edgeXValues,
            metricsYValues
        };
    }
    private _rebuildSnapCandidateCache(): void {
        if (!this._snapDragStartNodePos) {
            this._snapCandidateCache = null;
            return;
        }
        this._snapCandidateCache = this._buildSnapCandidateCache(
            this._snapDragStartNodePos
        );
    }
    /**
     * Shift all snap candidate X coordinates (except left-neighbor candidates)
     * by deltaX. Called after a keyed-LSB compensation shifts active-glyph
     * geometry and advances the right neighbor's world position, so that
     * cached snap candidates stay visually aligned with the geometry.
     */
    private _shiftSnapCandidateCacheX(
        deltaX: number,
        onlySource?: SnapCandidate['source']
    ): void {
        if (!this._snapCandidateCache) return;
        // debugCandidates is the union of all three candidate arrays.
        // Candidates are shared by reference across arrays, so iterating only
        // debugCandidates shifts each unique object exactly once.
        for (const c of this._snapCandidateCache.debugCandidates) {
            if (
                onlySource !== undefined
                    ? c.source === onlySource
                    : c.source !== 'left'
            )
                c.x += deltaX;
        }
    }
    private _getAdjacentSnapCandidateWidthDeltas(
        glyphAdvances: Record<string, number>
    ): Partial<Record<'left' | 'right', number>> {
        const textRunEditor = this.glyphCanvas.textRunEditor;
        if (
            !textRunEditor ||
            !Array.isArray(textRunEditor.shapedGlyphs) ||
            textRunEditor.selectedGlyphIndex < 0
        )
            return {};
        const deltas: Partial<Record<'left' | 'right', number>> = {};
        const selectedGlyphIndex = textRunEditor.selectedGlyphIndex;
        const resolveGlyphName = (glyphIndex: number): string | null => {
            const shapedGlyph = textRunEditor.shapedGlyphs[glyphIndex];
            return (
                shapedGlyph?.explicitGlyphName ||
                textRunEditor.glyphNameBuffer?.[glyphIndex] ||
                null
            );
        };
        for (const [source, glyphIndex] of [
            ['left', selectedGlyphIndex - 1],
            ['right', selectedGlyphIndex + 1]
        ] as const) {
            if (
                glyphIndex < 0 ||
                glyphIndex >= textRunEditor.shapedGlyphs.length
            )
                continue;
            const glyphName = resolveGlyphName(glyphIndex);
            if (!glyphName || !(glyphName in glyphAdvances)) continue;
            const previousAdvance = Number(
                textRunEditor.shapedGlyphs[glyphIndex]?.ax
            );
            const nextAdvance = Number(glyphAdvances[glyphName]);
            if (
                !Number.isFinite(previousAdvance) ||
                !Number.isFinite(nextAdvance)
            )
                continue;
            const delta = nextAdvance - previousAdvance;
            if (Math.abs(delta) > 0.01) deltas[source] = delta;
        }
        return deltas;
    }
    /**
     * Return the position of the first selected point from the current live
     * drawing data, or null if none is available.
     */
    private _getPrimaryDragNodePos(): { x: number; y: number } | null {
        if (this.isDraggingTransientAnchor && this._transientDrag)
            return { x: this._transientDrag.x, y: this._transientDrag.y };
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData) return null;
        if (this.isDraggingAnchor) {
            const anchor =
                currentDrawingData.anchors?.[this.selectedAnchors[0]];
            if (anchor) return { x: anchor.x, y: anchor.y };
        }
        if (!currentDrawingData.shapes) return null;
        if (this._dragConnectionSourcePoint) {
            const contour = getEditableContour(
                currentDrawingData.shapes[
                    this._dragConnectionSourcePoint.contourIndex
                ]
            );
            const node =
                contour?.nodes?.[this._dragConnectionSourcePoint.nodeIndex];
            if (node) return { x: node.x, y: node.y };
        }
        for (const { contourIndex, nodeIndex } of this.selectedPoints) {
            const contour = getEditableContour(
                currentDrawingData.shapes[contourIndex]
            );
            const node = contour?.nodes[nodeIndex];
            if (node) return { x: node.x, y: node.y };
        }
        return null;
    }
    /**
     * Resolve the snapped X/Y position for a natural point position against a
     * prepared snap candidate cache.
     */
    /**
     * Neighbor candidates are stored in the root glyph's space. While editing
     * inside a component, drag coordinates are in that component's space.
     */
    private _neighborCandidateInEditedSpace(
        candidate: SnapCandidate
    ): SnapCandidate {
        if (candidate.source !== 'left' && candidate.source !== 'right')
            return candidate;
        const local = this.rootToEditedSpace(candidate.x, candidate.y);
        return { ...candidate, x: local.x, y: local.y };
    }
    private _resolveSnappedPosition(
        naturalX: number,
        naturalY: number,
        snapCandidateCache: SnapCandidateCache,
        originPos: { x: number; y: number } | null
    ): {
        snappedX: number;
        snappedY: number;
        xSource: SnapCandidate | null;
        ySource: SnapCandidate | null;
    } {
        const snapDist = snapCandidateCache.snapDistFontUnits;
        const allCandidates = snapCandidateCache.allDragCandidates;
        let bestSnapPoint: SnapCandidate | null = null;
        let bestSnapPointDist = Number.POSITIVE_INFINITY;
        let bestSnapXCandidate: SnapCandidate | null = null;
        let bestSnapX: number | null = null;
        let bestDistX = snapDist;
        let bestSnapYCandidate: SnapCandidate | null = null;
        let bestSnapY: number | null = null;
        let bestDistY = snapDist;
        for (const rawCandidate of allCandidates) {
            const candidate =
                this._neighborCandidateInEditedSpace(rawCandidate);
            const distX = Math.abs(naturalX - candidate.x);
            const distY = Math.abs(naturalY - candidate.y);
            if (distX <= snapDist && distY <= snapDist) {
                const pointDist = Math.hypot(distX, distY);
                if (pointDist < bestSnapPointDist) {
                    bestSnapPointDist = pointDist;
                    bestSnapPoint = candidate;
                }
            }
            if (candidate.allowAxisSnap === false) continue;
            if (distX < bestDistX) {
                bestDistX = distX;
                bestSnapX = candidate.x;
                bestSnapXCandidate = candidate;
            }
            if (distY < bestDistY) {
                bestDistY = distY;
                bestSnapY = candidate.y;
                bestSnapYCandidate = candidate;
            }
        }
        const evaluateAxisSnapValues = (
            values: number[],
            axis: 'x' | 'y',
            source: 'metric' | 'edge'
        ): void => {
            for (const value of values) {
                const isX = axis === 'x';
                const dist = Math.abs((isX ? naturalX : naturalY) - value);
                if (dist >= (isX ? bestDistX : bestDistY)) continue;
                const crossOriginDist = originPos
                    ? Math.abs(
                          (isX ? naturalY : naturalX) -
                              (isX ? originPos.y : originPos.x)
                      )
                    : Infinity;
                const snapCross = originPos && crossOriginDist <= snapDist;
                const candidate: SnapCandidate = isX
                    ? {
                          x: value,
                          y: snapCross ? originPos.y : naturalY,
                          source
                      }
                    : {
                          x: snapCross ? originPos.x : naturalX,
                          y: value,
                          source
                      };
                if (isX) {
                    bestDistX = dist;
                    bestSnapX = value;
                    bestSnapXCandidate = candidate;
                    if (snapCross) {
                        bestSnapY = originPos.y;
                        bestSnapYCandidate = candidate;
                        bestDistY = crossOriginDist;
                    }
                } else {
                    bestDistY = dist;
                    bestSnapY = value;
                    bestSnapYCandidate = candidate;
                    if (snapCross) {
                        bestSnapX = originPos.x;
                        bestSnapXCandidate = candidate;
                        bestDistX = crossOriginDist;
                    }
                }
            }
        };
        evaluateAxisSnapValues(
            snapCandidateCache.metricsYValues,
            'y',
            'metric'
        );
        evaluateAxisSnapValues(
            snapCandidateCache.edgeXValues || [],
            'x',
            'edge'
        );
        let snappedX = naturalX;
        let snappedY = naturalY;
        let xSource: SnapCandidate | null = null;
        let ySource: SnapCandidate | null = null;
        if (bestSnapPoint) {
            const useExactX =
                !bestSnapXCandidate ||
                Math.abs(naturalX - bestSnapPoint.x) <= bestDistX;
            const useExactY =
                !bestSnapYCandidate ||
                Math.abs(naturalY - bestSnapPoint.y) <= bestDistY;
            xSource = useExactX ? bestSnapPoint : bestSnapXCandidate;
            ySource = useExactY ? bestSnapPoint : bestSnapYCandidate;
            snappedX = xSource ? xSource.x : naturalX;
            snappedY = ySource ? ySource.y : naturalY;
            if (!useExactX && bestSnapXCandidate) snappedX = bestSnapX!;
            if (!useExactY && bestSnapYCandidate) snappedY = bestSnapY!;
        } else {
            if (bestSnapX !== null) {
                snappedX = bestSnapX;
                xSource = bestSnapXCandidate;
            }
            if (bestSnapY !== null) {
                snappedY = bestSnapY;
                ySource = bestSnapYCandidate;
            }
        }
        return { snappedX, snappedY, xSource, ySource };
    }
    /**
     * Snap a command-path drawing point against the same node and vertical
     * metric and glyph-edge candidates used for dragging existing points, without adding a
     * phantom origin candidate.
     */
    private _snapPointForDrawing(
        point: {
            x: number;
            y: number;
        },
        originPoint?: { x: number; y: number } | null
    ): { x: number; y: number } {
        const cache = this._buildSnapCandidateCache(
            point,
            Boolean(originPoint),
            originPoint || undefined,
            true
        );
        const resolved = this._applyCloseTargetSnap(
            Math.round(point.x),
            Math.round(point.y),
            this._resolveSnappedPosition(
                Math.round(point.x),
                Math.round(point.y),
                cache,
                originPoint || null
            )
        );
        return {
            x: resolved.snappedX,
            y: resolved.snappedY
        };
    }
    private getCommandPathOriginPoint(
        session: ActivePathDrawingSession | null = this.getCommandPathPreviewSeed()
    ): { x: number; y: number } | null {
        if (!session) return null;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const contour = getEditableContour(
            currentDrawingData?.shapes?.[session.shapeIndex]
        );
        const node = contour?.nodes?.[session.originNodeIndex];
        return node ? { x: node.x, y: node.y } : null;
    }
    /**
     * Build snap visualization state for the current command-path preview.
     */
    private _getCommandPathPreviewSnapVisualizationState(): SnapVisualizationState | null {
        if (!this.active || this.isPreviewMode || !this.isPenDrawArmed())
            return null;
        const { glyphX, glyphY } = this.transformMouseToComponentSpace();
        const naturalPos = {
            x: Math.round(glyphX),
            y: Math.round(glyphY)
        };
        const originPos = this.getCommandPathOriginPoint();
        const cache = this._buildSnapCandidateCache(
            naturalPos,
            isNodeSnappingEnabled() && Boolean(originPos),
            originPos || undefined,
            true
        );
        const resolved = this._applyCloseTargetSnap(
            naturalPos.x,
            naturalPos.y,
            this._resolveSnappedPosition(
                naturalPos.x,
                naturalPos.y,
                cache,
                null
            )
        );
        const snapTarget =
            resolved.xSource || resolved.ySource
                ? {
                      xSource: resolved.xSource,
                      ySource: resolved.ySource,
                      snappedX: resolved.snappedX,
                      snappedY: resolved.snappedY
                  }
                : null;
        return {
            debugCandidates: cache.debugCandidates.filter(
                (candidate) => candidate.source !== 'active'
            ),
            snapTarget,
            naturalPos,
            originPos,
            closeTargets: this._withCloseTargetActivity(
                this._collectOpenContourCloseTargets(),
                snapTarget
            )
        };
    }
    /**
     * Return the active snap visualization state for dragging or command-path preview.
     */
    getSnapVisualizationState(): SnapVisualizationState | null {
        if (this.usesSharedSnapDrag() && this._snapCandidateCache) {
            return {
                debugCandidates:
                    this._snapCandidateCache.debugCandidates.filter(
                        (candidate) => candidate.source !== 'active'
                    ),
                snapTarget: this.activeSnapTarget,
                naturalPos: this.snapDraggedNaturalPos,
                originPos: this.snapDragStartNodePos,
                closeTargets: this._withCloseTargetActivity(
                    this._collectOpenContourCloseTargets(),
                    this.activeSnapTarget
                )
            };
        }
        return this._getCommandPathPreviewSnapVisualizationState();
    }
    private getSingleSelectedEditableContour(): {
        contourIndex: number;
        nodeIndex: number;
        contour: EditableContour;
    } | null {
        if (this.selectedPoints.length !== 1) return null;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData?.shapes) return null;
        const { contourIndex, nodeIndex } = this.selectedPoints[0];
        const contour = getEditableContour(
            currentDrawingData.shapes[contourIndex]
        );
        return contour ? { contourIndex, nodeIndex, contour } : null;
    }
    /**
     * Capture the original anchor ray for a single non-smooth off-curve drag.
     */
    private _captureOffCurveAltDragConstraint(): void {
        this._offCurveAltDragConstraint = null;
        const selected = this.getSingleSelectedEditableContour();
        if (!selected) return;
        const reference = getOffCurveDragConstraintReference(
            selected.contour,
            selected.nodeIndex
        );
        if (!reference) return;
        this._offCurveAltDragConstraint = {
            contourIndex: selected.contourIndex,
            nodeIndex: selected.nodeIndex,
            ...reference
        };
    }
    /**
     * Capture the current handle line for a single smooth on-curve point so
     * Alt can freeze the off-curve points and slide only the anchor.
     */
    private _captureSmoothOnCurveAltDragConstraint(): void {
        this._smoothOnCurveAltDragConstraint = null;
        const selected = this.getSingleSelectedEditableContour();
        if (!selected) return;
        const { contourIndex, nodeIndex, contour } = selected;
        const node = contour.nodes[nodeIndex];
        if (!node || !isOnCurveNode(node) || !node.smooth) return;
        const { prevIndex, nextIndex } = getAdjacentNodeIndices(
            contour,
            nodeIndex
        );
        if (prevIndex === null || nextIndex === null) return;
        const prevNode = contour.nodes[prevIndex];
        const nextNode = contour.nodes[nextIndex];
        let linePointX: number;
        let linePointY: number;
        let directionX: number;
        let directionY: number;
        if (isOffCurveNode(prevNode) && isOffCurveNode(nextNode)) {
            linePointX = prevNode.x;
            linePointY = prevNode.y;
            directionX = nextNode.x - prevNode.x;
            directionY = nextNode.y - prevNode.y;
        } else if (isOffCurveNode(prevNode) && isOnCurveNode(nextNode)) {
            linePointX = prevNode.x;
            linePointY = prevNode.y;
            directionX = nextNode.x - prevNode.x;
            directionY = nextNode.y - prevNode.y;
        } else if (isOnCurveNode(prevNode) && isOffCurveNode(nextNode)) {
            linePointX = prevNode.x;
            linePointY = prevNode.y;
            directionX = nextNode.x - prevNode.x;
            directionY = nextNode.y - prevNode.y;
        } else return;
        if (directionX === 0 && directionY === 0) return;
        this._smoothOnCurveAltDragConstraint = {
            contourIndex,
            nodeIndex,
            linePointX,
            linePointY,
            directionX,
            directionY
        };
    }
    /**
     * Shared body for both alt-drag constraint re-application methods.
     * When the Alt key is pressed or released mid-drag, re-evaluates the
     * current pointer position against the stored constraint so the handle
     * or on-curve point updates immediately.
     */
    private _applyCurrentAltConstraintStateForNode(
        constraint: { contourIndex: number; nodeIndex: number } | null,
        checkNodeType: (node: Babelfont.Node | null | undefined) => boolean
    ): void {
        if (
            !constraint ||
            !this.isDraggingPoint ||
            this.isSlidingSmoothPointAlongCurve
        )
            return;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData?.shapes) return;
        const contour = getEditableContour(
            currentDrawingData.shapes[constraint.contourIndex]
        );
        const node = contour?.nodes[constraint.nodeIndex];
        if (!contour || !node || !checkNodeType(node)) return;
        const { glyphX, glyphY } = this.transformMouseToComponentSpace();
        const beforeX = node.x;
        const beforeY = node.y;
        this.applySelectedPointMove(
            currentDrawingData,
            0,
            0,
            false,
            false,
            glyphX,
            glyphY,
            this.altKeyPressed,
            !this.altKeyPressed
        );
        const appliedDeltaX = node.x - beforeX;
        const appliedDeltaY = node.y - beforeY;
        if (appliedDeltaX !== 0 || appliedDeltaY !== 0) {
            this._hasMoved = true;
            this.updatePointDragDeltaX(appliedDeltaX);
            this.applyMetricsKeysToCurrentEditedDrawing();
        }
        const recalc = this.transformMouseToComponentSpace();
        this.lastGlyphX = recalc.glyphX;
        this.lastGlyphY = recalc.glyphY;
    }
    /**
     * Re-evaluate the active off-curve drag at the current pointer when Alt
     * changes so the handle updates immediately on press and release.
     */
    private _applyCurrentOffCurveAltConstraintState(): void {
        this._applyCurrentAltConstraintStateForNode(
            this._offCurveAltDragConstraint,
            isOffCurveNode
        );
    }
    /**
     * Re-evaluate the active smooth on-curve drag at the current pointer when
     * Alt changes so the constrained/free state updates immediately.
     */
    private _applyCurrentSmoothOnCurveAltConstraintState(): void {
        this._applyCurrentAltConstraintStateForNode(
            this._smoothOnCurveAltDragConstraint,
            isOnCurveNode
        );
    }
    /**
     * Re-evaluate an active single off-curve handle drag immediately when
     * Shift is pressed or released mid-drag.
     */
    private _applyCurrentShiftHandleConstraintState(): void {
        if (
            !this.isDraggingPoint ||
            this.isSlidingSmoothPointAlongCurve ||
            this.altKeyPressed ||
            this.selectedPoints.length !== 1
        )
            return;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData?.shapes) return;
        const { contourIndex, nodeIndex } = this.selectedPoints[0];
        const contour = getEditableContour(
            currentDrawingData.shapes[contourIndex]
        );
        const node = contour?.nodes[nodeIndex];
        if (!contour || !node || !isOffCurveNode(node)) return;
        const { glyphX, glyphY } = this.transformMouseToComponentSpace();
        const beforeX = node.x;
        const beforeY = node.y;
        if (this.shiftKeyPressed) {
            snapOffCurveHandleToAnchorAxis(contour, nodeIndex, glyphX, glyphY);
        } else {
            node.x = Math.round(glyphX);
            node.y = Math.round(glyphY);
            realignOppositeSmoothHandle(contour, nodeIndex);
        }
        const appliedDeltaX = node.x - beforeX;
        const appliedDeltaY = node.y - beforeY;
        if (appliedDeltaX !== 0 || appliedDeltaY !== 0) {
            this._hasMoved = true;
            this.updatePointDragDeltaX(appliedDeltaX);
            this.applyMetricsKeysToCurrentEditedDrawing();
        }
        this.lastGlyphX = glyphX;
        this.lastGlyphY = glyphY;
    }
    /**
     * Arm Alt/Option+drag duplication when dragging components or complete
     * contours (never partial node selections, which use Alt for handle lock /
     * moving nodes without handles).
     */
    private _capturePendingAltDuplicateDrag(e: MouseEvent): void {
        this._pendingAltDuplicateDrag = null;
        if (!e.altKey || e.metaKey || e.ctrlKey) return;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData?.shapes?.length) return;
        const sourceIndices = new Set<number>();
        if (this.isDraggingComponent) {
            for (const compIndex of this.selectedComponents) {
                const shape = currentDrawingData.shapes[compIndex];
                if (
                    Number.isInteger(compIndex) &&
                    shape &&
                    ('reference' in shape || 'Component' in shape)
                ) {
                    sourceIndices.add(compIndex);
                }
            }
        } else if (this.isDraggingPoint) {
            const pointsByContour = new Map<number, Set<number>>();
            for (const pt of this.selectedPoints) {
                let set = pointsByContour.get(pt.contourIndex);
                if (!set) {
                    set = new Set<number>();
                    pointsByContour.set(pt.contourIndex, set);
                }
                set.add(pt.nodeIndex);
            }
            if (pointsByContour.size === 0) return;
            for (const [contourIndex, selectedSet] of pointsByContour) {
                const contour = getEditableContour(
                    currentDrawingData.shapes[contourIndex]
                );
                if (!contour || contour.nodes.length < 2) return;
                let onCurveCount = 0;
                for (let i = 0; i < contour.nodes.length; i++) {
                    if (!isOnCurveNode(contour.nodes[i])) continue;
                    onCurveCount++;
                    if (!selectedSet.has(i)) return;
                }
                if (onCurveCount < 2) return;
                sourceIndices.add(contourIndex);
            }
            for (const compIndex of this.selectedComponents) {
                const shape = currentDrawingData.shapes[compIndex];
                if (
                    Number.isInteger(compIndex) &&
                    shape &&
                    ('reference' in shape || 'Component' in shape)
                ) {
                    sourceIndices.add(compIndex);
                }
            }
        }
        if (sourceIndices.size === 0) return;
        this._pendingAltDuplicateDrag = {
            sourceShapeIndices: [...sourceIndices].sort((a, b) => a - b),
            duplicated: false,
            totalDeltaX: 0,
            totalDeltaY: 0
        };
    }
    /**
     * Materialize the Alt/Option+drag duplicate on the first drag movement so
     * a plain Alt+click never creates stray copies. Originals stay in place
     * while the selection switches to the newly appended duplicates.
     */
    private _materializePendingAltDuplicateDrag(): boolean {
        const pending = this._pendingAltDuplicateDrag;
        if (!pending || pending.duplicated) return false;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const currentDrawingModel = this.getCurrentDrawingModel();
        if (!currentDrawingData?.shapes || !currentDrawingModel) return false;
        if (!this.checkOutlineWriteAllowed('Duplicate selection')) {
            this._pendingAltDuplicateDrag = null;
            return false;
        }
        const indexMap = new Map<number, number>();
        withSuppressedModelRecording(() => {
            for (const sourceIndex of pending.sourceShapeIndices) {
                const rawShape = currentDrawingData.shapes?.[sourceIndex];
                const modelShape = currentDrawingModel.shapes?.[sourceIndex];
                if (!rawShape || !modelShape) continue;
                const shapesBefore = currentDrawingData.shapes!.length;
                const clonedForModel = cloneJsonValue(
                    modelShape.toJSON()
                ) as Babelfont.Shape;
                const addedShape = currentDrawingModel.addShape(clonedForModel);
                if (currentDrawingData.shapes!.length === shapesBefore) {
                    const clonedForData = cloneJsonValue(
                        addedShape.toJSON()
                    ) as Babelfont.Shape;
                    currentDrawingData.shapes!.push(clonedForData);
                }
                const newIndex = currentDrawingData.shapes!.length - 1;
                indexMap.set(sourceIndex, newIndex);
            }
        });
        if (indexMap.size === 0) {
            this._pendingAltDuplicateDrag = null;
            return false;
        }
        // Remap selection onto the newly duplicated shapes.
        const nextPoints: Point[] = [];
        for (const [sourceIndex, newIndex] of indexMap) {
            const contour = getEditableContour(
                currentDrawingData.shapes[newIndex]
            );
            if (!contour) continue;
            for (
                let nodeIndex = 0;
                nodeIndex < contour.nodes.length;
                nodeIndex++
            ) {
                nextPoints.push({ contourIndex: newIndex, nodeIndex });
            }
        }
        if (nextPoints.length > 0) this.selectedPoints = nextPoints;
        this.selectedComponents = this.selectedComponents.map(
            (idx) => indexMap.get(idx) ?? idx
        );
        // Clear single-node Alt constraints so duplicated contours drag rigidly.
        this._pointDragPreserveHandlePositions = false;
        this._smoothOnCurveAltDragConstraint = null;
        this._offCurveAltDragConstraint = null;
        pending.duplicated = true;
        return true;
    }
    /**
     * Duplicate the source shapes into every linked drawing and offset them by
     * the same drag delta so they do not sit obscured on top of existing shapes.
     */
    private _propagateAltDuplicateToLinkedDrawings(
        sourceShapeIndices: number[],
        deltaX: number,
        deltaY: number
    ): void {
        const ctx = this.getActiveDrawingContext();
        if (!ctx || !ctx.linkedDrawings.length) return;
        withSuppressedModelRecording(() => {
            for (const linkedDrawing of ctx.linkedDrawings) {
                for (const sourceIndex of sourceShapeIndices) {
                    const sourceShape = linkedDrawing.shapes?.[sourceIndex];
                    if (!sourceShape) continue;
                    const cloned = cloneJsonValue(
                        sourceShape.toJSON()
                    ) as Babelfont.Shape;
                    if (
                        'nodes' in cloned &&
                        Array.isArray((cloned as Babelfont.Path).nodes)
                    ) {
                        for (const node of (cloned as Babelfont.Path).nodes) {
                            node.x += deltaX;
                            node.y += deltaY;
                        }
                    } else if ('reference' in cloned) {
                        const comp = cloned as Babelfont.Component & {
                            transform?: number[] | Babelfont.DecomposedAffine;
                        };
                        if (!comp.transform) {
                            comp.transform = identityDecomposed();
                        }
                        if (Array.isArray(comp.transform)) {
                            comp.transform[4] += deltaX;
                            comp.transform[5] += deltaY;
                        } else {
                            if (!comp.transform.translation)
                                comp.transform.translation = [0, 0];
                            comp.transform.translation[0] += deltaX;
                            comp.transform.translation[1] += deltaY;
                        }
                    }
                    linkedDrawing.addShape(cloned);
                }
            }
        });
    }
    /**
     * Compute snap-adjusted deltas for a point drag frame.
     *
     * Uses the absolute offset from drag-start (tracked with _snapDragStart*)
     * to determine the "natural" target position and then checks whether any
     * snap candidate is within the pre-computed snap distance.  Sets
     * this.activeSnapTarget and this.snapDraggedNaturalPos as side-effects.
     *
     * @param primaryNodeX Current X of the primary dragged node
     * @param primaryNodeY Current Y of the primary dragged node
     */
    private _applySnapToDelta(
        rawDeltaX: number,
        rawDeltaY: number,
        glyphX: number,
        glyphY: number,
        primaryNodeX: number,
        primaryNodeY: number
    ): { deltaX: number; deltaY: number } {
        if (
            !this._snapCandidateCache ||
            !this._snapDragStartNodePos ||
            this._snapDragStartMouseX === null ||
            this._snapDragStartMouseY === null
        ) {
            this.activeSnapTarget = null;
            this.snapDraggedNaturalPos = null;
            return { deltaX: rawDeltaX, deltaY: rawDeltaY };
        }
        // Natural (unsnapped) target using cumulative offset from drag start –
        // avoids error accumulation from per-frame snapped deltas
        const naturalX =
            this._snapDragStartNodePos.x +
            Math.round(glyphX) -
            Math.round(this._snapDragStartMouseX);
        const naturalY =
            this._snapDragStartNodePos.y +
            Math.round(glyphY) -
            Math.round(this._snapDragStartMouseY);
        this.snapDraggedNaturalPos = { x: naturalX, y: naturalY };
        const {
            snappedX: finalSnapX,
            snappedY: finalSnapY,
            xSource,
            ySource
        } = this._applyCloseTargetSnap(
            naturalX,
            naturalY,
            this._resolveSnappedPosition(
                naturalX,
                naturalY,
                this._snapCandidateCache,
                this._snapDragStartNodePos
            )
        );
        let adjustedDeltaX = naturalX - primaryNodeX;
        let adjustedDeltaY = naturalY - primaryNodeY;
        if (xSource) adjustedDeltaX = finalSnapX - primaryNodeX;
        if (ySource) adjustedDeltaY = finalSnapY - primaryNodeY;
        this.activeSnapTarget =
            xSource || ySource
                ? {
                      xSource,
                      ySource,
                      snappedX: finalSnapX,
                      snappedY: finalSnapY
                  }
                : null;
        return { deltaX: adjustedDeltaX, deltaY: adjustedDeltaY };
    }
    onMouseMove(e: MouseEvent) {
        if (this.isMarqueeSelecting) {
            const rect = this.canvas!.getBoundingClientRect();
            this.glyphCanvas.mouseX = e.clientX - rect.left;
            this.glyphCanvas.mouseY = e.clientY - rect.top;
            const { glyphX, glyphY } = this.transformMouseToComponentSpace();
            this.marqueeSelectionCurrent = { glyphX, glyphY };
            this.updateMarqueeSelection();
            this.glyphCanvas.render();
            return;
        }
        if (this.isResizingSelection) {
            this.handleSelectionResizeDrag(e);
            return;
        }
        if (this.activePenDrag || this.activePenThicknessDrag) {
            this.handlePenEditMouseMove(e);
            return;
        }
        if (this.draggingPenPoint) {
            this.handlePenPointDrag(e);
            return;
        }
        // Handle component, anchor, or point dragging in outline editor
        if (
            (this.isDraggingGuide && this.selectedGuideHandle !== null) ||
            (this.isDraggingComponent && this.selectedComponents.length > 0) ||
            (this.isDraggingAnchor && this.selectedAnchors.length > 0) ||
            (this.isDraggingSidebearing && this.selectedSidebearingHandle) ||
            (this.isDraggingPoint && this.selectedPoints.length > 0) ||
            this.isDraggingTransientAnchor
        ) {
            if (this.drawingData) this._handleDrag(e);
            return;
        }
    }
    private buildSelectionResizeDescription(
        bounds: SelectionTransformBounds | null
    ): string | null {
        if (!bounds) return null;
        return `Bounds: (${Math.round(bounds.minX)}, ${Math.round(bounds.minY)})-(${Math.round(bounds.maxX)}, ${Math.round(bounds.maxY)})`;
    }
    private beginSelectionResize(e: MouseEvent): void {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const bounds = this.getSelectionTransformBounds();
        const handle = this.hoveredResizeHandle;
        if (!currentDrawingData || !bounds || !handle) return;
        const points: SelectionResizePointSnapshot[] = [];
        for (const point of this.selectedPoints) {
            const contour = getEditableContour(
                currentDrawingData.shapes?.[point.contourIndex]
            );
            const node = contour?.nodes?.[point.nodeIndex];
            if (!node) continue;
            points.push({
                contourIndex: point.contourIndex,
                nodeIndex: point.nodeIndex,
                x: node.x,
                y: node.y
            });
        }
        const anchors: SelectionResizeAnchorSnapshot[] = [];
        for (const anchorIndex of this.selectedAnchors) {
            const anchor = currentDrawingData.anchors?.[anchorIndex];
            if (!anchor) continue;
            anchors.push({
                anchorIndex,
                x: anchor.x,
                y: anchor.y
            });
        }
        const components: SelectionResizeComponentSnapshot[] = [];
        for (const componentIndex of this.selectedComponents) {
            const shape = currentDrawingData.shapes?.[componentIndex];
            if (!shape || !('reference' in shape)) continue;
            const transformRaw = shape.transform;
            const usesArrayTransform = Array.isArray(transformRaw);
            const transform = !transformRaw
                ? ([1, 0, 0, 1, 0, 0] as Transform)
                : usesArrayTransform
                  ? ([...transformRaw] as Transform)
                  : (DecomposedAffineTransform.toAffine(
                        transformRaw
                    ) as Transform);
            components.push({
                componentIndex,
                transform,
                usesArrayTransform
            });
        }
        if (!this.checkOutlineWriteAllowed('Scale selection')) return;
        this.selectionResizeSnapshot = {
            bounds,
            handle,
            points,
            anchors,
            components,
            includesGeometry: points.length > 0 || components.length > 0,
            includesAnchors: anchors.length > 0
        };
        this.isResizingSelection = true;
        this.selectedSidebearingHandle = null;
        this.selectedGuideHandle = null;
        this.beginPointerDragTransaction(e, {
            dragType: 'transform',
            label: 'Scale selection',
            compileChangeSource: 'keyboard-outline',
            preDragDesc: this.buildSelectionResizeDescription(bounds)
        });
    }
    private handleSelectionResizeDrag(e: {
        clientX: number;
        clientY: number;
        shiftKey: boolean;
        altKey: boolean;
    }): void {
        const snapshot = this.selectionResizeSnapshot;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const currentDrawingModel = this.getCurrentDrawingModel();
        if (!snapshot || !currentDrawingData) return;
        this._lastResizePointerClient = {
            clientX: e.clientX,
            clientY: e.clientY
        };
        const rect = this.canvas!.getBoundingClientRect();
        this.glyphCanvas.mouseX = e.clientX - rect.left;
        this.glyphCanvas.mouseY = e.clientY - rect.top;
        const { glyphX, glyphY } = this.transformMouseToComponentSpace();
        const actualGlyphX =
            glyphX - (snapshot.handle.x - snapshot.handle.actualX);
        const actualGlyphY =
            glyphY - (snapshot.handle.y - snapshot.handle.actualY);
        const startBounds = snapshot.bounds;
        const scaleFromCenter = e.altKey;
        const lockAspectRatio = e.shiftKey;
        const widthDenominator = startBounds.maxX - startBounds.minX;
        const heightDenominator = startBounds.maxY - startBounds.minY;
        const fixedX =
            scaleFromCenter || snapshot.handle.xRole === 0
                ? startBounds.centerX
                : snapshot.handle.xRole === 1
                  ? startBounds.minX
                  : startBounds.maxX;
        const fixedY =
            scaleFromCenter || snapshot.handle.yRole === 0
                ? startBounds.centerY
                : snapshot.handle.yRole === 1
                  ? startBounds.minY
                  : startBounds.maxY;
        const xSpan = scaleFromCenter ? widthDenominator / 2 : widthDenominator;
        const ySpan = scaleFromCenter
            ? heightDenominator / 2
            : heightDenominator;
        const degenerateX =
            snapshot.handle.xRole !== 0 && Math.abs(xSpan) < 0.000001;
        const degenerateY =
            snapshot.handle.yRole !== 0 && Math.abs(ySpan) < 0.000001;
        let scaleX =
            snapshot.handle.xRole === 0 || degenerateX
                ? 1
                : snapshot.handle.xRole === 1
                  ? (actualGlyphX - fixedX) / xSpan
                  : (fixedX - actualGlyphX) / xSpan;
        let scaleY =
            snapshot.handle.yRole === 0 || degenerateY
                ? 1
                : snapshot.handle.yRole === 1
                  ? (actualGlyphY - fixedY) / ySpan
                  : (fixedY - actualGlyphY) / ySpan;
        if (lockAspectRatio) {
            if (
                snapshot.handle.xRole !== 0 &&
                snapshot.handle.yRole !== 0 &&
                !degenerateX &&
                !degenerateY
            ) {
                const uniformMagnitude =
                    Math.abs(scaleX - 1) >= Math.abs(scaleY - 1)
                        ? Math.abs(scaleX)
                        : Math.abs(scaleY);
                scaleX = (scaleX < 0 ? -1 : 1) * uniformMagnitude;
                scaleY = (scaleY < 0 ? -1 : 1) * uniformMagnitude;
            } else if (snapshot.handle.xRole === 0 && !degenerateY) {
                scaleX = Math.abs(scaleY);
            } else if (snapshot.handle.yRole === 0 && !degenerateX) {
                scaleY = Math.abs(scaleX);
            }
        }
        const translateX =
            snapshot.handle.xRole === 0 || !degenerateX
                ? 0
                : actualGlyphX -
                  (snapshot.handle.xRole === 1
                      ? startBounds.maxX
                      : startBounds.minX);
        const translateY =
            snapshot.handle.yRole === 0 || !degenerateY
                ? 0
                : actualGlyphY -
                  (snapshot.handle.yRole === 1
                      ? startBounds.maxY
                      : startBounds.minY);
        const selectionTransform = createAffineScaleAboutPoint(
            fixedX,
            fixedY,
            scaleX,
            scaleY,
            translateX,
            translateY
        );
        for (const pointSnapshot of snapshot.points) {
            const contour = getEditableContour(
                currentDrawingData.shapes?.[pointSnapshot.contourIndex]
            );
            const node = contour?.nodes?.[pointSnapshot.nodeIndex];
            if (!node) continue;
            const transformed = transformPointWithAffine(
                selectionTransform,
                pointSnapshot.x,
                pointSnapshot.y
            );
            node.x = transformed.x;
            node.y = transformed.y;
        }
        for (const anchorSnapshot of snapshot.anchors) {
            const anchor =
                currentDrawingData.anchors?.[anchorSnapshot.anchorIndex];
            if (!anchor) continue;
            const transformed = transformPointWithAffine(
                selectionTransform,
                anchorSnapshot.x,
                anchorSnapshot.y
            );
            anchor.x = transformed.x;
            anchor.y = transformed.y;
        }
        for (const componentSnapshot of snapshot.components) {
            const shape =
                currentDrawingData.shapes?.[componentSnapshot.componentIndex];
            if (!shape || !('reference' in shape)) continue;
            const transformed = multiplyAffineTransforms(
                selectionTransform,
                componentSnapshot.transform
            );
            const decomposedTransform = affineToDecomposed(transformed);
            (shape as any).transform = componentSnapshot.usesArrayTransform
                ? [...transformed]
                : decomposedTransform;
            const modelShape =
                currentDrawingModel?.shapes?.[componentSnapshot.componentIndex];
            if (modelShape?.isComponent?.())
                modelShape.asComponent().transform = decomposedTransform;
        }
        if (snapshot.components.length > 0) {
            currentDrawingModel?.applyAutomaticCompositionToDrawingData?.(
                currentDrawingData
            );
        }
        const movementEpsilon = 0.000001;
        if (
            Math.abs(scaleX - 1) > movementEpsilon ||
            Math.abs(scaleY - 1) > movementEpsilon ||
            Math.abs(translateX) > movementEpsilon ||
            Math.abs(translateY) > movementEpsilon
        )
            this._hasMoved = true;
        const now = performance.now();
        if (snapshot.includesAnchors)
            this.refreshLiveVisibleAnchorDependents(now);
        if (snapshot.includesGeometry) this.schedulePendingDragMetricsUpdate();
        if (now - this._lastPropertyPanelUpdateTime >= 100) {
            this._lastPropertyPanelUpdateTime = now;
            this.glyphCanvas.updatePropertyPanel();
        }
        this.glyphCanvas.render();
    }
    /**
     * PM-46: Seed the pointer drag baseline from `mousedown` without running
     * snapping, sliding, timers, dirty flags, or rendering. Keeps quick
     * single-rAF drags working under `LatestSamplePump` while preventing
     * zero-movement clicks on overshoot points from snapping/committing.
     */
    seedDragBaseline(e: { clientX: number; clientY: number }): void {
        if (
            !this.canvas ||
            !this.drawingData ||
            this.lastGlyphX !== null ||
            this.isDraggingSidebearing
        )
            return;
        const hasActiveDrag =
            (this.isDraggingGuide && this.selectedGuideHandle !== null) ||
            (this.isDraggingComponent && this.selectedComponents.length > 0) ||
            (this.isDraggingAnchor && this.selectedAnchors.length > 0) ||
            (this.isDraggingPoint && this.selectedPoints.length > 0) ||
            this.isDraggingTransientAnchor;
        if (!hasActiveDrag) return;
        const rect = this.canvas.getBoundingClientRect();
        this.glyphCanvas.mouseX = e.clientX - rect.left;
        this.glyphCanvas.mouseY = e.clientY - rect.top;
        const rawPointer = this.isDraggingGuide
            ? this.transformMouseToRootSpace()
            : this.transformMouseToComponentSpace();
        this._shiftDragOriginX = rawPointer.glyphX;
        this._shiftDragOriginY = rawPointer.glyphY;
        this.lastGlyphX = rawPointer.glyphX;
        this.lastGlyphY = rawPointer.glyphY;
        if (this.usesSharedSnapDrag()) {
            this._snapDragStartMouseX = rawPointer.glyphX;
            this._snapDragStartMouseY = rawPointer.glyphY;
            this._snapDragStartNodePos = this._getPrimaryDragNodePos();
        }
    }
    /**
     * Clear the pointer origin, per-frame delta baseline, and snap session
     * so the next drag — of any object — starts from its own position.
     */
    private resetDragGestureState(): void {
        this.lastGlyphX = null;
        this.lastGlyphY = null;
        this._shiftDragOriginX = null;
        this._shiftDragOriginY = null;
        this.clearSnapDragState();
    }
    /**
     * The first pointer sample of a drag is the selection's origin. Shift
     * projects the pointer onto the horizontal or vertical line through that
     * origin, including when Shift goes down after the drag has started.
     */
    private constrainShiftDragPointer(
        pointer: { glyphX: number; glyphY: number },
        shiftKey: boolean
    ): { glyphX: number; glyphY: number } {
        if (
            this._shiftDragOriginX === null ||
            this._shiftDragOriginY === null
        ) {
            this._shiftDragOriginX = pointer.glyphX;
            this._shiftDragOriginY = pointer.glyphY;
        }
        if (!shiftKey) return pointer;
        const constrained = constrainOffsetToAxis(
            pointer.glyphX - this._shiftDragOriginX,
            pointer.glyphY - this._shiftDragOriginY
        );
        return {
            glyphX: this._shiftDragOriginX + constrained.x,
            glyphY: this._shiftDragOriginY + constrained.y
        };
    }
    _handleDrag(e: MouseEvent): void {
        const rect = this.canvas!.getBoundingClientRect();
        const mouseX = e.clientX - rect.left;
        const mouseY = e.clientY - rect.top;
        // Update glyphCanvas mouse coordinates so transformMouseToComponentSpace() uses current position
        this.glyphCanvas.mouseX = mouseX;
        this.glyphCanvas.mouseY = mouseY;
        // Sidebearing owns one coalesce RAF: mutate, rebase, paint once.
        // The first sample only seeds the pointer baseline (same as the old
        // null-lastGlyphX first frame that applied a zero delta).
        if (this.isDraggingSidebearing) {
            if (!this._sidebearingPointerBaselineReady) {
                const baseline = this.transformMouseToComponentSpace();
                this.lastGlyphX = baseline.glyphX;
                this.lastGlyphY = baseline.glyphY;
                this._sidebearingPointerBaselineReady = true;
                return;
            }
            this.scheduleSidebearingDragFrame();
            return;
        }
        // Strict 1-in-flight coalescing for cascading anchor and outline drags:
        // keep active glyph vector, model, and compiled dependents locked to
        // the exact same generation until the in-flight preview presents.
        if (this.isDraggingAnchor && this._anchorPreviewGate.markDirty(e))
            return;
        if (
            (this.isDraggingPoint || this.isDraggingComponent) &&
            this._outlinePreviewGate.markDirty(e)
        )
            return;
        const rawPointer = this.isDraggingGuide
            ? this.transformMouseToRootSpace()
            : this.transformMouseToComponentSpace();
        const { glyphX, glyphY } = this.constrainShiftDragPointer(
            rawPointer,
            e.shiftKey
        );
        const previousGlyphX = this.lastGlyphX;
        const previousGlyphY = this.lastGlyphY;
        // Calculate delta from last position
        const deltaX =
            Math.round(glyphX) - Math.round(previousGlyphX ?? glyphX);
        const deltaY =
            Math.round(glyphY) - Math.round(previousGlyphY ?? glyphY);
        this.lastGlyphX = glyphX;
        this.lastGlyphY = glyphY;
        if (this.isDraggingPoint) this.lastPointDragShiftKey = e.shiftKey;
        // Initialize snap drag-start state on the first genuine drag frame
        // (previousGlyphX === null means no movement has been applied yet)
        if (this.usesSharedSnapDrag() && previousGlyphX === null) {
            this._snapDragStartMouseX = glyphX;
            this._snapDragStartMouseY = glyphY;
            this._snapDragStartNodePos = this._getPrimaryDragNodePos();
            if (isNodeSnappingEnabled())
                this._beginAdjacentSnapInterpolationSession();
            this._rebuildSnapCandidateCache();
        }
        // Apply shared snapping when dragging points or anchors.
        let effectiveDeltaX = deltaX;
        let effectiveDeltaY = this.isDraggingSidebearing ? 0 : deltaY;
        if (
            this.usesSharedSnapDrag() &&
            (this.selectedPoints.length > 0 ||
                this.selectedAnchors.length > 0 ||
                (this.isDraggingTransientAnchor && this._transientDrag))
        ) {
            // Read primary node position once for this frame (avoids a
            // redundant getCurrentDrawingDataFromStack inside _applySnapToDelta)
            const primaryPos = this._getPrimaryDragNodePos();
            if (!this._snapCandidateCache && this._snapDragStartNodePos) {
                if (isNodeSnappingEnabled())
                    this._beginAdjacentSnapInterpolationSession();
                this._rebuildSnapCandidateCache();
            }
            const snapped = this._applySnapToDelta(
                deltaX,
                deltaY,
                glyphX,
                glyphY,
                primaryPos?.x ?? glyphX,
                primaryPos?.y ?? glyphY
            );
            effectiveDeltaX = snapped.deltaX;
            effectiveDeltaY = this.isDraggingSidebearing ? 0 : snapped.deltaY;
            if (this.isDraggingPoint && !this.isSlidingSmoothPointAlongCurve) {
                const predictedTargetX =
                    (primaryPos?.x ?? glyphX) + effectiveDeltaX;
                const predictedTargetY =
                    (primaryPos?.y ?? glyphY) + effectiveDeltaY;
                const endpointSnapTarget = this.findOpenPathEndpointSnapTarget(
                    predictedTargetX,
                    predictedTargetY
                );
                if (endpointSnapTarget && primaryPos) {
                    const currentDrawingData =
                        this.getCurrentDrawingDataFromStack();
                    const targetContour = getEditableContour(
                        currentDrawingData?.shapes?.[
                            endpointSnapTarget.shapeIndex
                        ]
                    );
                    const targetNode =
                        targetContour?.nodes?.[endpointSnapTarget.nodeIndex];
                    if (targetNode) {
                        effectiveDeltaX = targetNode.x - primaryPos.x;
                        effectiveDeltaY = this.isDraggingSidebearing
                            ? 0
                            : targetNode.y - primaryPos.y;
                        this.isSnappedToCloseOpenPath = true;
                        this._snappedOpenPathEndpointTarget =
                            endpointSnapTarget;
                    }
                } else {
                    this.isSnappedToCloseOpenPath = false;
                    this._snappedOpenPathEndpointTarget = null;
                }
            } else {
                this.isSnappedToCloseOpenPath = false;
                this._snappedOpenPathEndpointTarget = null;
            }
        } else {
            this.activeSnapTarget = null;
            this.snapDraggedNaturalPos = null;
            this._snapCandidateCache = null;
            this.isSnappedToCloseOpenPath = false;
            this._snappedOpenPathEndpointTarget = null;
        }
        // Track whether any actual movement occurred (to avoid spurious undo entries)
        if (effectiveDeltaX !== 0 || effectiveDeltaY !== 0)
            this._hasMoved = true;
        // Materialize Alt/Option+drag duplication on the first real movement
        // so originals stay put and the newly created copies follow the pointer.
        if (
            this._pendingAltDuplicateDrag &&
            !this._pendingAltDuplicateDrag.duplicated &&
            (this.isDraggingComponent
                ? deltaX !== 0 || deltaY !== 0
                : effectiveDeltaX !== 0 || effectiveDeltaY !== 0)
        ) {
            this._materializePendingAltDuplicateDrag();
        }
        const isAltDuplicatingDrag = Boolean(
            this._pendingAltDuplicateDrag?.duplicated
        );
        if (isAltDuplicatingDrag && this._pendingAltDuplicateDrag) {
            this._pendingAltDuplicateDrag.totalDeltaX += this
                .isDraggingComponent
                ? deltaX
                : effectiveDeltaX;
            this._pendingAltDuplicateDrag.totalDeltaY += this
                .isDraggingComponent
                ? deltaY
                : effectiveDeltaY;
        }
        // Update all selected items
        this._updateDraggedGuide(deltaX, deltaY);
        this._updateDraggedComponents(deltaX, deltaY);
        if (this.isSlidingSmoothPointAlongCurve) {
            if (this.slideSelectedSmoothPointAlongCurve(glyphX, glyphY))
                this._hasMoved = true;
        } else if (this._proportionalNudgeDrag) {
            this._applyProportionalNudgeDragDelta(
                effectiveDeltaX,
                effectiveDeltaY
            );
            this.updatePointDragDeltaX(effectiveDeltaX);
        } else {
            const snapHandleToAxis =
                e.shiftKey && !e.altKey && !isAltDuplicatingDrag;
            const singleHandleBefore =
                snapHandleToAxis && this.selectedPoints.length === 1
                    ? (() => {
                          const pt = this.selectedPoints[0];
                          const c = getEditableContour(
                              this.getCurrentDrawingDataFromStack()?.shapes?.[
                                  pt.contourIndex
                              ]
                          );
                          const n = c?.nodes?.[pt.nodeIndex];
                          return n && isOffCurveNode(n)
                              ? { x: n.x, y: n.y, node: n }
                              : null;
                      })()
                    : null;
            this._updateDraggedPoints(
                effectiveDeltaX,
                effectiveDeltaY,
                isAltDuplicatingDrag
                    ? false
                    : this._pointDragPreserveHandlePositions ||
                          (e.altKey && !this._smoothOnCurveAltDragConstraint),
                snapHandleToAxis,
                snapHandleToAxis ? rawPointer.glyphX : glyphX,
                snapHandleToAxis ? rawPointer.glyphY : glyphY,
                isAltDuplicatingDrag ? false : e.altKey,
                false
            );
            if (
                singleHandleBefore &&
                (singleHandleBefore.node.x !== singleHandleBefore.x ||
                    singleHandleBefore.node.y !== singleHandleBefore.y)
            ) {
                this._hasMoved = true;
            }
            this.updatePointDragDeltaX(effectiveDeltaX);
        }
        this._updateDraggedAnchors(effectiveDeltaX, effectiveDeltaY);
        this._updateDraggedTransientAnchor(effectiveDeltaX, effectiveDeltaY);
        this._updateDraggedSidebearing(effectiveDeltaX);
        const now = performance.now();
        const shouldPersistDragFrame = now - this._lastDragSaveTime >= 50;
        if (
            this.selectedAnchors.length > 0 &&
            (effectiveDeltaX !== 0 || effectiveDeltaY !== 0)
        )
            this.refreshLiveVisibleAnchorDependents(now);
        if (this.isDraggingComponent) this.updateComponentDragDeltaX(deltaX);
        if (
            this.isDraggingComponent ||
            (this.isDraggingPoint && !this.isSlidingSmoothPointAlongCurve) ||
            this.isDraggingAnchor
        ) {
            const hasOutlineDragDelta = this.isDraggingComponent
                ? deltaX !== 0 || deltaY !== 0
                : effectiveDeltaX !== 0 || effectiveDeltaY !== 0;
            if (
                !this.isDraggingAnchor &&
                hasOutlineDragDelta &&
                this.hasVisibleOutlineCascadeDependents() &&
                window.fontCompilation?.isInitialized
            ) {
                // Cascading outline/component drag: flush immediately (no 50 ms
                // setTimeout) and hold paint until the compiled preview lands so
                // outline, metrics-key widths, and composites paint atomically.
                const flushResult =
                    this.flushPendingDragMetricsUpdate('mouse-drag-outline');
                if (flushResult && typeof flushResult.catch === 'function') {
                    void flushResult.catch((error) => {
                        console.error(
                            '[OutlineEditor] Error flushing cascading outline drag update:',
                            error
                        );
                    });
                }
                this.armOutlinePreviewFallbackTimer();
            } else if (this.isDraggingAnchor || hasOutlineDragDelta)
                this.schedulePendingDragMetricsUpdate();
        }
        // Throttle saveDrawingData during drag (every 50ms) — final save on mouseUp
        // Anchor drag recomposition and sidebearing drag live refresh already
        // keep the model in sync and trigger compilation; saveDrawingData would
        // be redundant.
        // Guides are editing-time helpers.
        // The model is already mutated directly in _updateDraggedGuide;
        // no saveDrawingData or compilation is needed during drag.
        // Yjs sync on mouse-up still enables undo/history; the committed-change
        // funnel detects the 'guide' edit type and skips compilation.
        if (this.isDraggingGuide) {
            this.queueNonCompilingLiveDragEdit();
            // Model already updated via _updateDraggedGuide — no saveDrawingData needed.
        } else if (this.isSlidingSmoothPointAlongCurve) {
            // Sliding a smooth point is applied directly to the model so linked
            // drawings stay in sync. Persist once on mouse up.
        } else if (
            !this.isDraggingAnchor &&
            !this.isDraggingSidebearing &&
            !this.isDraggingTransientAnchor
        ) {
            if (
                shouldPersistDragFrame &&
                !this._pendingDragMetricsUpdate &&
                !this.isDraggingComponent &&
                !this.isDraggingPoint
            ) {
                this._lastDragSaveTime = now;
                this.saveDrawingData('mouse-drag-outline');
            }
        }
        // Throttle property panel DOM updates during drag (every 100ms)
        if (now - this._lastPropertyPanelUpdateTime >= 100) {
            this._lastPropertyPanelUpdateTime = now;
            this.glyphCanvas.updatePropertyPanel();
        }
        if (
            !this._anchorPreviewGate.isPending &&
            !this._outlinePreviewGate.isPending
        )
            this.glyphCanvas.render();
    }
    private abortActiveDragTransaction(): void {
        this._dragTransactionGeneration =
            (this._dragTransactionGeneration ?? 0) + 1;
        if (this._hasOpenDragTransaction === false) return;
        this._hasOpenDragTransaction = false;
        const glyphNames = this.getActiveTransactionAbortGlyphNames([
            ...(this._liveOutlineRefreshGlyphNames ?? []),
            ...(this._lastLiveSidebearingPreviewTargets ?? []).map(
                (target) => target?.glyphName
            ),
            ...(this._lastLiveAnchorPreviewTargets ?? []).map(
                (target) => target?.glyphName
            )
        ]);
        if (typeof window.patchSyncEngine?.abortTransaction === 'function') {
            window.patchSyncEngine.abortTransaction({
                restoreModel: true,
                glyphNames
            });
        } else window.patchSyncEngine?.endTransaction();
    }
    public async prepareForHistoryUndoRedo(): Promise<void> {
        if (this._activeDragCommitPromise) await this._activeDragCommitPromise;
        if (this._penLiveCompilePromise) {
            await this._penLiveCompilePromise.catch(() => undefined);
        }
        if (
            this.draggingSomething ||
            this._hasOpenDragTransaction ||
            this.draggingPenPoint ||
            this.activePenDrag ||
            this.activePenThicknessDrag ||
            this._penLiveCompileDidSave
        )
            this.cancelActivePointerDrag();
    }
    private _setAdjacentSnapInterpolatedDrawingCache(
        cacheKey: string,
        value: Babelfont.Layer | null
    ): void {
        if (this._adjacentSnapInterpolatedDrawingCache.has(cacheKey)) {
            this._adjacentSnapInterpolatedDrawingCache.delete(cacheKey);
        } else if (
            this._adjacentSnapInterpolatedDrawingCache.size >=
            OutlineEditor.MAX_ADJACENT_SNAP_CACHE
        ) {
            const oldestKey = this._adjacentSnapInterpolatedDrawingCache
                .keys()
                .next().value;
            if (oldestKey !== undefined)
                this._adjacentSnapInterpolatedDrawingCache.delete(oldestKey);
        }
        this._adjacentSnapInterpolatedDrawingCache.set(cacheKey, value);
    }
    private _resetDragInteractionState(revertSidebearings = false): void {
        this._pointDragDeltaX = 0;
        this._componentDragDeltaX = 0;
        this._pendingSidebearingBackgroundDeltaX = 0;
        this._sidebearingAffectedGlyphNames = new Set();
        this._anchorAffectedGlyphNames = new Set();
        this._metricsKeyInteractionSide = null;
        this.cancelPendingDragMetricsUpdate();
        this.resetLiveOutlineRefreshState();
        this.resetLiveAnchorRefreshState();
        if (revertSidebearings) this.revertLiveSidebearingSessionAdvances();
        this.resetLiveSidebearingRefreshState();
    }
    private _restorePenDragGlyphsIfNeeded(
        cancelledPen: { wasActive: boolean; didSave: boolean },
        hadOpenTx: boolean
    ): void {
        if (!cancelledPen.didSave || hadOpenTx) return;
        const glyphNames = this.getActiveTransactionAbortGlyphNames([
            ...(this._liveOutlineRefreshGlyphNames ?? [])
        ]);
        if (glyphNames.size > 0) {
            window.patchSyncEngine?.restoreGlyphsFromYDoc?.(glyphNames);
        }
    }
    private cancelActivePointerDrag(): void {
        this._pointerReleaseGeneration =
            (this._pointerReleaseGeneration ?? 0) + 1;
        this._dragTransactionGeneration =
            (this._dragTransactionGeneration ?? 0) + 1;
        this.draggingPenPoint = null;
        const cancelledPen = this.cancelPenEditDragState();
        const hadOpenTx = this._hasOpenDragTransaction;
        this.abortActiveDragTransaction();
        this._restorePenDragGlyphsIfNeeded(cancelledPen, hadOpenTx);
        const hadCompilingLivePreview =
            (this._hasMoved && this._dragType !== 'guide') ||
            cancelledPen.wasActive;
        this.resetInteractionState();
        this.resetMarqueeSelection();
        this.resetDragGestureState();
        this._dragType = null;
        this._transientDrag = null;
        this._hasMoved = false;
        this._preDragDesc = null;
        this.selectionResizeSnapshot = null;
        this._lastResizePointerClient = null;
        this._pendingAltDuplicateDrag = null;
        this._proportionalNudgeDrag = null;
        this.resetDragTeardownFlags();
        this.hoveredResizeHandle = null;
        this._resetDragInteractionState(true);
        fontManager.clearLiveDragPreview?.({
            recompile: hadCompilingLivePreview
        });
        this.syncCurrentExactDrawingDataFromModel();
        this.flushPendingRemoteRefreshAfterDrag();
        this.glyphCanvas?.updatePropertyPanel?.();
        this.glyphCanvas?.render?.();
    }
    private flushPendingRemoteRefreshAfterDrag(): void {
        if (this.pendingRemoteRefreshAfterDrag) {
            this.pendingRemoteRefreshAfterDrag = false;
            void queueCanvasRefreshFromCommittedModel();
        }
    }
    private cancelGuideDrag(): void {
        this.isDraggingGuide = false;
        this._hasMoved = false;
        this._preDragDesc = null;
        this._dragType = null;
        this.resetInteractionState();
        this.abortActiveDragTransaction();
        this.syncCurrentExactDrawingDataFromModel();
        this.glyphCanvas?.render?.();
        this.flushPendingRemoteRefreshAfterDrag();
    }
    _updateDraggedGuide(deltaX: number, deltaY: number): void {
        if (!this.isDraggingGuide || !this.selectedGuideHandle) return;
        if (!this.checkOutlineWriteAllowed('Drag guide')) {
            this.cancelGuideDrag();
            return;
        }
        if (this.selectedGuideHandle.scope === 'drawing') {
            const accumulatedTransform = this.getAccumulatedTransform();
            const { localDeltaX, localDeltaY } =
                this.transformRootDeltaToGuideSpace(
                    deltaX,
                    deltaY,
                    accumulatedTransform
                );
            const currentDrawingData = this.getCurrentDrawingDataFromStack();
            const currentDrawingModel = this.getCurrentDrawingModel();
            const modelGuide =
                currentDrawingModel?.guides?.[this.selectedGuideHandle.index];
            if (!modelGuide?.pos) return;
            try {
                modelGuide.pos.x += localDeltaX;
                modelGuide.pos.y += localDeltaY;
            } catch (error) {
                this.cancelGuideDrag();
                reportRefusedEdit(error);
                return;
            }
            if (currentDrawingData) {
                if (!currentDrawingData.guides) {
                    currentDrawingData.guides =
                        currentDrawingModel?.guides?.map((guide: any) => ({
                            pos: {
                                x: guide.pos.x,
                                y: guide.pos.y,
                                angle: guide.pos.angle
                            },
                            ...(guide.name && { name: guide.name }),
                            ...(guide.color && { color: guide.color })
                        }));
                }
                const dataGuide =
                    currentDrawingData.guides?.[this.selectedGuideHandle.index];
                if (dataGuide?.pos) {
                    dataGuide.pos.x = modelGuide.pos.x;
                    dataGuide.pos.y = modelGuide.pos.y;
                    dataGuide.pos.angle = modelGuide.pos.angle;
                }
            }
            return;
        }
        const station = this.getRootStationModel();
        const guide = station?.guides?.[this.selectedGuideHandle.index];
        if (!guide?.pos) return;
        try {
            guide.pos.x += deltaX;
            guide.pos.y += deltaY;
        } catch (error) {
            this.cancelGuideDrag();
            reportRefusedEdit(error);
        }
    }
    _updateDraggedPoints(
        deltaX: number,
        deltaY: number,
        preserveHandlePositions: boolean = false,
        snapSmoothHandleTriplet: boolean = false,
        pointerX?: number,
        pointerY?: number,
        constrainWithAltModifier: boolean = false,
        allowPointerFallback: boolean = false
    ): void {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData || !currentDrawingData.shapes) return;
        this.applySelectedPointMove(
            currentDrawingData,
            deltaX,
            deltaY,
            preserveHandlePositions,
            snapSmoothHandleTriplet,
            pointerX,
            pointerY,
            constrainWithAltModifier,
            allowPointerFallback
        );
    }
    private findOpenPathEndpointSnapTarget(
        draggedPointX: number,
        draggedPointY: number
    ): OpenPathEndpointRef | null {
        if (
            !this.isDraggingPoint ||
            !this.getCurrentDrawingDataFromStack()?.shapes
        )
            return null;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData?.shapes) return null;
        const sourcePoint =
            this._dragConnectionSourcePoint ||
            (this.selectedPoints.length === 1 ? this.selectedPoints[0] : null);
        if (!sourcePoint) return null;
        const { contourIndex, nodeIndex } = sourcePoint;
        const contour = getEditableContour(
            currentDrawingData.shapes[contourIndex]
        );
        if (!contour || contour.closed || contour.nodes.length < 2) return null;
        const lastIndex = contour.nodes.length - 1;
        const isStartNode = nodeIndex === 0;
        const isEndNode = nodeIndex === lastIndex;
        if (!isStartNode && !isEndNode) return null;
        if (
            this._dragStartEndpointsCoincident &&
            !this._dragSeparatedFromCoincidentEndpointPair
        ) {
            const sourceNode = contour.nodes[nodeIndex];
            const oppositeNode = contour.nodes[isStartNode ? lastIndex : 0];
            if (
                sourceNode &&
                oppositeNode &&
                (Math.abs(sourceNode.x - oppositeNode.x) > 0.000001 ||
                    Math.abs(sourceNode.y - oppositeNode.y) > 0.000001)
            )
                this._dragSeparatedFromCoincidentEndpointPair = true;
        }
        const snapRadius =
            APP_SETTINGS.OUTLINE_EDITOR.SNAP_DISTANCE_PX /
            (this.glyphCanvas.viewportManager?.scale || 1);
        let bestTarget: OpenPathEndpointRef | null = null;
        let bestDistance = Number.POSITIVE_INFINITY;
        for (
            let shapeIndex = 0;
            shapeIndex < currentDrawingData.shapes.length;
            shapeIndex++
        ) {
            const candidateContour = getEditableContour(
                currentDrawingData.shapes[shapeIndex]
            );
            if (
                !candidateContour ||
                candidateContour.closed ||
                candidateContour.nodes.length < 2
            )
                continue;
            const candidateIndexes = [0, candidateContour.nodes.length - 1];
            for (const candidateNodeIndex of candidateIndexes) {
                if (
                    shapeIndex === contourIndex &&
                    candidateNodeIndex === nodeIndex
                )
                    continue;
                if (
                    this._dragStartEndpointsCoincident &&
                    !this._dragSeparatedFromCoincidentEndpointPair &&
                    shapeIndex === contourIndex
                )
                    continue;
                const candidateNode =
                    candidateContour.nodes[candidateNodeIndex];
                const distance = Math.sqrt(
                    (draggedPointX - candidateNode.x) ** 2 +
                        (draggedPointY - candidateNode.y) ** 2
                );
                if (distance > snapRadius || distance >= bestDistance) continue;
                const targetEndpoint = this.getOpenPathEndpointRef(
                    shapeIndex,
                    candidateNodeIndex
                );
                if (!targetEndpoint) continue;
                bestTarget = targetEndpoint;
                bestDistance = distance;
            }
        }
        return bestTarget;
    }
    /**
     * Check whether the selected point is an endpoint of an open path
     * and the two endpoints are at the same position.
     */
    private _areOpenPathEndpointsCoincident(
        point: Point | null = null
    ): boolean {
        const targetPoint =
            point ||
            (this.selectedPoints.length === 1 ? this.selectedPoints[0] : null);
        if (!targetPoint) return false;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData?.shapes) return false;
        const { contourIndex, nodeIndex } = targetPoint;
        const contour = getEditableContour(
            currentDrawingData.shapes[contourIndex]
        );
        if (!contour || contour.closed || contour.nodes.length < 2)
            return false;
        const lastIndex = contour.nodes.length - 1;
        if (nodeIndex !== 0 && nodeIndex !== lastIndex) return false;
        const first = contour.nodes[0];
        const last = contour.nodes[lastIndex];
        return first.x === last.x && first.y === last.y;
    }
    _updateDraggedTransientAnchor(deltaX: number, deltaY: number): void {
        if (!this.isDraggingTransientAnchor || !this._transientDrag) return;
        this._transientDrag.x += deltaX;
        this._transientDrag.y += deltaY;
    }
    _updateDraggedAnchors(deltaX: number, deltaY: number): void {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData) return;
        let anchors = currentDrawingData.anchors || [];
        for (const anchorIndex of this.selectedAnchors) {
            const anchor = anchors[anchorIndex];
            if (anchor) {
                anchor.x += deltaX;
                anchor.y += deltaY;
            }
        }
    }
    _updateDraggedComponents(deltaX: number, deltaY: number): void {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData || !currentDrawingData.shapes) return;
        for (const compIndex of this.selectedComponents) {
            const shape = currentDrawingData.shapes[compIndex];
            if (shape && 'reference' in shape) {
                if (!shape.transform) {
                    // Initialize transform if it doesn't exist
                    shape.transform = identityDecomposed();
                }
                // Update translation part of transform
                const transform = shape.transform;
                if (Array.isArray(transform)) {
                    // Legacy number[] format
                    transform[4] += deltaX;
                    transform[5] += deltaY;
                } else {
                    // DecomposedAffine format
                    if (!transform.translation) transform.translation = [0, 0];
                    transform.translation[0] += deltaX;
                    transform.translation[1] += deltaY;
                }
            }
        }
    }
    async onMouseUp(e: MouseEvent): Promise<void> {
        this._pointerReleaseGeneration =
            (this._pointerReleaseGeneration ?? 0) + 1;
        if (this._activeDragCommitPromise) {
            await this._activeDragCommitPromise;
            return;
        }
        if (this.activePenDrag || this.activePenThicknessDrag) {
            await this.finishPenEditDrag();
            return;
        }
        if (this.draggingPenPoint) {
            this.finishPenPointDrag();
            return;
        }
        if (this.isMarqueeSelecting) {
            if (!this.marqueeToggleMode && !this.hasMarqueeDragged()) {
                this.clearAllSelections();
                this.glyphCanvas.render();
            }
            this.resetMarqueeSelection();
            this.flushPendingRemoteRefreshAfterDrag();
            return;
        }
        if (this.isDraggingTransientAnchor) {
            const drag = this._transientDrag;
            const moved = this._hasMoved;
            this.isDraggingTransientAnchor = false;
            this._dragType = null;
            this._transientDrag = null;
            this._hasMoved = false;
            if (drag) {
                this.selectedTransientAnchor = { ...drag };
                this.rememberTransientAnchor(drag);
            }
            const drawing = this.getCurrentDrawingModel();
            const glyph = this.getCurrentGlyphModel();
            const stationId = drawing?.station?.master;
            if (moved && drag && glyph?.name && drawing?.id && stationId) {
                void commitTransientAnchor({
                    pluginId: drag.pluginId,
                    name: drag.name,
                    glyphName: glyph.name,
                    drawingId: drawing.id,
                    stationId: stationId,
                    x: drag.x,
                    y: drag.y,
                    defaultX: drag.defaultX
                }).then(
                    () => {
                        this.reloadTransientAnchors();
                    },
                    (error) => {
                        reportRefusedEdit(error);
                        this.reloadTransientAnchors();
                    }
                );
            }
            this.resetDragGestureState();
            this.glyphCanvas.render();
            this.flushPendingRemoteRefreshAfterDrag();
            return;
        }
        const wasDragging =
            this.isResizingSelection ||
            this.isDraggingPoint ||
            this.isDraggingAnchor ||
            this.isDraggingComponent ||
            this.isDraggingSidebearing ||
            this.isDraggingGuide;
        // Apply the last coalesced pointer sample before clearing drag flags.
        if (this.isDraggingSidebearing) this.flushSidebearingDragFrame();
        if (this.isDraggingAnchor && this._anchorPreviewGate.isDirty) {
            const { latestEvent } = this._anchorPreviewGate.release();
            if (latestEvent) this.onMouseMove(latestEvent);
        }
        if (
            (this.isDraggingPoint || this.isDraggingComponent) &&
            this._outlinePreviewGate.isDirty
        ) {
            const { latestEvent } = this._outlinePreviewGate.release();
            if (latestEvent) this.onMouseMove(latestEvent);
        }
        // Capture drag state before clearing drag flags
        const dragType = this._dragType;
        // Keep sidebearing/anchor session flags alive through drain → final
        // refresh → Yjs. Clearing them earlier aborts the live funnel after
        // staging and can orphan a physical overlay into the next drag
        // (sidebearing: reshape outside no-reshape; anchor: stale mark /
        // worker shape drift on automatic composites).
        const endingSidebearingDrag = dragType === 'sidebearing';
        const endingAnchorDrag = dragType === 'anchor';
        const preDragDesc = this._preDragDesc;
        const draggedGuideScope = this.selectedGuideHandle?.scope ?? null;
        const wasSnappedToClose = this.isSnappedToCloseOpenPath;
        const snappedEndpointTarget = this._snappedOpenPathEndpointTarget;
        const dragConnectionSourcePoint = this._dragConnectionSourcePoint;
        const dragStartPointPosition = this._dragStartPointPosition;
        const dragGen = this._dragTransactionGeneration ?? 0;
        const dragDrawingId =
            this.getCurrentDrawingId() ?? this.selectedDrawingId;
        let dragTransactionEnded = false;
        let dragTransactionReturnedNull = false;
        const endDragTransaction = () => {
            if (
                dragTransactionEnded ||
                !this._hasOpenDragTransaction ||
                (this._dragTransactionGeneration ?? 0) !== dragGen
            )
                return;
            this._hasOpenDragTransaction = false;
            dragTransactionReturnedNull =
                window.patchSyncEngine?.endTransaction() === null;
            dragTransactionEnded = true;
        };
        const abortDragTransaction = () => {
            if (
                dragTransactionEnded ||
                (this._dragTransactionGeneration ?? 0) !== dragGen
            )
                return;
            this.abortActiveDragTransaction();
            dragTransactionEnded = true;
        };
        if (!endingAnchorDrag && !endingSidebearingDrag)
            this.resetInteractionState();
        this.resetDragTeardownFlags();
        this.lastPointDragShiftKey = null;
        this._pointDragPreserveHandlePositions = false;
        this._offCurveAltDragConstraint = null;
        this._smoothOnCurveAltDragConstraint = null;
        const altDuplicateDrag = this._pendingAltDuplicateDrag;
        this._pendingAltDuplicateDrag = null;
        this._proportionalNudgeDrag = null;
        const selectionResizeSnapshot = this.selectionResizeSnapshot;
        this.selectionResizeSnapshot = null;
        this._lastResizePointerClient = null;
        this.resetDragGestureState();
        this._lastDragSaveTime = 0;
        this._lastPropertyPanelUpdateTime = 0;
        this.cancelPendingDragMetricsUpdate();
        // If we ended a point drag with a close-path snap, or the dragged
        // endpoint landed exactly on its opposite endpoint, abort the normal
        // drag sync and perform the structural close instead.
        const sourcePoint =
            dragConnectionSourcePoint ||
            (this.selectedPoints.length === 1 ? this.selectedPoints[0] : null);
        const sourceEndpoint = sourcePoint
            ? this.getOpenPathEndpointRef(
                  sourcePoint.contourIndex,
                  sourcePoint.nodeIndex
              )
            : null;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const draggedContour = sourcePoint
            ? getEditableContour(
                  currentDrawingData?.shapes?.[sourcePoint.contourIndex]
              )
            : null;
        const draggedNode = sourcePoint
            ? draggedContour?.nodes?.[sourcePoint.nodeIndex]
            : null;
        const draggedPointMoved =
            !!dragStartPointPosition &&
            !!draggedNode &&
            (Math.abs(draggedNode.x - dragStartPointPosition.x) > 0.000001 ||
                Math.abs(draggedNode.y - dragStartPointPosition.y) > 0.000001);
        const endedOnCoincidentOpenEndpoint =
            wasDragging &&
            dragType === 'point' &&
            !!sourcePoint &&
            !!sourceEndpoint &&
            draggedPointMoved &&
            this._areOpenPathEndpointsCoincident(sourcePoint);
        if (
            (wasSnappedToClose && wasDragging && snappedEndpointTarget) ||
            endedOnCoincidentOpenEndpoint
        ) {
            let completed = false;
            try {
                if (!sourceEndpoint) return;
                // Don't end the drag transaction — reuse it so
                // drag + close appear as a single undo entry.
                this._hasMoved = false;
                this._preDragDesc = null;
                this._dragType = null;
                if (
                    endedOnCoincidentOpenEndpoint ||
                    (snappedEndpointTarget &&
                        sourceEndpoint.pathIndex ===
                            snappedEndpointTarget.pathIndex &&
                        sourceEndpoint.edge !== snappedEndpointTarget.edge)
                ) {
                    completed = this.closeOpenPathByMerge(
                        sourceEndpoint.shapeIndex,
                        true
                    );
                    return;
                }
                if (!snappedEndpointTarget) return;
                completed = this.completeOpenPathEndpointConnection(
                    sourceEndpoint,
                    snappedEndpointTarget,
                    {
                        reuseTransaction: true,
                        cascadeCoincidentConnections: true,
                        compileReason:
                            sourceEndpoint.pathIndex ===
                            snappedEndpointTarget.pathIndex
                                ? 'closing dragged open path'
                                : 'connecting dragged open paths'
                    }
                );
                return;
            } catch (error) {
                abortDragTransaction();
                reportRefusedEdit(error);
                this.syncCurrentExactDrawingDataFromModel();
                this.glyphCanvas.updatePropertyPanel();
                this.glyphCanvas.render();
            } finally {
                if (completed) endDragTransaction();
                else {
                    abortDragTransaction();
                    this.syncCurrentExactDrawingDataFromModel();
                }
                this.liveDragEditFunnel?.clearQueued?.();
                fontManager.clearLiveDragPreview?.({
                    recompile: !completed || dragTransactionReturnedNull
                });
                this._pointDragDeltaX = 0;
                this._componentDragDeltaX = 0;
                this._pendingSidebearingBackgroundDeltaX = 0;
                this._sidebearingAffectedGlyphNames = new Set();
                this._anchorAffectedGlyphNames = new Set();
                this.resetDragInteractionTail();
            }
            return;
        }
        // Update worker font cache after dragging ends
        if (wasDragging) {
            let commitPromise: Promise<void> | null = null;
            commitPromise = (async () => {
                let abortedInCatch = false;
                let syncedToYDoc = false;
                let preSerializedDirectDrawing: Babelfont.Layer | null = null;
                const hadMovedAtMouseUp = this._hasMoved;
                try {
                    await this.drainLiveDragRefreshBeforeCommit();
                    if ((this._dragTransactionGeneration ?? 0) !== dragGen)
                        return;
                    const dragChangeSource =
                        dragType === 'anchor'
                            ? 'mouse-drag-anchor'
                            : dragType === 'sidebearing'
                              ? 'mouse-drag-sidebearing'
                              : dragType === 'transform' &&
                                  selectionResizeSnapshot &&
                                  !selectionResizeSnapshot.includesGeometry &&
                                  selectionResizeSnapshot.includesAnchors
                                ? 'mouse-drag-anchor'
                                : 'mouse-drag-outline';
                    if (this._hasMoved && dragType === 'sidebearing') {
                        await this.refreshFinalSidebearingWorkerStateBeforeCommit();
                        if ((this._dragTransactionGeneration ?? 0) !== dragGen)
                            return;
                    }
                    // Flush the final saveDrawingData that throttling may have skipped
                    if (this._hasMoved && dragType !== 'guide') {
                        const commitSaveOptions = {
                            suppressCompile: true,
                            skipDirtyIndicator: true
                        };
                        if (
                            dragType === 'point' ||
                            dragType === 'component' ||
                            (dragType === 'transform' &&
                                selectionResizeSnapshot?.includesGeometry)
                        ) {
                            this.cancelPendingDragMetricsUpdate();
                            const needsVisibleMetricsForReadout =
                                this._metricsKeyEditedSide !== null ||
                                this.hasActiveMetricsKey('left') ||
                                this.hasActiveMetricsKey('right');
                            if (needsVisibleMetricsForReadout) {
                                const flushResult =
                                    this.flushPendingDragMetricsUpdate(
                                        dragChangeSource,
                                        true,
                                        true,
                                        dragDrawingId,
                                        commitSaveOptions
                                    );
                                if (
                                    flushResult &&
                                    typeof flushResult.then === 'function'
                                ) {
                                    preSerializedDirectDrawing =
                                        await flushResult;
                                    if (
                                        (this._dragTransactionGeneration ??
                                            0) !== dragGen
                                    )
                                        return;
                                }
                            } else {
                                this._pendingDragMetricsUpdate = false;
                                this._lastDragSaveTime = performance.now();
                                preSerializedDirectDrawing =
                                    await this.saveDrawingData(
                                        dragChangeSource,
                                        dragDrawingId,
                                        commitSaveOptions
                                    );
                                if (
                                    (this._dragTransactionGeneration ?? 0) !==
                                    dragGen
                                )
                                    return;
                            }
                        } else {
                            this._lastDragSaveTime = performance.now();
                            const saveResult = this.saveDrawingData(
                                dragChangeSource,
                                dragDrawingId,
                                commitSaveOptions
                            );
                            if (
                                saveResult &&
                                typeof saveResult.then === 'function'
                            ) {
                                preSerializedDirectDrawing = await saveResult;
                                if (
                                    (this._dragTransactionGeneration ?? 0) !==
                                    dragGen
                                )
                                    return;
                            }
                        }
                    }
                    // Only sync to Y.Doc if there was actual movement — avoids spurious undo entries
                    // from simple clicks on anchors/points/components that didn't move anything.
                    if (this._hasMoved) {
                        // Build post-drag description (drawingData already mutated — use coords-only)
                        let postDragDesc: string | undefined;
                        if (dragType === 'anchor')
                            postDragDesc = this._buildAnchorDesc(true);
                        else if (dragType === 'point')
                            postDragDesc = this._buildNodeDesc(true);
                        else if (dragType === 'component')
                            postDragDesc = this._buildComponentDesc(true);
                        else if (dragType === 'guide')
                            postDragDesc = this._buildGuideDesc(true);
                        else if (dragType === 'transform') {
                            postDragDesc =
                                this.buildSelectionResizeDescription(
                                    this.getSelectionTransformBounds()
                                ) ?? undefined;
                        } else if (dragType === 'sidebearing') {
                            const side = this.selectedSidebearingHandle?.side;
                            const sidebearingValue = side
                                ? this.getCurrentDirectSidebearing(side)
                                : null;
                            postDragDesc =
                                side && sidebearingValue !== null
                                    ? formatSidebearingHistoryValue(
                                          side,
                                          sidebearingValue
                                      )
                                    : undefined;
                        }
                        const normalizeDragDesc = (
                            value: string | null | undefined
                        ): string | null => {
                            if (!value) return null;
                            const colonIndex = value.indexOf(': ');
                            if (colonIndex >= 0)
                                return value.slice(colonIndex + 2);
                            return value;
                        };
                        const isNoOpDragByDescription =
                            normalizeDragDesc(preDragDesc) !== null &&
                            normalizeDragDesc(preDragDesc) ===
                                normalizeDragDesc(postDragDesc);
                        const hasLeftMetricsKeyPointDragDelta =
                            dragType === 'point' &&
                            Math.abs(this._pointDragDeltaX) > 0.01 &&
                            this.hasActiveMetricsKey('left');
                        const hasLeftMetricsKeyComponentDragDelta =
                            dragType === 'component' &&
                            Math.abs(this._componentDragDeltaX) > 0.01 &&
                            this.hasActiveMetricsKey('left');
                        const hasMetricsKeySideChange =
                            this._metricsKeyEditedSide !== null ||
                            hasLeftMetricsKeyPointDragDelta ||
                            hasLeftMetricsKeyComponentDragDelta;
                        const label =
                            dragType === 'anchor'
                                ? 'Drag anchor'
                                : dragType === 'slide-point'
                                  ? 'Move point along curve'
                                  : dragType === 'point'
                                    ? 'Drag point'
                                    : dragType === 'component'
                                      ? 'Drag component'
                                      : dragType === 'transform'
                                        ? 'Scale selection'
                                        : dragType === 'guide'
                                          ? 'Drag guide'
                                          : dragType === 'sidebearing' &&
                                              this.selectedSidebearingHandle
                                            ? getSidebearingTransactionLabel(
                                                  this.selectedSidebearingHandle
                                                      .side
                                              )
                                            : 'Drag';
                        if (altDuplicateDrag?.duplicated) {
                            this._propagateAltDuplicateToLinkedDrawings(
                                altDuplicateDrag.sourceShapeIndices,
                                altDuplicateDrag.totalDeltaX,
                                altDuplicateDrag.totalDeltaY
                            );
                            this.commitStructuralOutlineChange(
                                'Duplicate selection',
                                {
                                    reuseTransaction: true,
                                    layerTargets:
                                        this.getCurrentGlyphStructuralDrawingTargets(),
                                    compileChangeSource: 'mouse-drag-outline'
                                }
                            );
                            syncedToYDoc = true;
                        } else if (
                            isNoOpDragByDescription &&
                            !hasMetricsKeySideChange
                        ) {
                            // A drag moved during interaction but returned to the same
                            // effective value (e.g. point dragged out and back). Skip
                            // Yjs/history sync to avoid no-op history entries.
                        } else if (dragType === 'slide-point') {
                            this.commitStructuralOutlineChange(label, {
                                reuseTransaction: true,
                                compileChangeSource: 'mouse-drag-outline'
                            });
                            syncedToYDoc = true;
                        } else if (!(
                            dragType === 'guide' &&
                            draggedGuideScope === 'station'
                        )) {
                            // Encode the metrics-key edited side into newValue so
                            // inferSidebearingSideFromHistoryItem can detect it on undo.
                            const metricsKeySide =
                                this._metricsKeyEditedSide ||
                                this._metricsKeyInteractionSide ||
                                (hasLeftMetricsKeyPointDragDelta ||
                                hasLeftMetricsKeyComponentDragDelta
                                    ? 'left'
                                    : null);
                            this._metricsKeyEditedSide = null;
                            this._metricsKeyInteractionSide = null;
                            this._pointDragDeltaX = 0;
                            this._componentDragDeltaX = 0;
                            const encodedPostDesc =
                                metricsKeySide && postDragDesc !== undefined
                                    ? `${
                                          metricsKeySide === 'left'
                                              ? 'LEFT'
                                              : 'RIGHT'
                                      } ${postDragDesc}`
                                    : postDragDesc;
                            if (dragType === 'anchor') {
                                // Live prepare already mutated visible automatic
                                // dependents under runWithoutRecording. Do not
                                // rebuild the whole cascade again here — the
                                // scope:'all' closure below is the single
                                // commit-time rebuild (same as sidebearing).
                                this._anchorAffectedGlyphNames = new Set(
                                    this._anchorAffectedGlyphNames
                                );
                                const anchorCascadeDrawingId =
                                    this.getCurrentDrawingId() ??
                                    this.selectedDrawingId ??
                                    dragDrawingId;
                                const currentFont = fontManager.currentFont;
                                if (
                                    this._anchorAffectedGlyphNames.size > 0 &&
                                    anchorCascadeDrawingId &&
                                    Array.isArray(
                                        currentFont?.babelfontData?.glyphs
                                    )
                                ) {
                                    this.syncDrawingTargetsToCanonicalStorage(
                                        this.collectMatchingDrawingWorkerReplayTargets(
                                            this._anchorAffectedGlyphNames,
                                            anchorCascadeDrawingId
                                        ),
                                        {
                                            contextLabel:
                                                'anchor cascade drawings',
                                            requireNonEmpty: true,
                                            throwOnError: true
                                        }
                                    );
                                }
                            }
                            const parsed = this.parseGlyphStack();
                            const activeGlyphName =
                                parsed.length > 0
                                    ? parsed[parsed.length - 1].glyphName
                                    : this.glyphCanvas.getCurrentGlyphName();
                            const activeDrawingId =
                                this.getCurrentDrawingId() ??
                                this.selectedDrawingId ??
                                dragDrawingId;
                            const sourceTarget =
                                activeDrawingId && activeGlyphName
                                    ? [
                                          {
                                              glyphName: activeGlyphName,
                                              layerId: activeDrawingId
                                          }
                                      ]
                                    : [];
                            // Derive edit kinds from drag type and selection state
                            const hasGeometryInSelection =
                                !!selectionResizeSnapshot?.includesGeometry;
                            const hasAnchorInSelection = !!(
                                selectionResizeSnapshot?.includesAnchors ??
                                this.selectedAnchors.length > 0
                            );
                            const hasComponentInSelection = !!(
                                selectionResizeSnapshot?.components?.length ??
                                this.selectedComponents.length > 0
                            );
                            const dragEditKinds = deriveEditKindsFromDrag(
                                dragType,
                                hasGeometryInSelection,
                                hasAnchorInSelection,
                                hasComponentInSelection
                            );
                            const pendingSidebearingSync =
                                dragType === 'sidebearing'
                                    ? this._pendingSidebearingCommitSync
                                    : null;
                            let changedDrawingTargets: Array<{
                                glyphName: string;
                                layerId: string;
                            }>;
                            let workerReplayTargets: Array<{
                                glyphName: string;
                                layerId: string;
                            }>;
                            let sourceDrawingWasRecomposed =
                                !!pendingSidebearingSync;
                            if (pendingSidebearingSync) {
                                // Reuse the single scope:'all' closure from
                                // refreshFinal — do not recompute on mouseup.
                                changedDrawingTargets =
                                    pendingSidebearingSync.changedDrawingTargets;
                                workerReplayTargets =
                                    pendingSidebearingSync.workerReplayTargets;
                            } else {
                                const closure =
                                    this.computeRecompositionClosure({
                                        sourceTargets: sourceTarget,
                                        editKinds: dragEditKinds,
                                        scope: 'all'
                                    });
                                const sourceTargetKey = sourceTarget[0]
                                    ? `${sourceTarget[0].glyphName}\0${sourceTarget[0].layerId}`
                                    : null;
                                if (
                                    sourceTargetKey &&
                                    closure.recomposeTargets.some(
                                        (t) =>
                                            `${t.glyphName}\0${t.layerId}` ===
                                            sourceTargetKey
                                    )
                                ) {
                                    sourceDrawingWasRecomposed = true;
                                }
                                ({
                                    changedDrawingTargets,
                                    workerReplayTargets
                                } = resolveDrawingSyncTargetsFromClosure(
                                    closure,
                                    sourceTarget,
                                    dragType === 'anchor'
                                        ? this._lastLiveAnchorRecomposeTargets
                                        : []
                                ));
                            }
                            if (dragType === 'sidebearing')
                                this.applyPendingSidebearingBackgroundTranslation();
                            this._syncCurrentGlyphToYDoc(
                                label,
                                preDragDesc ?? undefined,
                                encodedPostDesc,
                                metricsKeySide,
                                {
                                    changedDrawingTargets,
                                    workerReplayTargets,
                                    sourceDrawingIsRecomposed:
                                        sourceDrawingWasRecomposed,
                                    preSerializedDirectDrawing:
                                        sourceDrawingWasRecomposed
                                            ? null
                                            : preSerializedDirectDrawing,
                                    fallbackDrawingId: dragDrawingId
                                },
                                this.getCommittedCompileMetadata(
                                    dragChangeSource
                                )
                            );
                            syncedToYDoc = true;
                        }
                    }
                    endDragTransaction();
                    // PM-234: Defer property panel DOM rebuild to the next rAF
                    // so handleCommittedChangeRefresh posts compileEditingCached
                    // on the first microtask.
                    if (typeof requestAnimationFrame === 'function') {
                        const gcRef = this.glyphCanvas;
                        requestAnimationFrame(() => {
                            if (gcRef && gcRef.canvas?.isConnected !== false) {
                                gcRef.updatePropertyPanel?.();
                            }
                        });
                    } else {
                        this.glyphCanvas?.updatePropertyPanel?.();
                    }
                    if (dragType === 'guide') {
                        const handle = this.selectedGuideHandle;
                        const station = this.getRootStationModel();
                        const drawingModel = this.getCurrentDrawingModel();
                        const guide = handle
                            ? handle.scope === 'station'
                                ? station?.guides?.[handle.index]
                                : drawingModel?.guides?.[handle.index]
                            : undefined;
                        notifyGuidePositionCommitted(
                            guide,
                            handle,
                            station?.id
                        );
                    } else if (dragType === 'slide-point') {
                        const currentGlyphModel = this.getCurrentGlyphModel();
                        this.dispatchStandaloneGlyphChanged(
                            currentGlyphModel?.name
                        );
                    }
                } catch (error) {
                    if ((this._dragTransactionGeneration ?? 0) !== dragGen)
                        return;
                    abortedInCatch = true;
                    abortDragTransaction();
                    if (endingSidebearingDrag)
                        this.revertLiveSidebearingSessionAdvances();
                    recoverRefusedEdit(this, error, { reportBeforeSync: true });
                } finally {
                    if (this._activeDragCommitPromise === commitPromise)
                        this._activeDragCommitPromise = null;
                    if (
                        (this._dragTransactionGeneration ?? 0) === dragGen ||
                        abortedInCatch
                    ) {
                        // Always clear the worker overlay after Yjs so drag-2 cannot
                        // inherit a prior physical generation (sidebearing + anchor).
                        // When a compiling drag ends without committing to Yjs (no-op
                        // return, aborted/refused edit, or empty transaction), recompile
                        // from authoritative worker Yjs so this window does not stay on
                        // the stale live-preview font while linked windows revert.
                        const committedToYDoc =
                            syncedToYDoc &&
                            !abortedInCatch &&
                            !dragTransactionReturnedNull;
                        fontManager.clearLiveDragPreview({
                            recompile:
                                hadMovedAtMouseUp &&
                                dragType !== 'guide' &&
                                !committedToYDoc,
                            skipWorkerClear:
                                committedToYDoc &&
                                window.fontCompilation?.isSharedMemoryUnifiedMode?.() ===
                                    true
                        });
                        this._pointDragDeltaX = 0;
                        this._componentDragDeltaX = 0;
                        this._pendingSidebearingBackgroundDeltaX = 0;
                        this._sidebearingAffectedGlyphNames = new Set();
                        this._anchorAffectedGlyphNames = new Set();
                        // End sessions only after drain/Yjs/overlay clear.
                        this.isDraggingAnchor = false;
                        this.resetLiveAnchorRefreshState();
                        this.isDraggingSidebearing = false;
                        this.resetLiveSidebearingRefreshState({
                            preservePendingBboxAnchor:
                                !abortedInCatch &&
                                endingSidebearingDrag &&
                                this._hasMoved
                        });
                        this.resetDragInteractionTail();
                    }
                }
            })();
            this._activeDragCommitPromise = commitPromise;
            await commitPromise;
        }
    }
    get draggingSomething() {
        return (
            this.active &&
            (Boolean(this.draggingPenPoint) ||
                Boolean(this.activePenDrag) ||
                Boolean(this.activePenThicknessDrag) ||
                (this._interactionState?.kind ?? 'idle') !== 'idle')
        );
    }
    // In outline editor mode, check for hovered components, anchors and points first (unless in preview mode), then other glyphs
    performHitDetection(e: MouseEvent | null): void {
        if (!(this.active && this.drawingData && !this.isPreviewMode)) return;
        if (this.glyphCanvas.stackPreviewAnimator.shouldRenderStackPreview())
            return;
        if (e && this.altKeyPressed !== e.altKey) {
            // Keydown can miss Alt while Cmd is held. The pointer event is
            // the other source, and it has to refresh the cut badge immediately.
            this.setAltKeyPressed(e.altKey);
        }
        if (e && this.shiftKeyPressed !== e.shiftKey) {
            this.shiftKeyPressed = e.shiftKey;
        }
        if (this.isPenEditModifier(e || undefined)) {
            this.updateHoveredPenEditTarget();
            if (this.hoveredPenTarget || this.hoveredPenAddPreview) {
                const keepTarget = this.hoveredPenTarget;
                const keepPreview = this.hoveredPenAddPreview;
                this.clearHoverState(true);
                this.hoveredPenTarget = keepTarget;
                this.hoveredPenAddPreview = keepPreview;
                return;
            }
        } else {
            this.hoveredPenTarget = null;
            this.hoveredPenAddPreview = null;
        }
        this.updateHoveredGuideHandle();
        this.updateHoveredResizeHandle();
        if (this.hoveredResizeHandle) {
            const keep = this.hoveredResizeHandle;
            this.clearHoverState(true);
            this.hoveredResizeHandle = keep;
            return;
        }
        this.updateHoveredPenPointHandle();
        if (this.hoveredPenPointHandle) {
            const keep = this.hoveredPenPointHandle;
            this.clearHoverState(true);
            this.hoveredPenPointHandle = keep;
            return;
        }
        this.updateHoveredSidebearingHandle();
        this.updateHoveredComponent();
        this.updateHoveredPointAndAnchor();
        this.yieldComponentHoverToOutlineChrome();
        this.updateHoveredAddPointPreview();
        this.updateHoveredCommandCurvePreview();
    }
    cursorStyle(): string | null {
        if (!this.active) return null;
        if (this.hoveredResizeHandle) {
            this.canvas!.style.cursor = this.hoveredResizeHandle.cursor;
            return null;
        }
        if (this.activePenThicknessDrag) {
            this.canvas!.style.cursor = 'move';
            return null;
        }
        if (this.activePenDrag || this.hoveredPenTarget) {
            this.canvas!.style.cursor = this.activePenDrag
                ? 'grabbing'
                : 'grab';
            return null;
        }
        if (this.hoveredPenAddPreview) {
            this.canvas!.style.cursor = 'crosshair';
            return null;
        }
        if (this.hoveredPenPointHandle || this.draggingPenPoint) {
            this.canvas!.style.cursor = this.draggingPenPoint
                ? 'grabbing'
                : 'grab';
            return null;
        }
        if (
            this.cmdKeyPressed &&
            !this.altKeyPressed &&
            this.hoveredAddPointPreview
        ) {
            this.canvas!.style.cursor = 'crosshair';
            return null;
        }
        if (
            this.activeEditTool === 'insert' &&
            this.isInsertArmed() &&
            !this.cmdKeyPressed
        ) {
            this.canvas!.style.cursor = 'crosshair';
            return null;
        }
        if (
            this.activeEditTool === 'convert' &&
            this.isConvertArmed() &&
            !this.altKeyPressed
        ) {
            this.canvas!.style.cursor = 'crosshair';
            return null;
        }
        if (this.isCutArmed() && !this.altKeyPressed) {
            this.canvas!.style.cursor = 'crosshair';
            return null;
        }
        if (this.shouldShowCommandCutCrosshair()) {
            this.canvas!.style.cursor = 'crosshair';
            return null;
        }
        if (this.shouldShowCommandPathCrosshair()) {
            this.canvas!.style.cursor = 'crosshair';
            return null;
        }
        if (
            this.selectedDrawingId &&
            this.drawingData &&
            !this.isPreviewMode &&
            (this.hoveredGuideHandle !== null ||
                this.hoveredSidebearingHandle !== null ||
                this.hoveredComponentIndex !== null ||
                this.hoveredPointIndex ||
                this.hoveredAnchorIndex !== null ||
                this.hoveredAddPointPreview !== null ||
                this.hoveredCommandCurvePreview !== null)
        )
            this.canvas!.style.cursor = 'pointer';
        else if (this.hoveredGlyphIndex !== -1) {
            // Hovering over another glyph in editing mode
            this.canvas!.style.cursor = 'pointer';
        } else this.canvas!.style.cursor = 'default';
        return null;
    }
    _findHoveredItem<T, U>(
        items: T[],
        getCoords: (item: T) => { x: number; y: number } | null,
        getValue: (item: T) => U,
        hitRadius: number = 10
    ): U | null {
        if (!this.drawingData || !items) return null;
        const { glyphX, glyphY } = this.transformMouseToComponentSpace();
        const scaledHitRadius =
            hitRadius / this.glyphCanvas.viewportManager!.scale;
        // Find the closest item within hit radius (not just the first backwards hit)
        let bestDist = Infinity;
        let bestValue: U | null = null;
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            const coords = getCoords(item);
            if (coords) {
                const dist = Math.sqrt(
                    (coords.x - glyphX) ** 2 + (coords.y - glyphY) ** 2
                );
                if (dist <= scaledHitRadius && dist <= bestDist) {
                    bestDist = dist;
                    bestValue = getValue(item);
                }
            }
        }
        return bestValue;
    }
    private transformMouseToRootSpace(): { glyphX: number; glyphY: number } {
        return this.glyphCanvas.toGlyphLocal(
            this.glyphCanvas.mouseX,
            this.glyphCanvas.mouseY
        );
    }
    updateHoveredResizeHandle(): void {
        if (
            !this.active ||
            !this.selectedDrawingId ||
            !this.drawingData ||
            this.isPreviewMode
        ) {
            this.hoveredResizeHandle = null;
            return;
        }
        const foundHandle = this._findHoveredItem(
            this.getVisibleSelectionResizeHandles(),
            (handle) => ({ x: handle.x, y: handle.y }),
            (handle) => handle,
            14
        );
        if (foundHandle?.key !== this.hoveredResizeHandle?.key) {
            this.hoveredResizeHandle = foundHandle;
            this.glyphCanvas.render();
        }
    }
    updateHoveredGuideHandle(): void {
        const visibleGuides = this.getVisibleGuides();
        const { glyphX: rootGlyphX, glyphY: rootGlyphY } =
            this.transformMouseToRootSpace();
        const scaledHitRadius = 20 / this.glyphCanvas.viewportManager!.scale;
        let bestDist = Infinity;
        let foundGuideHandle: GuideHandle | null = null;
        for (const guide of visibleGuides) {
            const dist = Math.sqrt(
                (guide.rootX - rootGlyphX) ** 2 +
                    (guide.rootY - rootGlyphY) ** 2
            );
            if (dist <= scaledHitRadius && dist < bestDist) {
                bestDist = dist;
                foundGuideHandle = {
                    scope: guide.scope,
                    index: guide.index
                };
            }
        }
        if (!sameGuideHandle(foundGuideHandle, this.hoveredGuideHandle)) {
            this.hoveredGuideHandle = foundGuideHandle;
            this.glyphCanvas.render();
        }
    }
    updateHoveredSidebearingHandle(): void {
        const visibleHandles = this.getVisibleSidebearingHandles().filter(
            (handle) => handle.editable
        );
        const foundHandle = this._findHoveredItem(
            visibleHandles,
            (handle) => ({ x: handle.x, y: handle.y }),
            (handle) => ({
                side: handle.side,
                editable: handle.editable
            }),
            this.getSidebearingHandleRadiusScreen()
        );
        if (
            !this.sameSidebearingHandle(
                foundHandle,
                this.hoveredSidebearingHandle
            )
        ) {
            this.hoveredSidebearingHandle = foundHandle;
            this.glyphCanvas.render();
        }
    }
    updateHoveredComponent(): void {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData || !currentDrawingData.shapes) return;
        // First, check for hovering near component origins, which take priority.
        const components = currentDrawingData.shapes
            .map((shape: Babelfont.Shape, index: number) => ({
                shape,
                index
            }))
            .filter(
                (item: { shape: Babelfont.Shape; index: number }) =>
                    'Component' in item.shape || 'reference' in item.shape
            );
        const getComponentOrigin = (item: {
            shape: Babelfont.Shape;
            index: number;
        }) => {
            // Handle both nested { Component: { reference, transform } } and flat { reference, transform }
            let transform;
            if ('Component' in item.shape) {
                transform =
                    (item.shape as any).Component.transform ||
                    identityDecomposed();
            } else if ('reference' in item.shape) {
                transform =
                    (item.shape as any).transform || identityDecomposed();
            } else transform = identityDecomposed();
            const transformArray = Array.isArray(transform)
                ? transform
                : DecomposedAffineTransform.toAffine(transform);
            return { x: transformArray[4] || 0, y: transformArray[5] || 0 };
        };
        let foundComponentIndex: number | null = this._findHoveredItem(
            components,
            getComponentOrigin,
            (item) => item.index,
            20 // Larger hit radius for origin marker
        );
        // If no origin was hovered, proceed with path-based hit testing.
        if (foundComponentIndex === null) {
            const { glyphX, glyphY } = this.transformMouseToComponentSpace();
            for (
                let index = 0;
                index < currentDrawingData.shapes.length;
                index++
            ) {
                const shape = currentDrawingData.shapes[index];
                // Check for both nested { Component: { reference, ... } } and flat { reference, ... }
                const isComponent =
                    'Component' in shape || 'reference' in shape;
                if (
                    isComponent &&
                    this._isPointInComponent(shape, glyphX, glyphY)
                )
                    foundComponentIndex = index;
            }
        }
        if (foundComponentIndex !== this.hoveredComponentIndex) {
            this.hoveredComponentIndex = foundComponentIndex;
            this.glyphCanvas.render();
        }
    }
    _isPointInComponent(
        shape: Babelfont.Shape,
        glyphX: number,
        glyphY: number
    ): boolean {
        // Handle both nested { Component: { ... } } and flat { reference, ... } structures
        const isNested = 'Component' in shape;
        const componentData = isNested ? (shape as any).Component : shape;
        if (!('reference' in componentData)) return false;
        const transformRaw = componentData.transform;
        const transform = !transformRaw
            ? [1, 0, 0, 1, 0, 0]
            : Array.isArray(transformRaw)
              ? transformRaw
              : DecomposedAffineTransform.toAffine(transformRaw);
        // Ensure transform is always an array with 6 elements
        const transformArray: Transform = (
            Array.isArray(transform) && transform.length >= 6
                ? transform
                : [1, 0, 0, 1, 0, 0]
        ) as Transform;
        // Collect all outline shapes with their accumulated transforms
        // This allows proper counter detection via nonzero winding rule
        const collectOutlineShapes = (
            shapes: Babelfont.Shape[],
            parentTransform: Transform = [1, 0, 0, 1, 0, 0]
        ): Array<{ nodes: any[]; transform: Transform; closed: boolean }> => {
            const outlineShapes: Array<{
                nodes: any[];
                transform: Transform;
                closed: boolean;
            }> = [];
            for (const componentShape of shapes) {
                // Handle both nested { Component: { reference, transform, layerData } } and flat { reference, transform, layerData }
                const isNestedComp = 'Component' in componentShape;
                const compData = isNestedComp
                    ? (componentShape as any).Component
                    : componentShape;
                if ('reference' in compData) {
                    const nestedTransformRaw = compData.transform || [
                        1, 0, 0, 1, 0, 0
                    ];
                    const nestedTransform = Array.isArray(nestedTransformRaw)
                        ? nestedTransformRaw
                        : DecomposedAffineTransform.toAffine(
                              nestedTransformRaw
                          );
                    const nestedTransformArray: Transform = (
                        Array.isArray(nestedTransform) &&
                        nestedTransform.length >= 6
                            ? nestedTransform
                            : [1, 0, 0, 1, 0, 0]
                    ) as Transform;
                    // Multiply matrices to combine transforms
                    // Transform format: [a, b, c, d, tx, ty] where matrix is:
                    // | a  c  tx |
                    // | b  d  ty |
                    // | 0  0   1 |
                    const combinedTransform: Transform = [
                        parentTransform[0] * nestedTransformArray[0] +
                            parentTransform[2] * nestedTransformArray[1],
                        parentTransform[1] * nestedTransformArray[0] +
                            parentTransform[3] * nestedTransformArray[1],
                        parentTransform[0] * nestedTransformArray[2] +
                            parentTransform[2] * nestedTransformArray[3],
                        parentTransform[1] * nestedTransformArray[2] +
                            parentTransform[3] * nestedTransformArray[3],
                        parentTransform[0] * nestedTransformArray[4] +
                            parentTransform[2] * nestedTransformArray[5] +
                            parentTransform[4],
                        parentTransform[1] * nestedTransformArray[4] +
                            parentTransform[3] * nestedTransformArray[5] +
                            parentTransform[5]
                    ];
                    const nestedShapes = compData.layerData?.shapes;
                    const nested = nestedShapes
                        ? collectOutlineShapes(nestedShapes, combinedTransform)
                        : [];
                    if (nested.length) outlineShapes.push(...nested);
                    else {
                        const reference =
                            typeof compData.reference === 'string'
                                ? compData.reference
                                : '';
                        for (const leaf of placeholderContoursForReference(
                            reference
                        )) {
                            if (!leaf.nodes.length) continue;
                            outlineShapes.push({
                                nodes: leaf.nodes,
                                transform: combinedTransform,
                                closed: leaf.closed
                            });
                        }
                    }
                } else {
                    const contour = getEditableContour(componentShape);
                    if (contour?.nodes.length) {
                        outlineShapes.push({
                            nodes: contour.nodes,
                            transform: parentTransform,
                            closed: contour.closed
                        });
                    }
                }
            }
            return outlineShapes;
        };
        // Collect all shapes from the component hierarchy
        const shapeIsNested = 'Component' in shape;
        const shapeComponentData = shapeIsNested
            ? (shape as any).Component
            : shape;
        const drawingData = shapeComponentData.layerData;
        let outlineShapes = collectOutlineShapes(drawingData?.shapes || []);
        if (outlineShapes.length === 0) {
            const reference =
                typeof componentData.reference === 'string'
                    ? componentData.reference
                    : '';
            outlineShapes = placeholderContoursForReference(reference)
                .filter((leaf) => leaf.nodes.length > 0)
                .map((leaf) => ({
                    nodes: leaf.nodes,
                    transform: [1, 0, 0, 1, 0, 0] as Transform,
                    closed: leaf.closed
                }));
        }
        if (outlineShapes.length === 0) return false;
        // Build a single combined path with all contours
        // This allows the canvas nonzero winding rule to properly handle counters
        const combinedPath = new Path2D();
        for (const {
            nodes,
            transform: nestedTransform,
            closed
        } of outlineShapes) {
            // Create a path for this shape
            const shapePath = new Path2D();
            this.glyphCanvas.renderer!.buildPathFromNodes(
                nodes,
                closed,
                shapePath
            );
            if (closed) shapePath.closePath();
            // Apply the accumulated transform to this shape's path
            const matrix = new DOMMatrix([
                nestedTransform[0],
                nestedTransform[1],
                nestedTransform[2],
                nestedTransform[3],
                nestedTransform[4],
                nestedTransform[5]
            ]);
            // Add the transformed path to the combined path
            combinedPath.addPath(shapePath, matrix);
        }
        // Now do a single hit test on the combined path with the component's transform
        this.glyphCanvas.ctx!.save();
        this.glyphCanvas.ctx!.setTransform(1, 0, 0, 1, 0, 0);
        this.glyphCanvas.ctx!.transform(
            transformArray[0],
            transformArray[1],
            transformArray[2],
            transformArray[3],
            transformArray[4],
            transformArray[5]
        );
        // Calculate scale for hit tolerance
        const scaleX = Math.sqrt(
            transformArray[0] * transformArray[0] +
                transformArray[1] * transformArray[1]
        );
        const scaleY = Math.sqrt(
            transformArray[2] * transformArray[2] +
                transformArray[3] * transformArray[3]
        );
        const scale = Math.max(scaleX, scaleY);
        const totalScale = this.glyphCanvas.viewportManager!.scale * scale;
        this.glyphCanvas.ctx!.lineWidth =
            APP_SETTINGS.OUTLINE_EDITOR.HIT_TOLERANCE / totalScale;
        // Use both fill and stroke for hit detection
        const isInPath =
            this.glyphCanvas.ctx!.isPointInPath(combinedPath, glyphX, glyphY) ||
            this.glyphCanvas.ctx!.isPointInStroke(combinedPath, glyphX, glyphY);
        this.glyphCanvas.ctx!.restore();
        return isInPath;
    }
    private findClosestNodeHit(
        currentDrawingData: { shapes?: Babelfont.Shape[] } | null | undefined,
        x: number,
        y: number,
        scaledHitRadius: number,
        onCurveBias: number,
        preferLaterOnTie: boolean
    ): { point: Point | null; dist: number } {
        let point: Point | null = null;
        let bestDist = Infinity;
        let bestScore = Infinity;
        currentDrawingData?.shapes?.forEach(
            (shape: Babelfont.Shape, contourIndex: number) => {
                const contour = getEditableContour(shape);
                if (!contour?.nodes?.length) return;
                contour.nodes.forEach(
                    (node: Babelfont.Node, nodeIndex: number) => {
                        // Closed contours do not expose a Move start node in the editor.
                        if (node.nodetype === 'Move' && contour.closed) return;
                        const dist = Math.hypot(node.x - x, node.y - y);
                        if (dist > scaledHitRadius) return;
                        const score = isOnCurveNode(node)
                            ? dist
                            : dist + onCurveBias;
                        const isBetterTie =
                            score === bestScore &&
                            (dist < bestDist ||
                                (preferLaterOnTie &&
                                    dist === bestDist &&
                                    (!point ||
                                        contourIndex > point.contourIndex ||
                                        (contourIndex === point.contourIndex &&
                                            nodeIndex > point.nodeIndex))));
                        if (score < bestScore || isBetterTie) {
                            bestScore = score;
                            bestDist = dist;
                            point = { contourIndex, nodeIndex };
                        }
                    }
                );
            }
        );
        return { point, dist: bestDist };
    }
    updateHoveredPointAndAnchor(): void {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const scale = Math.max(this.glyphCanvas.viewportManager!.scale, 0.001);
        const { glyphX, glyphY } = this.transformMouseToComponentSpace();
        const nodeHitRadius = this.getNodeHitRadiusScreen() / scale;
        const onCurveBias =
            APP_SETTINGS.OUTLINE_EDITOR.ON_CURVE_HIT_PREFERENCE / scale;
        let { point: bestPoint, dist: bestPointDist } = this.findClosestNodeHit(
            currentDrawingData,
            glyphX,
            glyphY,
            nodeHitRadius,
            onCurveBias,
            true
        );
        let bestAnchorIndex: number | null = null;
        let bestAnchorDist = Infinity;
        this.refreshTransientAnchors();
        const transientHit = this.hitTransientAnchor(glyphX, glyphY, scale);
        if (transientHit) {
            bestPoint = null;
            bestAnchorIndex = null;
        }
        const transientChanged =
            transientHit?.name !== this.hoveredTransientAnchor?.name ||
            transientHit?.x !== this.hoveredTransientAnchor?.x ||
            transientHit?.y !== this.hoveredTransientAnchor?.y;
        if (currentDrawingData?.anchors?.length && !transientHit) {
            currentDrawingData.anchors.forEach(
                (anchor: Babelfont.Anchor, index: number) => {
                    const dist = Math.hypot(
                        anchor.x - glyphX,
                        anchor.y - glyphY
                    );
                    const anchorHitRadius =
                        this.getAnchorHitRadiusScreen(
                            this.anchorSharesLocationWithNode(
                                anchor.x,
                                anchor.y
                            ),
                            this.isAnchorOnVerticalMetric(anchor.x, anchor.y)
                        ) / scale;
                    if (dist <= anchorHitRadius && dist < bestAnchorDist) {
                        bestAnchorDist = dist;
                        bestAnchorIndex = index;
                    }
                }
            );
        }
        // Closest-wins mutual exclusion between nodes and anchors.
        if (bestPoint !== null && bestAnchorIndex !== null) {
            if (bestAnchorDist < bestPointDist) bestPoint = null;
            else bestAnchorIndex = null;
        }
        let bestSegment: HoveredPathSegment | null = null;
        if (!transientHit && bestPoint === null && bestAnchorIndex === null) {
            const hit = this.findClosestPathSegmentHit();
            if (hit) {
                const endZone =
                    APP_SETTINGS.OUTLINE_EDITOR.SEGMENT_HOVER_END_ZONE;
                const t = hit.projection.t;
                const startPoint = hit.descriptor.points[0];
                const endPoint =
                    hit.descriptor.points[hit.descriptor.points.length - 1];
                const distToStart = Math.hypot(
                    startPoint.x - glyphX,
                    startPoint.y - glyphY
                );
                const distToEnd = Math.hypot(
                    endPoint.x - glyphX,
                    endPoint.y - glyphY
                );
                const hoveredSegment = {
                    shapeIndex: hit.shapeIndex,
                    segmentId: hit.descriptor.segmentId,
                    type: hit.descriptor.type,
                    startNodeIndex: hit.descriptor.startNodeIndex,
                    endNodeIndex: hit.descriptor.endNodeIndex,
                    controlNodeIndices: [...hit.descriptor.controlNodeIndices]
                };
                // End-zone hits only count as node hover when the pointer
                // is actually within the node pick radius. Segment hit
                // radius is larger, so a distant cmd-hover must not steal
                // metric snap by pretending an endpoint is hovered.
                if (t <= endZone && distToStart <= nodeHitRadius) {
                    bestPoint = {
                        contourIndex: hit.shapeIndex,
                        nodeIndex: hit.descriptor.startNodeIndex
                    };
                } else if (t >= 1 - endZone && distToEnd <= nodeHitRadius) {
                    bestPoint = {
                        contourIndex: hit.shapeIndex,
                        nodeIndex: hit.descriptor.endNodeIndex
                    };
                } else bestSegment = hoveredSegment;
            }
        }
        const pointChanged = !pointsEqual(bestPoint, this.hoveredPointIndex);
        const anchorChanged = bestAnchorIndex !== this.hoveredAnchorIndex;
        const segmentChanged = !hoveredPathSegmentsEqual(
            bestSegment,
            this.hoveredPathSegment
        );
        if (
            pointChanged ||
            anchorChanged ||
            segmentChanged ||
            transientChanged
        ) {
            this.hoveredPointIndex = bestPoint;
            this.hoveredAnchorIndex = transientHit ? null : bestAnchorIndex;
            this.hoveredTransientAnchor = transientHit;
            this.hoveredPathSegment = bestSegment;
            this.glyphCanvas.render();
            if (this.cmdKeyPressed || this.altKeyPressed || this.isCutArmed())
                this.notifyEditToolsChanged();
        }
    }
    updateHoveredAnchor(): void {
        this.updateHoveredPointAndAnchor();
    }
    private nudgeSelectedTransientAnchor(dx: number, dy: number): void {
        const selected = this.selectedTransientAnchor;
        if (!selected || (dx === 0 && dy === 0)) return;
        selected.x += dx;
        selected.y += dy;
        this.rememberTransientAnchor(selected);
        this.glyphCanvas.render();
        this.scheduleTransientAnchorKeyboardCommit();
    }
    private getArrowKeyNudgeDelta(e: KeyboardEvent): {
        dx: number;
        dy: number;
    } | null {
        const multiplier =
            e.shiftKey && (e.metaKey || e.ctrlKey) ? 100 : e.shiftKey ? 10 : 1;
        if (e.key === 'ArrowLeft') return { dx: -multiplier, dy: 0 };
        if (e.key === 'ArrowRight') return { dx: multiplier, dy: 0 };
        if (e.key === 'ArrowUp') return { dx: 0, dy: multiplier };
        if (e.key === 'ArrowDown') return { dx: 0, dy: -multiplier };
        return null;
    }
    private getTransientKeyboardCommitState(): TransientKeyboardCommitState {
        return (
            this._transientKeyboardCommitState ?? {
                kind: 'idle',
                generation: 0
            }
        );
    }
    private scheduleTransientAnchorKeyboardCommit(): void {
        const selected = this.selectedTransientAnchor;
        const drawing = this.getCurrentDrawingModel();
        const glyph = this.getCurrentGlyphModel();
        const stationId = drawing?.station?.master;
        if (!selected || !glyph?.name || !drawing?.id || !stationId) return;
        const pending: PendingTransientKeyboardCommit = {
            pluginId: selected.pluginId,
            name: selected.name,
            x: selected.x,
            y: selected.y,
            defaultX: selected.defaultX,
            glyphName: glyph.name,
            drawingId: drawing.id,
            stationId,
            expectedFont: fontManager.currentFont,
            expectedBridge: window.patchSyncEngine
        };
        const state = this.getTransientKeyboardCommitState();
        if (state.kind === 'scheduled') window.clearTimeout(state.timer);
        const generation = state.generation + 1;
        const timer = window.setTimeout(() => {
            void this.commitPendingTransientAnchor(generation);
        }, APP_SETTINGS.KEYBOARD_PREVIEW_COMMIT_DEBOUNCE);
        this._transientKeyboardCommitState = {
            kind: 'scheduled',
            generation,
            timer,
            pending
        };
    }
    hasPendingTransientAnchorKeyboardCommit(): boolean {
        return (
            this.getTransientKeyboardCommitState().kind !== 'idle' ||
            this._transientKeyboardCommitPromise !== null
        );
    }
    async flushTransientAnchorKeyboardCommitAsync(): Promise<void> {
        const state = this.getTransientKeyboardCommitState();
        if (state.kind === 'scheduled') {
            window.clearTimeout(state.timer);
            const generation = state.generation + 1;
            this._transientKeyboardCommitState = {
                kind: 'committing',
                generation,
                pending: state.pending
            };
            await this.commitPendingTransientAnchor(generation);
            return;
        }
        if (this._transientKeyboardCommitPromise) {
            await this._transientKeyboardCommitPromise;
        }
    }
    private flushTransientAnchorKeyboardCommit(): void {
        void this.flushTransientAnchorKeyboardCommitAsync();
    }
    private cancelTransientAnchorKeyboardCommit(): void {
        const state = this.getTransientKeyboardCommitState();
        if (state.kind === 'scheduled') window.clearTimeout(state.timer);
        this._transientKeyboardCommitState = {
            kind: 'idle',
            generation: state.generation + 1
        };
    }
    private async commitPendingTransientAnchor(
        generation: number
    ): Promise<void> {
        const state = this.getTransientKeyboardCommitState();
        if (state.kind === 'idle' || state.generation !== generation) return;
        const pending = state.pending;
        if (
            (pending.expectedFont !== undefined &&
                fontManager.currentFont !== pending.expectedFont) ||
            (pending.expectedBridge !== undefined &&
                window.patchSyncEngine !== pending.expectedBridge)
        ) {
            this._transientKeyboardCommitState = { kind: 'idle', generation };
            return;
        }
        this._transientKeyboardCommitState = {
            kind: 'committing',
            generation,
            pending
        };
        const commitPromise = (async () => {
            try {
                await commitTransientAnchor(pending);
            } catch (error) {
                console.warn('Failed to commit transient anchor:', error);
                if (
                    this.getTransientKeyboardCommitState().generation ===
                    generation
                ) {
                    this._transientKeyboardCommitState = {
                        kind: 'idle',
                        generation
                    };
                }
                reportRefusedEdit(error);
                this.reloadTransientAnchors();
                return;
            }
            if (
                this.getTransientKeyboardCommitState().generation !== generation
            )
                return;
            this._transientKeyboardCommitState = { kind: 'idle', generation };
            this.reloadTransientAnchors();
        })();
        this._transientKeyboardCommitPromise = commitPromise;
        try {
            await commitPromise;
        } finally {
            if (this._transientKeyboardCommitPromise === commitPromise) {
                this._transientKeyboardCommitPromise = null;
            }
        }
    }
    private rememberTransientAnchor(anchor: TransientAnchor): void {
        const stored = this._transientAnchors.find(
            (item) =>
                item.pluginId === anchor.pluginId && item.name === anchor.name
        );
        if (!stored) {
            this._transientAnchors = [...this._transientAnchors, { ...anchor }];
            return;
        }
        stored.x = anchor.x;
        stored.y = anchor.y;
    }
    private syncTransientAnchorChrome(anchors: TransientAnchor[]): void {
        const sync = <T extends TransientAnchor>(
            current: T | null
        ): T | null => {
            if (!current) return null;
            const match = anchors.find(
                (anchor) =>
                    anchor.pluginId === current.pluginId &&
                    anchor.name === current.name
            );
            if (!match) return null;
            current.x = match.x;
            current.y = match.y;
            current.defaultX = match.defaultX;
            return current;
        };
        this.selectedTransientAnchor = sync(this.selectedTransientAnchor);
        this.hoveredTransientAnchor = sync(this.hoveredTransientAnchor);
    }
    /**
     * Drop the glyph/drawing cache and query plugin anchors again.
     * Keeps the current squares until the query returns, so undo does not
     * blank them and a finished drag does not jump back to the origin.
     */
    reloadTransientAnchors(): void {
        if (this.isDraggingTransientAnchor) return;
        this._transientAnchorKey = '';
        this.refreshTransientAnchors();
    }
    visibleTransientAnchors(): TransientAnchor[] {
        if (this._transientDrag) return [this._transientDrag];
        return this._transientAnchors;
    }
    invalidateTransientAnchors(): void {
        this.cancelTransientAnchorKeyboardCommit();
        this._transientAnchorKey = '';
        this._transientAnchors = [];
        this.hoveredTransientAnchor = null;
        this.selectedTransientAnchor = null;
        this._transientDrag = null;
        this.isDraggingTransientAnchor = false;
        this.refreshTransientAnchors();
        this.glyphCanvas.render();
    }
    refreshTransientAnchors(): void {
        if (
            this.isPaintingInterpolatedPreview?.() ||
            this.isDraggingTransientAnchor
        )
            return;
        const drawing = this.getCurrentDrawingModel();
        const glyph = this.getCurrentGlyphModel();
        if (!drawing?.id || !glyph?.name) {
            if (this._transientAnchors.length) {
                this._transientAnchors = [];
                this._transientAnchorKey = '';
            }
            return;
        }
        const key = `${glyph.name}:${drawing.id}`;
        if (key === this._transientAnchorKey) return;
        const generation = ++this._transientAnchorQueryGeneration;
        this._transientAnchorKey = key;
        void queryTransientAnchors(glyph.name, drawing.id).then((anchors) => {
            if (
                generation !== this._transientAnchorQueryGeneration ||
                this._transientAnchorKey !== key
            )
                return;
            this._transientAnchors = anchors.map((anchor) => ({
                pluginId: anchor.pluginId || 'de.yanone.harakat',
                name: anchor.name,
                x: anchor.x,
                y: anchor.y,
                defaultX: anchor.defaultX ?? anchor.x
            }));
            this.syncTransientAnchorChrome(this._transientAnchors);
            this.glyphCanvas.render();
        });
    }
    private hitTransientAnchor(
        glyphX: number,
        glyphY: number,
        scale: number
    ): TransientAnchor | null {
        let best: TransientAnchor | null = null;
        let bestDist = Infinity;
        for (const anchor of this.visibleTransientAnchors()) {
            const dist = Math.hypot(anchor.x - glyphX, anchor.y - glyphY);
            const radius = this.getAnchorHitRadiusScreen(false, false) / scale;
            if (dist <= radius && dist < bestDist) {
                bestDist = dist;
                best = anchor;
            }
        }
        return best;
    }
    updateHoveredPoint(): void {
        this.updateHoveredPointAndAnchor();
    }
    private clearHoveredAddPointPreview(): void {
        if (this.hoveredAddPointPreview) {
            this.hoveredAddPointPreview = null;
            this.glyphCanvas.render();
        }
    }
    private clearHoveredCommandCurvePreview(): void {
        if (this.hoveredCommandCurvePreview) {
            this.hoveredCommandCurvePreview = null;
            this.glyphCanvas.render();
        }
    }
    private findClosestPathSegmentHit(): PathSegmentHit | null {
        const { glyphX, glyphY } = this.transformMouseToComponentSpace();
        return this.findClosestPathSegmentHitAt({ x: glyphX, y: glyphY });
    }
    private isNodeInSelection(
        contourIndex: number,
        nodeIndex: number
    ): boolean {
        return this.selectedPoints.some(
            (point) =>
                point.contourIndex === contourIndex &&
                point.nodeIndex === nodeIndex
        );
    }
    private addNodeToSelection(contourIndex: number, nodeIndex: number): void {
        if (!this.isNodeInSelection(contourIndex, nodeIndex))
            this.selectedPoints.push({ contourIndex, nodeIndex });
    }
    private removeNodeFromSelection(
        contourIndex: number,
        nodeIndex: number
    ): void {
        this.selectedPoints = this.selectedPoints.filter(
            (point) =>
                !(
                    point.contourIndex === contourIndex &&
                    point.nodeIndex === nodeIndex
                )
        );
    }
    private isSegmentFullySelected(
        contourIndex: number,
        startNodeIndex: number,
        endNodeIndex: number
    ): boolean {
        return (
            this.isNodeInSelection(contourIndex, startNodeIndex) &&
            this.isNodeInSelection(contourIndex, endNodeIndex)
        );
    }
    private hasSelectedNeighborSegment(
        contourIndex: number,
        segmentId: number,
        nodeIndex: number
    ): boolean {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const contour = getEditableContour(
            currentDrawingData?.shapes?.[contourIndex]
        );
        if (!contour) return false;
        return Drawing.getPathSegmentDescriptors({
            nodes: contour.nodes,
            closed: contour.closed
        }).some(
            (descriptor) =>
                descriptor.segmentId !== segmentId &&
                (descriptor.startNodeIndex === nodeIndex ||
                    descriptor.endNodeIndex === nodeIndex) &&
                this.isSegmentFullySelected(
                    contourIndex,
                    descriptor.startNodeIndex,
                    descriptor.endNodeIndex
                )
        );
    }
    private resolvePathSegmentClick(): {
        shapeIndex: number;
        segmentId: number;
        startNodeIndex: number;
        endNodeIndex: number;
    } | null {
        const hit = this.findClosestPathSegmentHit();
        if (!hit) return null;
        const endZone = APP_SETTINGS.OUTLINE_EDITOR.SEGMENT_HOVER_END_ZONE;
        const t = hit.projection.t;
        if (t <= endZone || t >= 1 - endZone) return null;
        return {
            shapeIndex: hit.shapeIndex,
            segmentId: hit.descriptor.segmentId,
            startNodeIndex: hit.descriptor.startNodeIndex,
            endNodeIndex: hit.descriptor.endNodeIndex
        };
    }
    private selectSegmentNodesExclusive(segment: {
        shapeIndex: number;
        startNodeIndex: number;
        endNodeIndex: number;
    }): void {
        this.selectedPoints = [
            {
                contourIndex: segment.shapeIndex,
                nodeIndex: segment.startNodeIndex
            },
            {
                contourIndex: segment.shapeIndex,
                nodeIndex: segment.endNodeIndex
            }
        ];
        this.clearNonPointSelection();
        this.glyphCanvas.updatePropertyPanel();
        this.glyphCanvas.render();
    }
    private toggleSegmentNodeSelection(segment: {
        shapeIndex: number;
        segmentId: number;
        startNodeIndex: number;
        endNodeIndex: number;
    }): void {
        const { shapeIndex, segmentId, startNodeIndex, endNodeIndex } = segment;
        const startHasNeighbor = this.hasSelectedNeighborSegment(
            shapeIndex,
            segmentId,
            startNodeIndex
        );
        const endHasNeighbor = this.hasSelectedNeighborSegment(
            shapeIndex,
            segmentId,
            endNodeIndex
        );
        const segmentSelected = this.isSegmentFullySelected(
            shapeIndex,
            startNodeIndex,
            endNodeIndex
        );
        if (segmentSelected) {
            if (startHasNeighbor && !endHasNeighbor)
                this.removeNodeFromSelection(shapeIndex, endNodeIndex);
            else if (endHasNeighbor && !startHasNeighbor)
                this.removeNodeFromSelection(shapeIndex, startNodeIndex);
            else {
                this.removeNodeFromSelection(shapeIndex, startNodeIndex);
                this.removeNodeFromSelection(shapeIndex, endNodeIndex);
            }
        } else {
            this.addNodeToSelection(shapeIndex, startNodeIndex);
            this.addNodeToSelection(shapeIndex, endNodeIndex);
        }
        this.glyphCanvas.updatePropertyPanel();
        this.glyphCanvas.render();
    }
    private handlePathSegmentSelectionClick(e: MouseEvent): boolean {
        if (e.altKey || isPointerCommandModifier(e)) return false;
        if (!this.isNeutralCommandCanvasTarget()) return false;
        const segmentClick = this.resolvePathSegmentClick();
        if (!segmentClick) return false;
        if (e.shiftKey) this.toggleSegmentNodeSelection(segmentClick);
        else this.selectSegmentNodesExclusive(segmentClick);
        return true;
    }
    selectAllNodesInContour(contourIndex: number): boolean {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const contour = getEditableContour(
            currentDrawingData?.shapes?.[contourIndex]
        );
        if (!contour?.nodes.length) return false;
        this.selectedPoints = contour.nodes.map(
            (_node: Babelfont.Node, nodeIndex: number) => ({
                contourIndex,
                nodeIndex
            })
        );
        this.clearNonPointSelection();
        this.glyphCanvas.updatePropertyPanel();
        this.glyphCanvas.render();
        return true;
    }
    private updateHoveredAddPointPreview(): void {
        if (
            !this.active ||
            !this.drawingData ||
            this.drawingData.isInterpolated ||
            !this.selectedDrawingId ||
            !this.glyphCanvas.canvas?.matches(':focus')
        ) {
            this.clearHoveredAddPointPreview();
            return;
        }
        if (!this.isInsertArmed() && !this.isCutArmed()) {
            this.clearHoveredAddPointPreview();
            return;
        }
        if (this.getCommandPathPreviewSeed()) {
            this.clearHoveredAddPointPreview();
            return;
        }
        if (
            this.hoveredGuideHandle ||
            this.hoveredSidebearingHandle ||
            this.hoveredComponentIndex !== null ||
            this.hoveredAnchorIndex !== null ||
            this.hoveredPointIndex
        ) {
            this.clearHoveredAddPointPreview();
            return;
        }
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData?.shapes) {
            this.clearHoveredAddPointPreview();
            return;
        }
        let bestPreview: HoveredAddPointPreview | null = null;
        const bestHit = this.findClosestPathSegmentHit();
        if (bestHit) {
            const [leftPoints, rightPoints] = splitPreviewSegment(
                bestHit.descriptor.points,
                bestHit.projection.t
            );
            bestPreview = {
                shapeIndex: bestHit.shapeIndex,
                pathIndex: bestHit.pathIndex,
                segmentId: bestHit.descriptor.segmentId,
                t: bestHit.projection.t,
                point: {
                    x: bestHit.projection.x,
                    y: bestHit.projection.y
                },
                segments: [
                    {
                        type: bestHit.descriptor.type,
                        points: leftPoints
                    },
                    {
                        type: bestHit.descriptor.type,
                        points: rightPoints
                    }
                ]
            };
        }
        if (
            !hoveredAddPointPreviewsEqual(
                this.hoveredAddPointPreview,
                bestPreview
            )
        ) {
            this.hoveredAddPointPreview = bestPreview;
            this.glyphCanvas.render();
            if (this.cmdKeyPressed || this.isCutArmed())
                this.notifyEditToolsChanged();
        }
    }
    private buildHoveredCommandCurvePreview(
        hit: PathSegmentHit
    ): HoveredSegmentPreview | null {
        if (hit.descriptor.type !== 'line') return null;
        const firstHandle = lerpPoint(
            hit.descriptor.points[0],
            hit.descriptor.points[1],
            1 / 3
        );
        const secondHandle = lerpPoint(
            hit.descriptor.points[0],
            hit.descriptor.points[1],
            2 / 3
        );
        return {
            shapeIndex: hit.shapeIndex,
            pathIndex: hit.pathIndex,
            segmentId: hit.descriptor.segmentId,
            segments: [
                {
                    type: 'cubic',
                    points: [
                        hit.descriptor.points[0],
                        firstHandle,
                        secondHandle,
                        hit.descriptor.points[1]
                    ]
                }
            ]
        };
    }
    private updateHoveredCommandCurvePreview(): void {
        if (
            !this.active ||
            !this.drawingData ||
            this.drawingData.isInterpolated ||
            !this.selectedDrawingId ||
            !this.isConvertArmed() ||
            this.activePathDrawingSession
        ) {
            this.clearHoveredCommandCurvePreview();
            return;
        }
        if (!this.isNeutralCommandCanvasTarget()) {
            this.clearHoveredCommandCurvePreview();
            return;
        }
        const bestHit = this.findClosestPathSegmentHit();
        const bestPreview = bestHit
            ? this.buildHoveredCommandCurvePreview(bestHit)
            : null;
        if (
            !hoveredSegmentPreviewsEqual(
                this.hoveredCommandCurvePreview,
                bestPreview
            )
        ) {
            this.hoveredCommandCurvePreview = bestPreview;
            this.glyphCanvas.render();
        }
    }
    private syncModifierFocusAndHover(
        pressed: boolean,
        refreshHover: boolean,
        skipRenderIfSidebearingAnchor: boolean
    ): void {
        if (pressed) this.glyphCanvas.startModifierFocusWatch();
        else if (!this.cmdKeyPressed && !this.altKeyPressed)
            this.glyphCanvas.stopModifierFocusWatch();
        if (
            refreshHover &&
            this.active &&
            this.drawingData &&
            !this.isPreviewMode
        ) {
            this.performHitDetection(null);
            this.glyphCanvas.updateCursorStyle();
            if (
                !skipRenderIfSidebearingAnchor ||
                !this.hasPendingSidebearingBboxCenterAnchor()
            )
                this.glyphCanvas.render();
        }
    }
    setCommandKeyPressed(pressed: boolean, refreshHover: boolean = true): void {
        if (this.cmdKeyPressed === pressed) return;
        this.cmdKeyPressed = pressed;
        if (!pressed) {
            this.suppressSelectedEndpointCommandSeedUntilCommandRelease = false;
            this.hoveredAddPointPreview = null;
            const stickyPenSession =
                this.activeEditTool === 'pen'
                    ? this.activePathDrawingSession
                    : null;
            this.finalizePendingCommandPathEdit();
            if (stickyPenSession)
                this.activePathDrawingSession = stickyPenSession;
        }
        this.syncModifierFocusAndHover(pressed, refreshHover, true);
        if (
            pressed &&
            this.altKeyPressed &&
            this.isDraggingPoint &&
            !this.isSlidingSmoothPointAlongCurve &&
            this.tryBeginAlongCurveSlideFromCurrentSelection()
        ) {
            this.notifyEditToolsChanged();
            return;
        }
        this.notifyEditToolsChanged();
    }
    setAltKeyPressed(pressed: boolean): void {
        if (this.altKeyPressed === pressed) return;
        this.altKeyPressed = pressed;
        if (pressed) this.glyphCanvas.startModifierFocusWatch();
        else if (!this.cmdKeyPressed) this.glyphCanvas.stopModifierFocusWatch();
        if (this.isDraggingPoint && !this.isSlidingSmoothPointAlongCurve) {
            if (
                pressed &&
                this.cmdKeyPressed &&
                this.tryBeginAlongCurveSlideFromCurrentSelection()
            ) {
                this.notifyEditToolsChanged();
                return;
            }
            this._rebuildSnapCandidateCache();
            if (pressed) this._captureSmoothOnCurveAltDragConstraint();
            this._applyCurrentSmoothOnCurveAltConstraintState();
            this._applyCurrentOffCurveAltConstraintState();
        }
        if (this.isResizingSelection && this._lastResizePointerClient) {
            this.handleSelectionResizeDrag({
                clientX: this._lastResizePointerClient.clientX,
                clientY: this._lastResizePointerClient.clientY,
                shiftKey: this.shiftKeyPressed,
                altKey: this.altKeyPressed
            });
        }
        if (!pressed) {
            this.hoveredCommandCurvePreview = null;
            this.finalizePendingCommandPathEdit();
        }
        this.syncModifierFocusAndHover(pressed, true, false);
        this.notifyEditToolsChanged();
    }
    setShiftKeyPressed(pressed: boolean): void {
        if (this.shiftKeyPressed === pressed) return;
        this.shiftKeyPressed = pressed;
        if (this.isDraggingPoint && !this.isSlidingSmoothPointAlongCurve) {
            this._applyCurrentShiftHandleConstraintState();
        }
        if (this.isResizingSelection && this._lastResizePointerClient) {
            this.handleSelectionResizeDrag({
                clientX: this._lastResizePointerClient.clientX,
                clientY: this._lastResizePointerClient.clientY,
                shiftKey: this.shiftKeyPressed,
                altKey: this.altKeyPressed
            });
        }
        if (this.active && !this.isPreviewMode) {
            if (this.isPenEditModifier()) {
                this.updateHoveredPenEditTarget();
            } else {
                this.hoveredPenTarget = null;
                this.hoveredPenAddPreview = null;
            }
            this.glyphCanvas.updateCursorStyle();
            this.glyphCanvas.render();
        }
    }
    isPenEditModifier(e?: {
        shiftKey: boolean;
        metaKey: boolean;
        ctrlKey: boolean;
    }): boolean {
        if (!this.active || this.isPreviewMode) return false;
        if (e) return Boolean(e.shiftKey && isPointerCommandModifier(e));
        return this.shiftKeyPressed && this.cmdKeyPressed;
    }
    private getPenShapeRecord(shape: any): {
        nodes: PenNode[];
        closed: boolean;
        format_specific?: Record<string, unknown>;
    } | null {
        if (!shape || typeof shape !== 'object') return null;
        if ('reference' in shape || 'Component' in shape) return null;
        const p =
            shape.Path && typeof shape.Path === 'object' ? shape.Path : shape;
        if (!Array.isArray(p.nodes)) return null;
        return p;
    }
    getSelectedPenPathStatus(selectedPathIndexes: number[]): {
        anyPen: boolean;
        allPen: boolean;
    } {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const shapes = currentDrawingData?.shapes;
        if (!Array.isArray(shapes) || selectedPathIndexes.length === 0) {
            return { anyPen: false, allPen: false };
        }
        let penCount = 0;
        for (const idx of selectedPathIndexes) {
            const pRec = this.getPenShapeRecord(shapes[idx]);
            if (pRec && pathHasPenFlag(pRec.format_specific)) penCount += 1;
        }
        return {
            anyPen: penCount > 0,
            allPen: penCount === selectedPathIndexes.length
        };
    }
    hasAnySelectedPenPath(): boolean {
        const contourIndexes = Array.from(
            new Set(this.selectedPoints.map((p) => p.contourIndex))
        );
        return this.getSelectedPenPathStatus(contourIndexes).anyPen;
    }
    async setSelectedPathsPen(enabled: boolean): Promise<void> {
        this.settlePendingKeyboardPreviewBeforeAction('pen-edit');
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (
            !currentDrawingData ||
            currentDrawingData.isInterpolated ||
            !Array.isArray(currentDrawingData.shapes)
        ) {
            return;
        }
        const selectedContourIndexes = Array.from(
            new Set(this.selectedPoints.map((p) => p.contourIndex))
        ).sort((a, b) => a - b);
        if (selectedContourIndexes.length === 0) return;
        const penActionLabel = enabled ? 'Enable pen path' : 'Disable pen path';
        if (!this.checkOutlineWriteAllowed(penActionLabel)) return;

        const defaultWidth = inferDefaultPenWidth(
            fontManager.currentFont?.fontModel as any,
            this.getCurrentDrawingModel() as any
        );

        let changed = false;
        for (const ci of selectedContourIndexes) {
            const pRec = this.getPenShapeRecord(currentDrawingData.shapes[ci]);
            if (!pRec || pRec.nodes.length < 2) continue;

            const hasPen = pathHasPenFlag(pRec.format_specific);
            if (enabled) {
                if (hasPen) continue;
                // Mutually exclusive with existing Glyphs stroke
                if (pRec.format_specific) {
                    const gAttrs = pRec.format_specific[
                        'com.schriftgestalt.Glyphs.attr'
                    ] as Record<string, unknown> | undefined;
                    if (gAttrs && typeof gAttrs === 'object') {
                        delete gAttrs.strokeWidth;
                        delete gAttrs.strokeHeight;
                        delete gAttrs.strokePos;
                    }
                    delete pRec.format_specific.strokeWidth;
                    delete pRec.format_specific.strokeHeight;
                    delete pRec.format_specific.strokePos;
                }
                const closed = Boolean(pRec.closed);
                const penPoints = seedPenPointsForSkeleton(
                    pRec.nodes,
                    closed,
                    defaultWidth
                );
                const segCount = extractSkeletonSegments(
                    pRec.nodes,
                    closed
                ).length;
                const penData: PathPenData = {
                    version: 1,
                    defaultWidth,
                    segmentCount: segCount,
                    penPoints
                };
                pRec.format_specific = writePathPenDataToFormatSpecific(
                    pRec.format_specific,
                    penData
                );
                changed = true;
            } else {
                if (!hasPen) continue;
                pRec.format_specific = writePathPenDataToFormatSpecific(
                    pRec.format_specific,
                    null
                );
                for (const key of Array.from(this.selectedPenPointIds)) {
                    if (key.startsWith(`${ci}:`)) {
                        this.selectedPenPointIds.delete(key);
                    }
                }
                changed = true;
            }
        }

        if (!changed) return;
        await this.commitPenMutation(penActionLabel, 'pen-toggle');
    }
    private resetDragInteractionTail(): void {
        this._hasMoved = false;
        this._preDragDesc = null;
        this._dragType = null;
        this._metricsKeyInteractionSide = null;
        this.hoveredResizeHandle = null;
        if (this.pendingRemoteRefreshAfterDrag) {
            this.pendingRemoteRefreshAfterDrag = false;
            void queueCanvasRefreshFromCommittedModel();
        }
    }
    private async commitPenMutation(
        label: string,
        changeSource: string
    ): Promise<boolean> {
        const cancelGen = this._penDragCancelGeneration;
        const startedFont = fontManager.currentFont;
        const startedBridge = window.patchSyncEngine;
        const startedGlyph = this.currentGlyphName;
        const startedAuthoringGlyph = this.getAuthoringGlyphName(startedGlyph);
        const startedDrawingId =
            this.getCurrentDrawingId() ?? this.selectedDrawingId;
        const isCommitContextStale = (): boolean =>
            !this.active ||
            this._penDragCancelGeneration !== cancelGen ||
            fontManager.currentFont !== startedFont ||
            this.currentGlyphName !== startedGlyph ||
            (this.getCurrentDrawingId() ?? this.selectedDrawingId) !==
                startedDrawingId;
        const prev = this._activeDragCommitPromise;
        const commitPromise = (async (): Promise<boolean> => {
            if (prev) {
                await prev.catch(() => undefined);
            }
            if (this._penLiveCompilePromise) {
                await this._penLiveCompilePromise.catch(() => undefined);
            }
            if (isCommitContextStale()) return false;
            this._penCommitReconcileActive = true;
            let preSerializedDirectDrawing: Babelfont.Layer | null = null;
            try {
                preSerializedDirectDrawing = await this.saveDrawingData(
                    changeSource,
                    undefined,
                    {
                        suppressCompile: true,
                        skipDirtyIndicator: true
                    }
                );
            } finally {
                this._penCommitReconcileActive = false;
            }
            if (isCommitContextStale()) {
                if (
                    fontManager.currentFont === startedFont &&
                    window.patchSyncEngine === startedBridge &&
                    startedAuthoringGlyph
                ) {
                    startedBridge?.restoreGlyphsFromYDoc?.([
                        startedAuthoringGlyph
                    ]);
                }
                return false;
            }
            this._penLiveCompileDidSave = false;
            const parsed = this.parseGlyphStack();
            const rawActiveGlyphName =
                parsed.length > 0
                    ? parsed[parsed.length - 1].glyphName
                    : this.glyphCanvas.getCurrentGlyphName();
            const activeGlyphName =
                this.getAuthoringGlyphName(rawActiveGlyphName);
            const activeDrawingId =
                this.getCurrentDrawingId() ?? this.selectedDrawingId;
            const sourceTarget =
                activeDrawingId && activeGlyphName
                    ? [
                          {
                              glyphName: activeGlyphName,
                              layerId: activeDrawingId
                          }
                      ]
                    : [];
            const closure = this.computeRecompositionClosure({
                sourceTargets: sourceTarget,
                editKinds: new Set(['outline']),
                scope: 'all',
                activeDrawingId: activeDrawingId ?? undefined
            });
            const { changedDrawingTargets, workerReplayTargets } =
                resolveDrawingSyncTargetsFromClosure(closure, sourceTarget, []);
            let committed = false;
            const { bridge, shouldStart } =
                this.beginSyncTransactionIfNeeded(label);
            try {
                this._syncCurrentGlyphToYDoc(
                    label,
                    undefined,
                    undefined,
                    null,
                    {
                        changedDrawingTargets,
                        workerReplayTargets,
                        preSerializedDirectDrawing
                    },
                    this.getCommittedCompileMetadata(changeSource)
                );
                if (shouldStart && bridge) {
                    const txResult = bridge.endTransaction?.();
                    committed = txResult !== null && txResult !== undefined;
                } else {
                    committed = true;
                }
            } catch (error) {
                if (shouldStart) {
                    this.finishSyncTransactionIfNeeded(bridge, true, true);
                }
                fontManager.clearLiveDragPreview?.({ recompile: true });
                recoverRefusedEdit(this, error, {
                    rethrowInTransaction: true,
                    hitDetect: true
                });
                return false;
            }
            this.glyphCanvas.updatePropertyPanel();
            this.glyphCanvas.render();
            return committed;
        })();
        const trackedPromise = commitPromise.then(() => undefined);
        this._activeDragCommitPromise = trackedPromise;
        try {
            return await commitPromise;
        } finally {
            if (this._activeDragCommitPromise === trackedPromise) {
                this._activeDragCommitPromise = null;
            }
        }
    }
    private readResolvedPenContour(shape: unknown): {
        pRec: NonNullable<ReturnType<OutlineEditor['getPenShapeRecord']>>;
        penData: NonNullable<ReturnType<typeof readPathPenData>>;
        closed: boolean;
        activePoints: PenPointData[];
    } | null {
        const pRec = this.getPenShapeRecord(shape);
        if (!pRec || pRec.nodes.length < 2) return null;
        const penData = readPathPenData(pRec.format_specific);
        if (!penData) return null;
        const closed = Boolean(pRec.closed);
        const activePoints = resolveEffectivePenPoints(
            pRec.nodes,
            closed,
            penData
        );
        return { pRec, penData, closed, activePoints };
    }
    private writePenContourPoints(
        pRec: NonNullable<ReturnType<OutlineEditor['getPenShapeRecord']>>,
        penData: NonNullable<ReturnType<typeof readPathPenData>>,
        closed: boolean,
        penPoints: PenPointData[]
    ): void {
        pRec.format_specific = writePathPenDataToFormatSpecific(
            pRec.format_specific,
            {
                version: 1,
                defaultWidth: penData.defaultWidth,
                segmentCount: extractSkeletonSegments(pRec.nodes, closed)
                    .length,
                penPoints
            }
        );
    }
    private forEachEvaluatedPenContour(
        shapes: unknown[],
        visitor: (ctx: {
            ci: number;
            closed: boolean;
            evalRes: ReturnType<typeof evaluatePenPath>;
            segCount: number;
        }) => void
    ): void {
        for (let ci = 0; ci < shapes.length; ci++) {
            const contour = this.readResolvedPenContour(shapes[ci]);
            if (!contour) continue;
            const { pRec, penData, closed, activePoints } = contour;
            const evalRes = evaluatePenPath(
                pRec.nodes,
                closed,
                activePoints,
                penData.defaultWidth
            );
            const segCount = extractSkeletonSegments(pRec.nodes, closed).length;
            visitor({ ci, closed, evalRes, segCount });
        }
    }
    private updateHoveredPenEditTarget(): void {
        this.hoveredPenTarget = null;
        this.hoveredPenAddPreview = null;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData?.shapes || currentDrawingData.isInterpolated) {
            return;
        }

        const { glyphX, glyphY } = this.transformMouseToComponentSpace();
        const scale = Math.max(
            0.05,
            this.glyphCanvas.viewportManager?.scale || 1
        );
        const handleHitRadius = 11 / scale;
        const segHitRadius = 14 / scale;
        const nodeSnapRadius = 10 / scale;

        // Pass 1: hit-test existing pen point outer handles & centers
        let bestHandleDist = handleHitRadius;
        this.forEachEvaluatedPenContour(
            currentDrawingData.shapes,
            ({ ci, closed, evalRes, segCount }) => {
                const invScale = 1 / scale;
                for (const h of evalRes.handles) {
                    const { inKnob, outKnob } = getPenTensionKnobPositions(
                        h,
                        closed,
                        segCount,
                        invScale
                    );
                    const candidates: Array<{
                        part: 'left' | 'right' | 'tensionIn' | 'tensionOut';
                        x: number;
                        y: number;
                    }> = [
                        { part: 'left', x: h.lx, y: h.ly },
                        { part: 'right', x: h.rx, y: h.ry }
                    ];
                    if (inKnob) {
                        candidates.push({
                            part: 'tensionIn',
                            x: inKnob.x,
                            y: inKnob.y
                        });
                    }
                    if (outKnob) {
                        candidates.push({
                            part: 'tensionOut',
                            x: outKnob.x,
                            y: outKnob.y
                        });
                    }
                    for (const c of candidates) {
                        const d = Math.hypot(glyphX - c.x, glyphY - c.y);
                        if (d < bestHandleDist) {
                            bestHandleDist = d;
                            this.hoveredPenTarget = {
                                contourIndex: ci,
                                pointId: h.id,
                                part: c.part,
                                handle: h
                            };
                        }
                    }
                }
            }
        );
        if (this.hoveredPenTarget) return;

        // Pass 2: live preview for restoring a pen point on a bare skeleton node
        let bestNodeDist = nodeSnapRadius;
        for (let ci = 0; ci < currentDrawingData.shapes.length; ci++) {
            const contour = this.readResolvedPenContour(
                currentDrawingData.shapes[ci]
            );
            if (!contour) continue;
            const { pRec, penData, closed, activePoints } = contour;
            const hit = findNearestSkeletonNode(
                pRec.nodes,
                closed,
                glyphX,
                glyphY,
                bestNodeDist
            );
            if (!hit) continue;
            // Skip nodes that already carry an explicit pen point
            const alreadyHasPoint = activePoints.some(
                (pt) =>
                    getSkeletonNodeIndexForPenPoint(
                        pRec.nodes,
                        closed,
                        pt.segmentIndex,
                        pt.t
                    ) === hit.snappedNodeIndex
            );
            if (alreadyHasPoint) continue;
            const evalRes = evaluatePenPath(
                pRec.nodes,
                closed,
                activePoints,
                penData.defaultWidth,
                { segmentIndex: hit.segmentIndex, t: hit.t }
            );
            if (evalRes.preview) {
                bestNodeDist = hit.dist;
                this.hoveredPenAddPreview = {
                    contourIndex: ci,
                    preview: evalRes.preview,
                    snappedNodeIndex: hit.snappedNodeIndex
                };
            }
        }
    }
    private handlePenEditMouseDown(e: MouseEvent): boolean {
        if (!this.isPenEditModifier(e)) return false;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData || currentDrawingData.isInterpolated) {
            return false;
        }
        this.updateHoveredPenEditTarget();

        if (this.hoveredPenTarget) {
            if (!this.checkOutlineWriteAllowed('Edit pen handle')) return false;
            const t = this.hoveredPenTarget;
            const key = `${t.contourIndex}:${t.pointId}`;
            this.selectedPoints = [];
            this.selectedPenPointIds = new Set([key]);

            // Double-clicking a tension knob resets that tension cleanly to 1.00
            if (
                e.detail >= 2 &&
                (t.part === 'tensionIn' || t.part === 'tensionOut')
            ) {
                void this.setSelectedPenPointTension(
                    t.part === 'tensionIn' ? 'in' : 'out',
                    1.0
                );
                return true;
            }
            // Double-clicking the outer corner diamond toggles flat Corner Cut ON/OFF
            const isOuterCornerDiamond =
                Boolean(t.handle.isCorner) &&
                ((Boolean(t.handle.outerIsLeft) && t.part === 'left') ||
                    (!t.handle.outerIsLeft && t.part === 'right'));
            if (e.detail >= 2 && isOuterCornerDiamond) {
                void this.setSelectedPenPointCornerCut(!t.handle.cornerCut);
                return true;
            }

            const pRec = this.getPenShapeRecord(
                currentDrawingData.shapes?.[t.contourIndex]
            );
            const skeletonNodeIndex = pRec
                ? getSkeletonNodeIndexForPenPoint(
                      pRec.nodes,
                      Boolean(pRec.closed),
                      t.handle.segmentIndex,
                      t.handle.t
                  )
                : null;

            let startNodePos: {
                x: number;
                y: number;
                smooth?: boolean;
            } | null = null;
            let startPrevSeg: PenNudgeSegmentSnapshot | null = null;
            let startNextSeg: PenNudgeSegmentSnapshot | null = null;
            if (pRec && skeletonNodeIndex !== null) {
                const nodes = pRec.nodes;
                const closedPath = Boolean(pRec.closed);
                const nd = nodes[skeletonNodeIndex];
                startNodePos = { x: nd.x, y: nd.y, smooth: Boolean(nd.smooth) };
                startPrevSeg = captureAdjacentCurveNudgeSegment(
                    nodes,
                    closedPath,
                    skeletonNodeIndex,
                    -1
                );
                startNextSeg = captureAdjacentCurveNudgeSegment(
                    nodes,
                    closedPath,
                    skeletonNodeIndex,
                    1
                );
            }

            const startInnerFoldLimit = pRec
                ? estimateLocalInnerFoldLimit(
                      pRec.nodes,
                      Boolean(pRec.closed),
                      t.handle.segmentIndex,
                      t.handle.t
                  )
                : null;
            this.activePenDrag = {
                contourIndex: t.contourIndex,
                pointId: t.pointId,
                part: t.part,
                startHandle: t.handle,
                skeletonNodeIndex,
                startNodePos,
                startPrevSeg,
                startNextSeg,
                startInnerFoldLimit,
                moved: false
            };
            this.glyphCanvas.updateCursorStyle();
            this.glyphCanvas.updatePropertyPanel();
            this.glyphCanvas.render();
            return true;
        }

        if (this.hoveredPenAddPreview) {
            if (!this.checkOutlineWriteAllowed('Add pen point')) return false;
            this.settlePendingKeyboardPreviewBeforeAction('pen-edit');
            const add = this.hoveredPenAddPreview;
            const contour = this.readResolvedPenContour(
                currentDrawingData.shapes?.[add.contourIndex]
            );
            if (!contour) return false;
            const { pRec, penData, closed, activePoints } = contour;
            const newId = generatePenId('pp');
            const newPoint: PenPointData = {
                id: newId,
                segmentIndex: add.preview.segmentIndex,
                t: add.preview.t,
                leftWidth: add.preview.leftWidth,
                rightWidth: add.preview.rightWidth,
                angleDeg: add.preview.angleDeg,
                lastPos: [add.preview.cx, add.preview.cy]
            };
            this.writePenContourPoints(pRec, penData, closed, [
                ...activePoints,
                newPoint
            ]);
            this.selectedPoints = [];
            this.selectedPenPointIds = new Set([
                `${add.contourIndex}:${newId}`
            ]);
            this.hoveredPenAddPreview = null;
            void this.commitPenMutation('Add pen point', 'pen-add-point');
            return true;
        }

        // Shift+Cmd/Ctrl + drag on empty canvas: adjust X/Y thickness & angle of
        // selected pen points (if any), or all pen points in the current drawing.
        const isOverOtherObject =
            this.hoveredPointIndex !== null ||
            this.hoveredGuideHandle !== null ||
            this.hoveredSidebearingHandle !== null ||
            this.hoveredComponentIndex !== null ||
            this.hoveredAnchorIndex !== null ||
            this.resolvePathSegmentClick() !== null;
        if (!isOverOtherObject && Array.isArray(currentDrawingData.shapes)) {
            const restrictToSelected = this.selectedPenPointIds.size > 0;
            const allEntries: Array<{
                contourIndex: number;
                pointId: string;
                startHandle: PenEvaluatedHandle;
                isTerminal: boolean;
            }> = [];
            const selectedEntries: Array<{
                contourIndex: number;
                pointId: string;
                startHandle: PenEvaluatedHandle;
                isTerminal: boolean;
            }> = [];
            this.forEachEvaluatedPenContour(
                currentDrawingData.shapes,
                ({ ci, closed, evalRes, segCount }) => {
                    for (const h of evalRes.handles) {
                        const isTerminal =
                            !closed &&
                            ((h.segmentIndex === 0 && h.t <= 1e-4) ||
                                (h.segmentIndex + 1 >= segCount &&
                                    h.t >= 1.0 - 1e-4));
                        const entry = {
                            contourIndex: ci,
                            pointId: h.id,
                            startHandle: h,
                            isTerminal
                        };
                        allEntries.push(entry);
                        if (
                            restrictToSelected &&
                            this.selectedPenPointIds.has(`${ci}:${h.id}`)
                        ) {
                            selectedEntries.push(entry);
                        }
                    }
                }
            );
            let entries = restrictToSelected ? selectedEntries : allEntries;
            if (restrictToSelected && entries.length === 0) {
                this.selectedPenPointIds.clear();
                entries = allEntries;
            }
            if (entries.length > 0) {
                if (!this.checkOutlineWriteAllowed('Adjust pen thickness'))
                    return false;
                const rect = this.canvas!.getBoundingClientRect();
                this.glyphCanvas.mouseX = e.clientX - rect.left;
                this.glyphCanvas.mouseY = e.clientY - rect.top;
                const { glyphX, glyphY } =
                    this.transformMouseToComponentSpace();
                this.activePenThicknessDrag = {
                    startGlyphX: glyphX,
                    startGlyphY: glyphY,
                    entries,
                    moved: false
                };
                this.glyphCanvas.updateCursorStyle();
                this.glyphCanvas.render();
                return true;
            }
        }

        return false;
    }
    private handlePenEditMouseMove(e: MouseEvent): void {
        const tDrag = this.activePenThicknessDrag;
        const drag = tDrag ? null : this.activePenDrag;
        if (!tDrag && !drag) return;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData?.shapes) return;

        const rect = this.canvas!.getBoundingClientRect();
        this.glyphCanvas.mouseX = e.clientX - rect.left;
        this.glyphCanvas.mouseY = e.clientY - rect.top;
        const { glyphX, glyphY } = this.transformMouseToComponentSpace();

        if (tDrag) {
            const deltaX = glyphX - tDrag.startGlyphX;
            const deltaY = glyphY - tDrag.startGlyphY;
            if (Math.abs(deltaX) > 1e-3 || Math.abs(deltaY) > 1e-3) {
                tDrag.moved = true;
            }

            const byContour = new Map<
                number,
                Array<{
                    pointId: string;
                    startHandle: PenEvaluatedHandle;
                    isTerminal: boolean;
                }>
            >();
            for (const entry of tDrag.entries) {
                let list = byContour.get(entry.contourIndex);
                if (!list) {
                    list = [];
                    byContour.set(entry.contourIndex, list);
                }
                list.push(entry);
            }

            for (const [ci, list] of byContour.entries()) {
                const contour = this.readResolvedPenContour(
                    currentDrawingData.shapes[ci]
                );
                if (!contour) continue;
                const { pRec, penData, closed, activePoints } = contour;
                const byId = new Map(activePoints.map((p) => [p.id, p]));
                for (const item of list) {
                    const pp = byId.get(item.pointId);
                    if (!pp) continue;
                    const adj = computePenThicknessAdjust(
                        item.startHandle,
                        deltaX,
                        deltaY,
                        { lockAngle: item.isTerminal }
                    );
                    pp.leftWidth = adj.leftWidth;
                    pp.rightWidth = adj.rightWidth;
                    pp.angleDeg = adj.angleDeg;
                }
                this.writePenContourPoints(pRec, penData, closed, activePoints);
            }
            const sx = Math.round(deltaX);
            const sy = Math.round(deltaY);
            this.activePenHud = {
                text: `ΔX ${sx >= 0 ? '+' : ''}${sx} · ΔY ${sy >= 0 ? '+' : ''}${sy}`,
                accent: '#34d399',
                mouseX: this.glyphCanvas.mouseX,
                mouseY: this.glyphCanvas.mouseY
            };
            this.activePenFenceState = null;
        } else if (drag) {
            const contour = this.readResolvedPenContour(
                currentDrawingData.shapes[drag.contourIndex]
            );
            if (!contour) return;
            const { pRec, penData, closed, activePoints } = contour;
            const pp = activePoints.find((p) => p.id === drag.pointId);
            if (!pp) return;

            drag.moved = true;
            const moveSkeletonNode = (dx: number, dy: number): void => {
                if (drag.skeletonNodeIndex === null || !drag.startNodePos)
                    return;
                const nd = pRec.nodes[drag.skeletonNodeIndex];
                if (nd) {
                    nd.x = drag.startNodePos.x + dx;
                    nd.y = drag.startNodePos.y + dy;
                }
                applyInterpolatedNudgeSegment(
                    pRec.nodes,
                    drag.startPrevSeg,
                    drag.startNodePos,
                    dx,
                    dy
                );
                applyInterpolatedNudgeSegment(
                    pRec.nodes,
                    drag.startNextSeg,
                    drag.startNodePos,
                    dx,
                    dy
                );
            };

            if (drag.part === 'tensionIn' || drag.part === 'tensionOut') {
                const scale = Math.max(
                    0.05,
                    this.glyphCanvas.viewportManager?.scale || 1
                );
                const baseDist = PEN_TENSION_BASE_SCREEN_PX / scale;
                const sign = drag.part === 'tensionOut' ? 1 : -1;
                const dx = glyphX - drag.startHandle.cx;
                const dy = glyphY - drag.startHandle.cy;
                const proj =
                    dx * (drag.startHandle.tx * sign) +
                    dy * (drag.startHandle.ty * sign);
                const { value: nextTension, snappedToDefault } = snapPenTension(
                    proj / Math.max(1e-3, baseDist)
                );
                if (drag.part === 'tensionIn') {
                    pp.tensionIn = nextTension;
                    if (e.altKey) pp.tensionOut = nextTension;
                } else {
                    pp.tensionOut = nextTension;
                    if (e.altKey) pp.tensionIn = nextTension;
                }
                const label = drag.part === 'tensionIn' ? 'In' : 'Out';
                this.activePenHud = {
                    text: `${label} ${nextTension.toFixed(2)}${snappedToDefault ? ' ●' : ''}`,
                    accent: '#a78bfa',
                    mouseX: this.glyphCanvas.mouseX,
                    mouseY: this.glyphCanvas.mouseY
                };
                this.activePenFenceState = null;
                this.glyphCanvas.updatePropertyPanel();
            } else if (
                (drag.part === 'left' || drag.part === 'right') &&
                drag.startHandle.isCorner &&
                drag.startHandle.cornerCut &&
                ((Boolean(drag.startHandle.outerIsLeft) &&
                    drag.part === 'left') ||
                    (!drag.startHandle.outerIsLeft && drag.part === 'right'))
            ) {
                const res = computeCornerCutDrag(
                    drag.startHandle,
                    glyphX,
                    glyphY,
                    { allowTilt: e.altKey }
                );
                pp.cutDepth = res.cutDepth;
                pp.cutAngleDeg = res.cutAngleDeg;
                const angLabel =
                    res.cutAngleDeg === 0
                        ? '0° —'
                        : res.cutAngleDeg === 90
                          ? '90° |'
                          : `${Math.round(res.cutAngleDeg)}°`;
                this.activePenHud = {
                    text: `Cut ${Math.round(res.cutDepth)}u · ${angLabel}`,
                    accent: '#38bdf8',
                    mouseX: this.glyphCanvas.mouseX,
                    mouseY: this.glyphCanvas.mouseY
                };
                this.activePenFenceState = null;
            } else if (
                (drag.part === 'left' || drag.part === 'right') &&
                drag.startHandle.isCorner
            ) {
                const res = computeCornerHandleDrag(
                    drag.startHandle,
                    drag.part,
                    glyphX,
                    glyphY,
                    { lockRatio: e.altKey }
                );
                pp.leftWidth = res.leftWidth;
                pp.rightWidth = res.rightWidth;
                pp.leftWidthIn = res.leftWidthIn;
                pp.rightWidthIn = res.rightWidthIn;
                if (drag.skeletonNodeIndex !== null) {
                    moveSkeletonNode(res.centerDeltaX, res.centerDeltaY);
                }
                pp.lastPos = [
                    drag.startHandle.cx + res.centerDeltaX,
                    drag.startHandle.cy + res.centerDeltaY
                ];
                const wIn = Math.round(res.leftWidthIn + res.rightWidthIn);
                const wOut = Math.round(res.leftWidth + res.rightWidth);
                this.activePenHud = {
                    text: `In ${wIn} · Out ${wOut}`,
                    accent: '#38bdf8',
                    mouseX: this.glyphCanvas.mouseX,
                    mouseY: this.glyphCanvas.mouseY
                };
                this.activePenFenceState = null;
            } else if (drag.part === 'left' || drag.part === 'right') {
                const fold = !e.altKey ? drag.startInnerFoldLimit : null;
                const maxInner = fold
                    ? Math.max(12, fold.radius * 0.96)
                    : undefined;
                const res = computeOuterHandleDrag(
                    drag.startHandle,
                    drag.part,
                    glyphX,
                    glyphY,
                    {
                        lockAngle: e.altKey,
                        movesSkeletonCenter: drag.skeletonNodeIndex !== null,
                        ...(fold && maxInner !== undefined
                            ? fold.side === 'left'
                                ? { maxLeftWidth: maxInner }
                                : { maxRightWidth: maxInner }
                            : undefined)
                    }
                );
                const leftW = res.leftWidth;
                const rightW = res.rightWidth;
                const hitInnerFoldFence =
                    fold !== null &&
                    maxInner !== undefined &&
                    ((fold.side === 'left' && leftW >= maxInner - 0.25) ||
                        (fold.side === 'right' && rightW >= maxInner - 0.25));
                const hitAngleFence =
                    !e.altKey &&
                    Math.abs(res.angleDeg) >= MAX_PEN_ANGLE_DEG - 0.25;
                pp.leftWidth = leftW;
                pp.rightWidth = rightW;
                pp.angleDeg = res.angleDeg;
                if (drag.skeletonNodeIndex !== null) {
                    moveSkeletonNode(res.centerDeltaX, res.centerDeltaY);
                }
                pp.lastPos = [
                    drag.startHandle.cx + res.centerDeltaX,
                    drag.startHandle.cy + res.centerDeltaY
                ];
                const totalW = Math.round(leftW + rightW);
                const ang = Math.round(res.angleDeg);
                const fenced = hitAngleFence || hitInnerFoldFence;
                this.activePenHud = {
                    text: `W ${totalW} · ∠ ${ang}°`,
                    accent: fenced ? '#f59e0b' : '#38bdf8',
                    mouseX: this.glyphCanvas.mouseX,
                    mouseY: this.glyphCanvas.mouseY
                };
                this.activePenFenceState = {
                    contourIndex: drag.contourIndex,
                    pointId: drag.pointId,
                    hitAngleFence,
                    hitInnerFoldFence,
                    snappedCenter: false
                };
            }

            this.writePenContourPoints(pRec, penData, closed, activePoints);
        }

        const now = performance.now();
        if (now - this._lastPropertyPanelUpdateTime >= 100) {
            this._lastPropertyPanelUpdateTime = now;
            this.glyphCanvas.updatePropertyPanel();
        }
        this.schedulePenDragLiveCompile();
        this.glyphCanvas.render();
    }
    private _penLiveCompileTimer: number | null = null;
    private _penLiveCompileInFlight = false;
    private _penLiveCompileDirty = false;
    private _penLiveCompilePromise: Promise<void> | null = null;
    private _penLiveCompileDidSave = false;
    private _penDragCancelGeneration = 0;
    private _penCommitReconcileActive = false;
    private cancelPenEditDragState(): { wasActive: boolean; didSave: boolean } {
        this._penDragCancelGeneration += 1;
        const wasActive = Boolean(
            this.activePenDrag || this.activePenThicknessDrag
        );
        const didSave = this._penLiveCompileDidSave;
        this.activePenDrag = null;
        this.activePenThicknessDrag = null;
        this.activePenHud = null;
        this.activePenFenceState = null;
        this._penLiveCompileDirty = false;
        this._penLiveCompileDidSave = false;
        if (this._penLiveCompileTimer !== null) {
            window.clearTimeout(this._penLiveCompileTimer);
            this._penLiveCompileTimer = null;
        }
        this.liveDragEditFunnel?.clearQueued?.();
        return { wasActive, didSave };
    }
    private resolveSelectedPenPointTargets(): Array<{
        contourIndex: number;
        pointId: string;
        closed: boolean;
        segmentCount: number;
    }> {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData?.shapes || currentDrawingData.isInterpolated) {
            return [];
        }
        const results: Array<{
            contourIndex: number;
            pointId: string;
            closed: boolean;
            segmentCount: number;
        }> = [];
        const seen = new Set<string>();

        const addTarget = (
            ci: number,
            pointId: string,
            closed: boolean,
            segmentCount: number
        ) => {
            const key = `${ci}:${pointId}`;
            if (seen.has(key)) return;
            seen.add(key);
            results.push({ contourIndex: ci, pointId, closed, segmentCount });
        };

        // 1. Explicitly selected pen points
        for (const key of this.selectedPenPointIds) {
            const sep = key.indexOf(':');
            if (sep <= 0) continue;
            const ci = Number(key.slice(0, sep));
            const pointId = key.slice(sep + 1);
            const contour = this.readResolvedPenContour(
                currentDrawingData.shapes[ci]
            );
            if (!contour) continue;
            if (!contour.activePoints.some((p) => p.id === pointId)) continue;
            const segCount = extractSkeletonSegments(
                contour.pRec.nodes,
                contour.closed
            ).length;
            addTarget(ci, pointId, contour.closed, segCount);
        }

        // 2. Also include pen points anchored on selected skeleton nodes
        if (results.length === 0 && this.selectedPoints.length > 0) {
            for (const pt of this.selectedPoints) {
                const contour = this.readResolvedPenContour(
                    currentDrawingData.shapes[pt.contourIndex]
                );
                if (!contour) continue;
                const segCount = extractSkeletonSegments(
                    contour.pRec.nodes,
                    contour.closed
                ).length;
                for (const pp of contour.activePoints) {
                    const nodeIdx = getSkeletonNodeIndexForPenPoint(
                        contour.pRec.nodes,
                        contour.closed,
                        pp.segmentIndex,
                        pp.t
                    );
                    if (nodeIdx === pt.nodeIndex) {
                        addTarget(
                            pt.contourIndex,
                            pp.id,
                            contour.closed,
                            segCount
                        );
                    }
                }
            }
        }
        return results;
    }
    getSelectedPenPointTensionState(): {
        count: number;
        tensionIn: number | null;
        tensionOut: number | null;
        hasIn: boolean;
        hasOut: boolean;
        hasCorner: boolean;
        cornerCut: boolean | null;
    } {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const targets = this.resolveSelectedPenPointTargets();
        if (!currentDrawingData?.shapes || targets.length === 0) {
            return {
                count: 0,
                tensionIn: null,
                tensionOut: null,
                hasIn: false,
                hasOut: false,
                hasCorner: false,
                cornerCut: null
            };
        }
        const inVals: number[] = [];
        const outVals: number[] = [];
        const cornerCuts: boolean[] = [];
        for (const t of targets) {
            const contour = this.readResolvedPenContour(
                currentDrawingData.shapes[t.contourIndex]
            );
            if (!contour) continue;
            const pp = contour.activePoints.find((p) => p.id === t.pointId);
            if (!pp) continue;
            const evalRes = evaluatePenPath(
                contour.pRec.nodes,
                contour.closed,
                contour.activePoints,
                contour.penData.defaultWidth
            );
            const h = evalRes.handles.find((hd) => hd.id === pp.id);
            if (h?.isCorner) {
                cornerCuts.push(Boolean(pp.cornerCut));
            }
            const isStart = pp.t <= 1e-4;
            const isEnd = pp.t >= 1.0 - 1e-4;
            if (!isStart && !isEnd) continue;
            const isOpenStart = !t.closed && pp.segmentIndex === 0 && isStart;
            const isOpenEnd =
                !t.closed && pp.segmentIndex + 1 >= t.segmentCount && isEnd;
            if (!isOpenStart) {
                inVals.push(clampPenTension(pp.tensionIn ?? 1.0));
            }
            if (!isOpenEnd) {
                outVals.push(clampPenTension(pp.tensionOut ?? 1.0));
            }
        }
        const shared = (vals: number[]): number | null => {
            if (vals.length === 0) return null;
            const first = vals[0];
            return vals.every((v) => Math.abs(v - first) < 1e-3) ? first : null;
        };
        const cornerCut =
            cornerCuts.length === 0
                ? null
                : cornerCuts.every((v) => v === cornerCuts[0])
                  ? cornerCuts[0]
                  : null;
        return {
            count: inVals.length + outVals.length > 0 ? targets.length : 0,
            tensionIn: shared(inVals),
            tensionOut: shared(outVals),
            hasIn: inVals.length > 0,
            hasOut: outVals.length > 0,
            hasCorner: cornerCuts.length > 0,
            cornerCut
        };
    }
    async setSelectedPenPointCornerCut(enabled: boolean): Promise<void> {
        if (!this.checkOutlineWriteAllowed('Toggle corner cut')) return;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const targets = this.resolveSelectedPenPointTargets();
        if (!currentDrawingData?.shapes || targets.length === 0) return;

        const byContour = new Map<number, Set<string>>();
        for (const t of targets) {
            let ids = byContour.get(t.contourIndex);
            if (!ids) {
                ids = new Set();
                byContour.set(t.contourIndex, ids);
            }
            ids.add(t.pointId);
        }

        let changed = false;
        for (const [ci, ids] of byContour.entries()) {
            const contour = this.readResolvedPenContour(
                currentDrawingData.shapes[ci]
            );
            if (!contour) continue;
            const { pRec, penData, closed, activePoints } = contour;
            for (const pp of activePoints) {
                if (!ids.has(pp.id)) continue;
                pp.cornerCut = enabled;
                if (enabled && typeof pp.cutDepth !== 'number') {
                    pp.cutDepth = 0;
                }
                if (!enabled) {
                    delete pp.cutAngleDeg;
                }
                changed = true;
            }
            this.writePenContourPoints(pRec, penData, closed, activePoints);
        }
        if (!changed) return;

        this.glyphCanvas.render();
        await this.saveDrawingData('edit-pen-corner-cut');
        this.glyphCanvas.updatePropertyPanel();
    }
    async setSelectedPenPointTension(
        side: 'in' | 'out',
        value: number
    ): Promise<void> {
        if (!this.checkOutlineWriteAllowed('Edit pen point tension')) return;
        this.settlePendingKeyboardPreviewBeforeAction('pen-edit');
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const targets = this.resolveSelectedPenPointTargets();
        if (!currentDrawingData?.shapes || targets.length === 0) return;

        const clamped = clampPenTension(Math.round(value * 100) / 100);
        const byContour = new Map<number, Set<string>>();
        for (const t of targets) {
            let ids = byContour.get(t.contourIndex);
            if (!ids) {
                ids = new Set();
                byContour.set(t.contourIndex, ids);
            }
            ids.add(t.pointId);
        }

        let changed = false;
        for (const [ci, ids] of byContour.entries()) {
            const contour = this.readResolvedPenContour(
                currentDrawingData.shapes[ci]
            );
            if (!contour) continue;
            const { pRec, penData, closed, activePoints } = contour;
            const segmentCount = extractSkeletonSegments(
                pRec.nodes,
                closed
            ).length;
            let contourChanged = false;
            for (const pp of activePoints) {
                if (!ids.has(pp.id)) continue;
                const isStart = pp.t <= 1e-4;
                const isEnd = pp.t >= 1.0 - 1e-4;
                if (!isStart && !isEnd) continue;
                const isOpenStart = !closed && pp.segmentIndex === 0 && isStart;
                const isOpenEnd =
                    !closed && pp.segmentIndex + 1 >= segmentCount && isEnd;
                if (side === 'in' ? isOpenStart : isOpenEnd) continue;
                if (side === 'in') {
                    pp.tensionIn = clamped;
                } else {
                    pp.tensionOut = clamped;
                }
                contourChanged = true;
                changed = true;
            }
            if (contourChanged) {
                this.writePenContourPoints(pRec, penData, closed, activePoints);
            }
        }
        if (!changed) return;

        await this.commitPenMutation('Edit pen tension', 'edit-pen-tension');
    }
    private schedulePenDragLiveCompile(): void {
        this._penLiveCompileDirty = true;
        if (
            this._penLiveCompileInFlight ||
            this._penLiveCompileTimer !== null
        ) {
            return;
        }
        const elapsed = performance.now() - this._lastDragSaveTime;
        const delay = Math.max(0, 50 - elapsed);
        this._penLiveCompileTimer = window.setTimeout(() => {
            this._penLiveCompileTimer = null;
            if (
                (!this.activePenDrag && !this.activePenThicknessDrag) ||
                !this._penLiveCompileDirty
            )
                return;
            this._penLiveCompileDirty = false;
            this._penLiveCompileInFlight = true;
            this._lastDragSaveTime = performance.now();
            const cancelGen = this._penDragCancelGeneration;
            const parsed = this.parseGlyphStack();
            const rawGlyphName =
                parsed.length > 0
                    ? parsed[parsed.length - 1]?.glyphName
                    : this.glyphCanvas.getCurrentGlyphName();
            const activeGlyphName = this.getAuthoringGlyphName(rawGlyphName);
            const run = this.saveDrawingData('mouse-drag-outline')
                .then(() => {
                    if (cancelGen !== this._penDragCancelGeneration) {
                        if (
                            !this.activePenDrag &&
                            !this.activePenThicknessDrag &&
                            !this._activeDragCommitPromise &&
                            activeGlyphName
                        ) {
                            window.patchSyncEngine?.restoreGlyphsFromYDoc?.([
                                activeGlyphName
                            ]);
                        }
                        return;
                    }
                    this._penLiveCompileDidSave = true;
                    if (
                        (this.activePenDrag || this.activePenThicknessDrag) &&
                        activeGlyphName
                    ) {
                        this.queueLiveVisibleOutlineDependentRefresh(
                            'mouse-drag-outline',
                            new Set([activeGlyphName])
                        );
                    }
                })
                .catch((error) => {
                    console.error(
                        '[OutlineEditor] Error during live pen drag compile:',
                        error
                    );
                })
                .finally(() => {
                    this._penLiveCompileInFlight = false;
                    if (this._penLiveCompilePromise === run) {
                        this._penLiveCompilePromise = null;
                    }
                    if (
                        (this.activePenDrag || this.activePenThicknessDrag) &&
                        this._penLiveCompileDirty
                    ) {
                        this.schedulePenDragLiveCompile();
                    }
                });
            this._penLiveCompilePromise = run;
        }, delay);
    }
    private async finishPenEditDrag(): Promise<void> {
        const drag = this.activePenDrag;
        const tDrag = this.activePenThicknessDrag;
        const cancelled = this.cancelPenEditDragState();
        const hadLivePreview =
            cancelled.didSave || this._penLiveCompilePromise !== null;
        this.glyphCanvas.updateCursorStyle();
        if (drag?.moved || tDrag?.moved) {
            let committed = false;
            try {
                committed = await this.commitPenMutation(
                    drag?.moved ? 'Edit pen handle' : 'Adjust pen thickness',
                    drag?.moved ? 'pen-drag' : 'pen-thickness-drag'
                );
            } finally {
                fontManager.clearLiveDragPreview?.({
                    recompile: !committed && hadLivePreview,
                    skipWorkerClear:
                        committed &&
                        window.fontCompilation?.isSharedMemoryUnifiedMode?.() ===
                            true
                });
                this.flushPendingRemoteRefreshAfterDrag();
            }
        } else {
            fontManager.clearLiveDragPreview?.({
                recompile: hadLivePreview
            });
            this.flushPendingRemoteRefreshAfterDrag();
            this.glyphCanvas.updatePropertyPanel();
            this.glyphCanvas.render();
        }
    }
    async deleteSelectedPenPoints(): Promise<void> {
        if (this.selectedPenPointIds.size === 0) return;
        this.settlePendingKeyboardPreviewBeforeAction('pen-edit');
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (
            !currentDrawingData ||
            currentDrawingData.isInterpolated ||
            !Array.isArray(currentDrawingData.shapes)
        ) {
            return;
        }
        if (!this.checkOutlineWriteAllowed('Delete pen point')) return;
        let removed = false;
        for (let ci = 0; ci < currentDrawingData.shapes.length; ci++) {
            const contour = this.readResolvedPenContour(
                currentDrawingData.shapes[ci]
            );
            if (!contour) continue;
            const { pRec, penData, closed, activePoints } = contour;
            const filtered = activePoints.filter(
                (pp) => !this.selectedPenPointIds.has(`${ci}:${pp.id}`)
            );
            if (filtered.length !== activePoints.length) {
                const synced = remapPenPointsToSkeleton(
                    filtered,
                    pRec.nodes,
                    closed,
                    penData.defaultWidth
                );
                this.writePenContourPoints(pRec, penData, closed, synced);
                removed = true;
            }
        }
        this.selectedPenPointIds.clear();
        if (!removed) return;
        await this.commitPenMutation('Delete pen point', 'pen-delete-point');
    }
    private async commitHoveredAddPointPreview(): Promise<Point | null> {
        const preview = this.hoveredAddPointPreview;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const ctx = this.getActiveDrawingContext();
        if (!preview || !currentDrawingData || !ctx) return null;
        const currentDrawingModel = ctx.drawing;
        const currentGlyphModel = ctx.glyph;
        const linkedDrawings = ctx.linkedDrawings;
        const activePath = currentDrawingModel.paths?.[preview.pathIndex];
        if (!activePath) return null;
        const allLinkedPathsSupportInsertion = linkedDrawings.every(
            (linkedDrawing: Drawing) => {
                const linkedPath = linkedDrawing.paths?.[preview.pathIndex];
                return Boolean(
                    linkedPath &&
                    Drawing.getPathSegmentDescriptors(linkedPath.toJSON()).some(
                        (descriptor) =>
                            descriptor.segmentId === preview.segmentId
                    )
                );
            }
        );
        if (!allLinkedPathsSupportInsertion) {
            console.warn(
                'Cannot add a point because a linked drawing has no matching segment.'
            );
            return null;
        }
        const structuralDrawingTargets = [
            currentDrawingModel,
            ...linkedDrawings
        ]
            .filter((drawingModel) => !!drawingModel.id)
            .map((drawingModel) => ({
                glyphName: currentGlyphModel.name,
                layerId: drawingModel.id!
            }));
        let insertedNodeIndex: number | null = null;
        if (!this.checkOutlineWriteAllowed('Add point')) return null;
        try {
            this.withSyncTransaction(
                'Add point',
                () => {
                    withSuppressedModelRecording(() => {
                        insertedNodeIndex = activePath._addPoint(
                            preview.segmentId,
                            preview.t,
                            true
                        );
                        if (insertedNodeIndex !== null) {
                            for (const linkedDrawing of linkedDrawings) {
                                const linkedPath =
                                    linkedDrawing.paths?.[preview.pathIndex];
                                if (!linkedPath) continue;
                                linkedPath._addPoint(
                                    preview.segmentId,
                                    preview.t,
                                    true
                                );
                            }
                        }
                    });
                    if (insertedNodeIndex !== null) {
                        const activePathData = cloneJsonValue(
                            activePath.toJSON()
                        ) as Babelfont.Path;
                        const activeShape =
                            currentDrawingData.shapes?.[preview.shapeIndex];
                        const activeContour = getPathShapeData(activeShape);
                        if (
                            activeContour &&
                            typeof activeContour === 'object'
                        ) {
                            activeContour.nodes = activePathData.nodes.map(
                                (node: Babelfont.Node) => ({ ...node })
                            );
                            activeContour.closed = Boolean(
                                activePathData.closed
                            );
                        }
                        this.commitStructuralOutlineChange('Add point', {
                            reuseTransaction: true,
                            layerTargets: structuralDrawingTargets
                        });
                    }
                },
                { onlyIfNotInTransaction: true }
            );
        } catch (error) {
            recoverRefusedEdit(this, error, {
                rethrowInTransaction: true,
                hitDetect: true
            });
            return null;
        }
        if (insertedNodeIndex === null) return null;
        const insertedPoint: Point = {
            contourIndex: preview.shapeIndex,
            nodeIndex: insertedNodeIndex
        };
        this.selectedPoints = [insertedPoint];
        this.clearNonPointSelection();
        this.hoveredAddPointPreview = null;
        const drawingId = this.getCurrentDrawingId();
        this.performHitDetection(null);
        this.glyphCanvas.updatePropertyPanel();
        this.glyphCanvas.render();
        this.dispatchStandaloneGlyphChanged(currentGlyphModel.name, drawingId);
        return insertedPoint;
    }
    private handleCutToolGesture(e: MouseEvent): boolean {
        const isCutToolClick =
            this.activeEditTool === 'cut' &&
            !e.metaKey &&
            !e.ctrlKey &&
            !e.altKey &&
            !this.altKeyPressed &&
            !e.shiftKey;
        if (!isCutToolClick) return false;
        if (this.isCuttablePoint(this.hoveredPointIndex)) {
            const cut = this.cutPathAtNode(this.hoveredPointIndex!);
            if (cut) this.syncEditToolAvailability();
            return cut;
        }
        if (this.hoveredAddPointPreview) {
            void this.commitCutAtHoveredAddPointPreview().then(() => {
                this.syncEditToolAvailability();
            });
            return true;
        }
        return false;
    }
    private async commitCutAtHoveredAddPointPreview(): Promise<boolean> {
        if (!this.hoveredAddPointPreview) return false;
        try {
            return await this.withSyncTransactionAsync(
                'Cut path',
                async () => {
                    const insertedPoint =
                        await this.commitHoveredAddPointPreview();
                    if (!insertedPoint) return false;
                    return this.cutPathAtNode(insertedPoint);
                },
                { onlyIfNotInTransaction: true }
            );
        } catch (error) {
            recoverRefusedEdit(this, error, {
                rethrowInTransaction: true,
                hitDetect: true
            });
            return false;
        }
    }
    /**
     * Cmd/Ctrl without Alt: draw, insert, or cut. Alt blocks those gestures
     * whether it is on the event or already tracked from keydown.
     */
    private isPlainCommandPointer(e: MouseEvent): boolean {
        return (
            isPointerCommandModifier(e) &&
            !e.altKey &&
            !this.altKeyPressed &&
            !e.shiftKey
        );
    }
    /** Cmd/Ctrl+Alt/Option: slide a smooth node along the combined curve. */
    private isCommandAltPointer(e: MouseEvent): boolean {
        return (
            isPointerCommandModifier(e) &&
            (e.altKey || this.altKeyPressed) &&
            !e.shiftKey
        );
    }
    private handleCommandPathGesture(e: MouseEvent): boolean {
        const isCmdClick = this.isPlainCommandPointer(e);
        const isPenToolClick =
            this.activeEditTool === 'pen' &&
            !e.metaKey &&
            !e.ctrlKey &&
            !e.altKey &&
            !e.shiftKey;
        if (!isCmdClick && !isPenToolClick) return false;
        if (isCmdClick) this.setCommandKeyPressed(true, false);
        if (this.tryHandleActivePathDrawingSessionClick()) return true;
        const selectedEndpointSeed = this.getSelectedOpenPathEndpointSeed();
        if (
            selectedEndpointSeed &&
            this.isCommandPathCloseTarget(selectedEndpointSeed)
        )
            return this.closeActivePathDrawingSession(selectedEndpointSeed);
        // Cmd keeps combined draw+insert; sticky pen only draws.
        if (isCmdClick && this.hoveredAddPointPreview) return false;
        if (!this.isNeutralCommandCanvasTarget()) return false;
        return this.beginCommandPathDrawing();
    }
    private handleAltCurveConversionGesture(e: MouseEvent): boolean {
        const isAltClick = e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey;
        const isConvertToolClick =
            this.activeEditTool === 'convert' &&
            !e.metaKey &&
            !e.ctrlKey &&
            !e.altKey &&
            !e.shiftKey;
        if (
            (!isAltClick && !isConvertToolClick) ||
            !this.isNeutralCommandCanvasTarget()
        )
            return false;
        if (isAltClick) this.altKeyPressed = true;
        const segmentHit = this.findClosestPathSegmentHit();
        if (segmentHit?.descriptor.type !== 'line') return false;
        const converted = this.convertLineSegmentToCurve(segmentHit);
        if (converted && isConvertToolClick && !this.altKeyPressed)
            this.finalizePendingCommandPathEdit();
        return converted;
    }
    private isNeutralCommandCanvasTarget(): boolean {
        // Metric chrome (guides, LSB/RSB) is a plain-click drag target.
        // Cmd/pen drawing must still place points next to those handles;
        // otherwise a 5px pick ring at 20% zoom swallows clicks near the
        // sidebearing or baseline.
        return (
            this.hoveredComponentIndex === null &&
            this.hoveredAnchorIndex === null &&
            this.hoveredPointIndex === null
        );
    }
    private tryHandleActivePathDrawingSessionClick(): boolean {
        const session = this.activePathDrawingSession;
        if (!session) return false;
        if (this.isCommandPathCloseTarget(session))
            return this.closeActivePathDrawingSession(session);
        if (!this.isNeutralCommandCanvasTarget()) return false;
        const { glyphX, glyphY } = this.transformMouseToComponentSpace();
        return this.appendLineToPathSession(session, { x: glyphX, y: glyphY });
    }
    private isCommandPathCloseTarget(
        session: ActivePathDrawingSession
    ): boolean {
        const targetEndpoint = this.getHoveredOpenPathEndpointRef();
        if (!targetEndpoint) return false;
        if (session.startedFromExistingPath) {
            if (targetEndpoint.pathIndex !== session.pathIndex) return true;
            return targetEndpoint.edge !== session.edge;
        }
        return (
            session.segmentCount > 1 &&
            targetEndpoint.pathIndex === session.pathIndex &&
            targetEndpoint.nodeIndex === session.originNodeIndex
        );
    }
    private beginCommandPathDrawing(): boolean {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const currentDrawingModel = this.getCurrentDrawingModel();
        if (!currentDrawingData || !currentDrawingModel) return false;
        const selectedPoint =
            this.selectedPoints.length === 1 ? this.selectedPoints[0] : null;
        if (
            this.suppressSelectedEndpointCommandSeedUntilCommandRelease &&
            selectedPoint &&
            this.getOpenPathEndpointRef(
                selectedPoint.contourIndex,
                selectedPoint.nodeIndex
            )
        )
            return false;
        const seed = this.getSelectedOpenPathEndpointSeed();
        if (seed) {
            const { glyphX, glyphY } = this.transformMouseToComponentSpace();
            return this.appendLineToPathSession(seed, { x: glyphX, y: glyphY });
        }
        return this.startNewPathDrawingSession();
    }
    private ensureCanvasContextMenu(): TippyInstance | null {
        if (this.canvasContextMenuTippy) return this.canvasContextMenuTippy;
        if (!this.canvas) return null;
        this.canvasContextMenuTippy = createBackdropTippyMenu(this.canvas, {
            backdropClass: this.CANVAS_CONTEXT_MENU_BACKDROP_CLASS,
            getReferenceClientRect: null as any,
            onHide: () => {
                this.restoreFocus();
            },
            onHidden: () => {
                this.canvasContextMenuTarget = null;
                this.canvasContextMenuPoint = null;
            },
            onShown: (instance) => {
                const menu = instance.popper.querySelector('.plugin-menu');
                if (!menu) return;
                if ((menu as any)._handlersSetup) return;
                (menu as any)._handlersSetup = true;
                setupMenuKeyboardNav(menu);
                menu.addEventListener('click', (event) => {
                    const target = event.target as HTMLElement | null;
                    const item = target?.closest?.(
                        '.plugin-menu-item'
                    ) as HTMLElement | null;
                    if (!item || !menu.contains(item)) return;
                    if (item.classList.contains('has-submenu')) return;
                    const action = item.getAttribute('data-action');
                    if (!action) return;
                    const contextPoint = this.canvasContextMenuPoint;
                    instance.hide();
                    void this.handleCanvasContextMenuAction(
                        action,
                        contextPoint
                    );
                });
            }
        });
        return this.canvasContextMenuTippy;
    }
    private findClosestPointNodeAt(
        glyphPoint: CanvasPoint,
        hitRadius?: number
    ): Point | null {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const scale = Math.max(this.glyphCanvas.viewportManager!.scale, 0.001);
        const scaledHitRadius =
            (hitRadius ?? this.getNodeHitRadiusScreen()) / scale;
        const onCurveBias =
            APP_SETTINGS.OUTLINE_EDITOR.ON_CURVE_HIT_PREFERENCE / scale;
        return this.findClosestNodeHit(
            currentDrawingData,
            glyphPoint.x,
            glyphPoint.y,
            scaledHitRadius,
            onCurveBias,
            false
        ).point;
    }
    private findClosestPathSegmentHitAt(
        glyphPoint: CanvasPoint
    ): PathSegmentHit | null {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData?.shapes) return null;
        const hitRadius =
            10 / Math.max(this.glyphCanvas.viewportManager?.scale ?? 1, 0.001);
        let bestHit: PathSegmentHit | null = null;
        let bestDistance = Infinity;
        let pathIndex = 0;
        currentDrawingData.shapes.forEach(
            (shape: Babelfont.Shape, shapeIndex: number) => {
                const contour = getEditableContour(shape);
                if (!contour || contour.nodes.length < 2) return;
                const descriptors = Drawing.getPathSegmentDescriptors({
                    nodes: contour.nodes,
                    closed: contour.closed
                });
                descriptors.forEach((descriptor) => {
                    let projection: PathSegmentHit['projection'] | null = null;
                    if (descriptor.type === 'line') {
                        projection = projectPointOntoLine(
                            glyphPoint,
                            descriptor.points[0],
                            descriptor.points[1]
                        );
                    } else {
                        const projected = new Bezier(descriptor.points).project(
                            glyphPoint
                        );
                        projection = {
                            x: projected.x,
                            y: projected.y,
                            t: clampUnitInterval(projected.t ?? 0),
                            distance: projected.d ?? Infinity
                        };
                    }
                    if (!projection || projection.distance > hitRadius) return;
                    if (projection.distance >= bestDistance) return;
                    bestDistance = projection.distance;
                    bestHit = {
                        shapeIndex,
                        pathIndex,
                        descriptor,
                        projection
                    };
                });
                pathIndex += 1;
            }
        );
        return bestHit;
    }
    private buildCanvasContextMenuTarget(
        clickedPoint: CanvasPoint | null = null
    ): CanvasPathContextTarget | null {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const currentDrawingModel = this.getCurrentDrawingModel();
        if (
            !this.selectedDrawingId ||
            !currentDrawingModel ||
            currentDrawingData?.isInterpolated ||
            !currentDrawingData?.shapes
        )
            return null;
        const fallbackPoint = this.transformMouseToComponentSpace();
        const resolvedPoint = clickedPoint || {
            x: fallbackPoint.glyphX,
            y: fallbackPoint.glyphY
        };
        const componentShapeIndex =
            this.findComponentShapeIndexAt(resolvedPoint);
        if (componentShapeIndex !== null) {
            return {
                shapeIndex: componentShapeIndex,
                pathIndex: null,
                nodeIndex: null,
                onCurveOrdinal: null,
                nodeType: null,
                intendedPoint: resolvedPoint,
                canSetStartNode: false,
                isComponent: true
            };
        }
        const segmentHit = this.findClosestPathSegmentHitAt(resolvedPoint);
        let shapeIndex = segmentHit?.shapeIndex ?? null;
        let pathIndex = segmentHit?.pathIndex ?? null;
        const clickedNode = this.findClosestPointNodeAt(resolvedPoint);
        if (clickedNode) {
            const hoveredShapeIndex = clickedNode.contourIndex;
            const hoveredPathIndex =
                this.getPathIndexForShapeIndex(hoveredShapeIndex);
            if (hoveredPathIndex !== null) {
                shapeIndex = hoveredShapeIndex;
                pathIndex = hoveredPathIndex;
            }
        }
        if (shapeIndex === null || pathIndex === null) return null;
        const contour = getEditableContour(
            currentDrawingData.shapes[shapeIndex]
        );
        const hoveredNodeIndex =
            clickedNode?.contourIndex === shapeIndex
                ? clickedNode.nodeIndex
                : null;
        const hoveredNode =
            hoveredNodeIndex !== null ? contour?.nodes[hoveredNodeIndex] : null;
        let onCurveOrdinal: number | null = null;
        if (hoveredNodeIndex !== null && contour?.nodes) {
            const onCurveBeforeOrAtNode = contour.nodes
                .slice(0, hoveredNodeIndex + 1)
                .filter((node: Babelfont.Node) => isOnCurveNode(node)).length;
            onCurveOrdinal = Math.max(0, onCurveBeforeOrAtNode - 1);
        }
        const canSetStartNode = Boolean(
            contour?.closed &&
            hoveredNodeIndex !== null &&
            hoveredNodeIndex > 0 &&
            onCurveOrdinal !== null &&
            onCurveOrdinal > 0 &&
            hoveredNode &&
            hoveredNode.nodetype !== 'OffCurve'
        );
        return {
            shapeIndex,
            pathIndex,
            nodeIndex: hoveredNodeIndex,
            onCurveOrdinal,
            nodeType:
                hoveredNode && isOnCurveNode(hoveredNode)
                    ? hoveredNode.nodetype
                    : null,
            intendedPoint:
                hoveredNode && isOnCurveNode(hoveredNode)
                    ? {
                          x: Number(hoveredNode.x),
                          y: Number(hoveredNode.y)
                      }
                    : null,
            canSetStartNode,
            isComponent: false
        };
    }
    private findComponentShapeIndexAt(point: CanvasPoint): number | null {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const shapes = currentDrawingData?.shapes;
        if (!shapes?.length) return null;
        const scaledOriginRadius =
            20 / (this.glyphCanvas.viewportManager?.scale || 1);
        for (let index = shapes.length - 1; index >= 0; index--) {
            const shape = shapes[index];
            if (!this.isComponentShape(shape)) continue;
            if (this._isPointInComponent(shape, point.x, point.y)) return index;
            const origin = this.getComponentOriginFromShape(shape);
            if (
                origin &&
                Math.hypot(origin.x - point.x, origin.y - point.y) <=
                    scaledOriginRadius
            )
                return index;
        }
        return null;
    }
    private getComponentOriginFromShape(
        shape: Babelfont.Shape
    ): { x: number; y: number } | null {
        const nestedComponent = (
            shape as { Component?: { transform?: unknown } }
        ).Component;
        const componentData = nestedComponent || shape;
        const transformRaw = (componentData as { transform?: unknown })
            .transform;
        const transform = !transformRaw
            ? [1, 0, 0, 1, 0, 0]
            : Array.isArray(transformRaw)
              ? transformRaw
              : DecomposedAffineTransform.toAffine(
                    transformRaw as Babelfont.DecomposedAffine
                );
        if (!Array.isArray(transform) || transform.length < 6)
            return { x: 0, y: 0 };
        return { x: transform[4] || 0, y: transform[5] || 0 };
    }
    private getClosestOnCurveNodeIndex(
        path: any,
        point: CanvasPoint,
        requireNonStart: boolean,
        preferredNodeType?: Babelfont.NodeType | null
    ): number | null {
        const nodes = path?.nodes;
        if (!Array.isArray(nodes) || !nodes.length) return null;
        const pickBest = (enforceNodeType: boolean): number | null => {
            let bestIndex: number | null = null;
            let bestDistance = Infinity;
            nodes.forEach((node: Babelfont.Node, nodeIndex: number) => {
                if (!isOnCurveNode(node)) return;
                if (requireNonStart && nodeIndex === 0) return;
                if (
                    enforceNodeType &&
                    preferredNodeType &&
                    node.nodetype !== preferredNodeType
                )
                    return;
                const distance = Math.hypot(node.x - point.x, node.y - point.y);
                if (distance < bestDistance) {
                    bestDistance = distance;
                    bestIndex = nodeIndex;
                }
            });
            return bestIndex;
        };
        return pickBest(true) ?? pickBest(false);
    }
    private getOnCurveNodeIndexByOrdinal(
        path: any,
        onCurveOrdinal: number,
        requireNonStart: boolean
    ): number | null {
        const nodes = path?.nodes;
        if (!Array.isArray(nodes) || !nodes.length || onCurveOrdinal < 0)
            return null;
        let currentOrdinal = -1;
        for (let nodeIndex = 0; nodeIndex < nodes.length; nodeIndex++) {
            const node = nodes[nodeIndex];
            if (!isOnCurveNode(node)) continue;
            currentOrdinal += 1;
            if (currentOrdinal !== onCurveOrdinal) continue;
            if (requireNonStart && nodeIndex === 0) return null;
            return nodeIndex;
        }
        return null;
    }
    private buildCanvasContextMenuHtml(
        target: CanvasPathContextTarget | null
    ): string {
        const items: string[] = [];
        const currentDrawing = this.getCurrentDrawingModel();
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (currentDrawing && !currentDrawingData?.isInterpolated) {
            if (target?.isComponent) {
                items.push(`
                <div class="plugin-menu-item" data-action="decompose-component">
                    <span class="material-symbols-outlined">conversion_path</span>
                    <span>Decompose</span>
                </div>
            `);
            }
            items.push(`
                <div class="plugin-menu-item" data-action="add-component">
                    <span class="material-symbols-outlined">add_box</span>
                    <span>Add component</span>
                </div>
            `);
            if (!currentDrawing.is_background) {
                items.push(`
                <div class="plugin-menu-item" data-action="add-anchor">
                    <span class="material-symbols-outlined">anchor</span>
                    <span>Add anchor</span>
                </div>
            `);
                items.push(`
                <div class="plugin-menu-item" data-action="add-guideline">
                    <span class="material-symbols-outlined">straighten</span>
                    <span>Add guideline</span>
                </div>
            `);
            }
        }
        if (target?.canSetStartNode) {
            items.push(`
                <div class="plugin-menu-item" data-action="set-start-node">
                    <span class="material-symbols-outlined">flag</span>
                    <span>Set as start node</span>
                </div>
            `);
        }
        if (target && !target.isComponent) {
            items.push(`
                <div class="plugin-menu-item" data-action="reverse-path-direction">
                    <span class="material-symbols-outlined">swap_horiz</span>
                    <span>Reverse path direction</span>
                </div>
            `);
        }
        if (this.canReorderSelectedShapes()) {
            items.push(`
                <div class="plugin-menu-item has-submenu">
                    <span class="material-symbols-outlined">layers</span>
                    <span>Arrange</span>
                    ${pluginMenuSubmenuHtml(`
                        <div class="plugin-menu-item" data-action="bring-to-front">
                            <span class="material-symbols-outlined">vertical_align_top</span>
                            <span>Bring to Front</span>
                        </div>
                        <div class="plugin-menu-item" data-action="bring-forward">
                            <span class="material-symbols-outlined">arrow_upward</span>
                            <span>Bring Forward</span>
                        </div>
                        <div class="plugin-menu-item" data-action="send-backward">
                            <span class="material-symbols-outlined">arrow_downward</span>
                            <span>Send Backward</span>
                        </div>
                        <div class="plugin-menu-item" data-action="send-to-back">
                            <span class="material-symbols-outlined">vertical_align_bottom</span>
                            <span>Send to Back</span>
                        </div>
                    `)}
                </div>
            `);
        }
        if (!items.length) {
            items.push(`
                <div class="plugin-menu-item">
                    <span class="material-symbols-outlined">block</span>
                    <span>No path actions here</span>
                </div>
            `);
        }
        return `<div class="plugin-menu">${items.join('')}</div>`;
    }
    onContextMenu(e: MouseEvent): void {
        e.preventDefault();
        e.stopPropagation();
        const tippyInstance = this.ensureCanvasContextMenu();
        if (!tippyInstance) return;
        const rect = this.canvas?.getBoundingClientRect();
        const canvasPoint = rect
            ? this.glyphCanvas.toGlyphLocal(
                  e.clientX - rect.left,
                  e.clientY - rect.top
              )
            : this.transformMouseToComponentSpace();
        const clickedPoint = this.rootToEditedSpace(
            canvasPoint.glyphX,
            canvasPoint.glyphY
        );
        this.canvasContextMenuPoint = clickedPoint;
        this.canvasContextMenuTarget =
            this.buildCanvasContextMenuTarget(clickedPoint);
        tippyInstance.setProps({
            theme: getTheme(),
            content: this.buildCanvasContextMenuHtml(
                this.canvasContextMenuTarget
            ),
            getReferenceClientRect: () => ({
                width: 0,
                height: 0,
                top: e.clientY,
                bottom: e.clientY,
                left: e.clientX,
                right: e.clientX,
                x: e.clientX,
                y: e.clientY,
                toJSON: () => ({})
            })
        });
        tippyInstance.show();
    }
    private async handleCanvasContextMenuAction(
        action: string,
        contextPoint: CanvasPoint | null = this.canvasContextMenuPoint
    ): Promise<void> {
        const savedTarget = this.canvasContextMenuTarget;
        let restoredTarget = false;
        if (
            await this.flushKeyboardPreviewIfBusy({
                includeDragCommitInFlight: true
            })
        ) {
            if (this.canvasContextMenuTarget === null && savedTarget !== null) {
                this.canvasContextMenuTarget = savedTarget;
                restoredTarget = true;
            }
        }
        try {
            if (action === 'add-component') {
                this.glyphCanvas.openAddComponentDialog();
                return;
            }
            if (action === 'add-anchor') {
                if (contextPoint)
                    void this.glyphCanvas.openAddAnchorDialogAt(contextPoint);
                return;
            }
            if (action === 'add-guideline') {
                if (contextPoint)
                    void this.glyphCanvas.addGuideAtPosition(contextPoint);
                return;
            }
            if (action === 'decompose-component') {
                this.decomposeContextMenuComponents();
                return;
            }
            if (action === 'set-start-node') {
                this.setContextMenuPathStartNode();
                return;
            }
            if (action === 'reverse-path-direction') {
                this.reverseContextMenuPathDirection();
                return;
            }
            if (action === 'bring-forward') {
                this.moveSelectedShapes('forward');
                return;
            }
            if (action === 'send-backward') {
                this.moveSelectedShapes('backward');
                return;
            }
            if (action === 'bring-to-front') {
                this.moveSelectedShapes('front');
                return;
            }
            if (action === 'send-to-back') this.moveSelectedShapes('back');
        } finally {
            if (restoredTarget && this.canvasContextMenuTarget === savedTarget)
                this.canvasContextMenuTarget = null;
        }
    }
    private decomposeContextMenuComponents(): boolean {
        const target = this.canvasContextMenuTarget;
        const ctx = this.getActiveDrawingContext();
        if (!target?.isComponent || !ctx || !ctx.glyph.name) return false;
        const currentDrawingModel = ctx.drawing;
        const currentGlyphModel = ctx.glyph;
        const linkedDrawings = ctx.linkedDrawings;
        const selectedComponentIndices = [
            ...new Set(this.selectedComponents)
        ].filter(
            (shapeIndex) =>
                Number.isInteger(shapeIndex) &&
                currentDrawingModel.shapes?.[shapeIndex]?.isComponent()
        );
        const shapeIndices = (
            selectedComponentIndices.includes(target.shapeIndex)
                ? selectedComponentIndices
                : [target.shapeIndex]
        )
            .filter((shapeIndex) =>
                currentDrawingModel.shapes?.[shapeIndex]?.isComponent()
            )
            .sort((left, right) => right - left);
        if (!shapeIndices.length) return false;
        const drawings = [currentDrawingModel, ...linkedDrawings];
        const structuralDrawingTargets =
            this.getCurrentGlyphStructuralDrawingTargets();
        let insertedShapeIndices: number[] = [];
        const label = 'Decompose component';
        if (!this.checkOutlineWriteAllowed(label)) return false;
        let changed: boolean;
        try {
            changed = this.withSyncTransaction(label, () => {
                let didChange = false;
                withSuppressedModelRecording(() => {
                    for (const shapeIndex of shapeIndices) {
                        for (const drawing of drawings) {
                            const shape = drawing.shapes?.[shapeIndex];
                            if (!shape?.isComponent?.()) continue;
                            const inserted = shape.asComponent().decompose();
                            if (inserted === null) continue;
                            didChange = true;
                            if (drawing !== currentDrawingModel) continue;
                            insertedShapeIndices = insertedShapeIndices.map(
                                (existingIndex) =>
                                    existingIndex >= shapeIndex
                                        ? existingIndex + (inserted - 1)
                                        : existingIndex
                            );
                            for (
                                let pathOffset = 0;
                                pathOffset < inserted;
                                pathOffset++
                            ) {
                                insertedShapeIndices.push(
                                    shapeIndex + pathOffset
                                );
                            }
                        }
                    }
                });
                if (!didChange) return false;
                this.syncCurrentExactDrawingDataFromModel();
                const bboxCenterAnchorScreen =
                    this.getBoundingBoxCenterScreenPosition();
                const affectedGlyphNames = this.recomputeMetricsKeysForGlyph(
                    currentGlyphModel.name
                );
                this.commitStructuralOutlineChange(label, {
                    reuseTransaction: true,
                    layerTargets: structuralDrawingTargets.length
                        ? structuralDrawingTargets
                        : undefined
                });
                this.refreshKeyedMetricsAfterStructuralEdit(
                    affectedGlyphNames,
                    bboxCenterAnchorScreen
                );
                return true;
            });
        } catch (error) {
            recoverRefusedEdit(this, error, { hitDetect: true });
            return false;
        }
        if (!changed) return false;
        this.selectedPoints = [];
        for (const shapeIndex of insertedShapeIndices) {
            const shape = currentDrawingModel.shapes?.[shapeIndex];
            const nodeCount = shape?.isPath?.()
                ? shape.asPath().nodes?.length || 0
                : 0;
            for (let nodeIndex = 0; nodeIndex < nodeCount; nodeIndex++) {
                this.selectedPoints.push({
                    contourIndex: shapeIndex,
                    nodeIndex
                });
            }
        }
        this.clearNonPointSelection();
        this.performHitDetection(null);
        this.glyphCanvas.updatePropertyPanel();
        this.dispatchStandaloneGlyphChanged(currentGlyphModel.name);
        return true;
    }
    private clearNonPointSelection(): void {
        this.selectedAnchors = [];
        this.selectedComponents = [];
        this.selectedGuideHandle = null;
        this.selectedSidebearingHandle = null;
    }
    private dispatchStandaloneGlyphChanged(
        glyphName?: string | null,
        layerId: string | null = this.getCurrentDrawingId()
    ): void {
        if (!fontManager.currentFont && glyphName) {
            window.dispatchEvent(
                new CustomEvent('glyphChanged', {
                    detail: {
                        glyphName,
                        layerId
                    }
                })
            );
        }
    }
    private applyPathMutationAcrossLinkedDrawings(
        pathIndex: number,
        label: string,
        mutate: (path: any, drawingIndex?: number) => boolean
    ): boolean {
        const ctx = this.getActiveDrawingContext();
        if (!ctx) return false;
        const currentDrawingModel = ctx.drawing;
        const currentGlyphModel = ctx.glyph;
        const linkedDrawings = ctx.linkedDrawings;
        const activePath = currentDrawingModel.paths?.[pathIndex];
        if (!activePath) return false;
        const drawingTargets = normalizeWorkerReplayTargets(
            [currentDrawingModel, ...linkedDrawings].map((drawing) => ({
                glyphName: currentGlyphModel.name,
                layerId: String(drawing?.id || '')
            }))
        );
        if (!this.checkOutlineWriteAllowed(label)) return false;
        let changed: boolean;
        try {
            changed = this.withSyncTransaction(label, (bridge) => {
                let didChange = false;
                withSuppressedModelRecording(() => {
                    didChange = mutate(activePath, 0);
                    if (!didChange) return;
                    for (
                        let drawingIndex = 0;
                        drawingIndex < linkedDrawings.length;
                        drawingIndex++
                    ) {
                        const linkedDrawing = linkedDrawings[drawingIndex];
                        const linkedPath = linkedDrawing.paths?.[pathIndex];
                        if (!linkedPath) continue;
                        mutate(linkedPath, drawingIndex + 1);
                    }
                });
                if (didChange) {
                    this.syncCurrentExactDrawingDataFromModel();
                    this.commitStructuralOutlineChange(label, {
                        reuseTransaction: Boolean(bridge),
                        layerTargets: drawingTargets.length
                            ? drawingTargets
                            : undefined
                    });
                }
                return didChange;
            });
        } catch (error) {
            recoverRefusedEdit(this, error, { hitDetect: true });
            return false;
        }
        if (!changed) return false;
        this.performHitDetection(null);
        this.glyphCanvas.updatePropertyPanel();
        this.glyphCanvas.render();
        this.dispatchStandaloneGlyphChanged(currentGlyphModel.name);
        return true;
    }
    private setContextMenuPathStartNode(): boolean {
        const target = this.canvasContextMenuTarget;
        if (
            !target ||
            !target.canSetStartNode ||
            target.nodeIndex === null ||
            target.onCurveOrdinal === null ||
            target.onCurveOrdinal <= 0 ||
            !target.intendedPoint
        )
            return false;
        const resolvedPathIndex = target.pathIndex;
        if (
            resolvedPathIndex === null ||
            !Number.isInteger(resolvedPathIndex) ||
            resolvedPathIndex < 0
        )
            return false;
        const currentDrawingModel = this.getCurrentDrawingModel();
        if (!currentDrawingModel) return false;
        const linkedDrawings = currentDrawingModel._getLinkedDrawings?.() || [];
        const drawings = [currentDrawingModel, ...linkedDrawings];
        const mappedNodeIndicesByDrawing: number[] = [];
        // Resolve active drawing by coordinate proximity (intendedPoint in model space),
        // then derive the on-curve ordinal for linked-drawing mapping.
        // This avoids relying on target.nodeIndex / target.onCurveOrdinal which were
        // captured from render data that may be out of sync after prior mutations.
        const activePath = currentDrawingModel.paths?.[resolvedPathIndex];
        if (!activePath) return false;
        const activeModelIndex = this.getClosestOnCurveNodeIndex(
            activePath,
            target.intendedPoint as CanvasPoint,
            true
        );
        if (activeModelIndex === null || activeModelIndex <= 0) return false;
        mappedNodeIndicesByDrawing[0] = activeModelIndex;
        // Derive on-curve ordinal from the resolved active-drawing node.
        const activeNodes = activePath.nodes;
        const activeOrdinal = Array.isArray(activeNodes)
            ? activeNodes
                  .slice(0, activeModelIndex + 1)
                  .filter((n: any) => isOnCurveNode(n)).length - 1
            : -1;
        if (activeOrdinal < 0) return false;
        for (
            let drawingIndex = 1;
            drawingIndex < drawings.length;
            drawingIndex++
        ) {
            const drawing = drawings[drawingIndex];
            const path = drawing?.paths?.[resolvedPathIndex];
            if (!path) continue;
            const mappedNodeIndex = this.getOnCurveNodeIndexByOrdinal(
                path,
                activeOrdinal,
                false
            );
            if (mappedNodeIndex === null) continue;
            mappedNodeIndicesByDrawing[drawingIndex] = mappedNodeIndex;
        }
        // Verify all drawings have resolved indices before mutating.
        for (let i = 0; i < drawings.length; i++) {
            if (mappedNodeIndicesByDrawing[i] === undefined) return false;
        }
        const changed = this.applyPathMutationAcrossLinkedDrawings(
            resolvedPathIndex,
            'Set start node',
            (path: any, drawingIndex = 0) => {
                const mappedNodeIndex =
                    mappedNodeIndicesByDrawing[drawingIndex];
                if (mappedNodeIndex === undefined || mappedNodeIndex <= 0)
                    return mappedNodeIndex === 0;
                return path?._setStartNode?.(mappedNodeIndex) ?? false;
            }
        );
        if (!changed) return false;
        this.selectedPoints = [
            {
                contourIndex: target.shapeIndex,
                nodeIndex: 0
            }
        ];
        this.clearNonPointSelection();
        this.performHitDetection(null);
        this.glyphCanvas.updatePropertyPanel();
        this.glyphCanvas.render();
        return true;
    }
    private reverseContextMenuPathDirection(): boolean {
        const target = this.canvasContextMenuTarget;
        if (!target || target.isComponent) return false;
        const resolvedPathIndex = target.pathIndex;
        if (
            resolvedPathIndex === null ||
            !Number.isInteger(resolvedPathIndex) ||
            resolvedPathIndex < 0
        )
            return false;
        const changed = this.applyPathMutationAcrossLinkedDrawings(
            resolvedPathIndex,
            'Reverse path direction',
            (path: any) => path?._reverseDirection?.() ?? false
        );
        if (!changed) return false;
        this.clearNonPointSelection();
        this.performHitDetection(null);
        this.glyphCanvas.updatePropertyPanel();
        this.glyphCanvas.render();
        return true;
    }
    private getSelectedOpenPathEndpointSeed(): ActivePathDrawingSession | null {
        if (this.suppressSelectedEndpointCommandSeedUntilCommandRelease)
            return null;
        if (this.selectedPoints.length !== 1) return null;
        const selectedPoint = this.selectedPoints[0];
        const endpoint = this.getOpenPathEndpointRef(
            selectedPoint.contourIndex,
            selectedPoint.nodeIndex
        );
        if (!endpoint) return null;
        return {
            shapeIndex: endpoint.shapeIndex,
            pathIndex: endpoint.pathIndex,
            edge: endpoint.edge,
            startedFromExistingPath: true,
            originNodeIndex: endpoint.nodeIndex,
            segmentCount: 0
        };
    }
    private getOpenPathEndpointRef(
        shapeIndex: number,
        nodeIndex: number
    ): OpenPathEndpointRef | null {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const contour = getEditableContour(
            currentDrawingData?.shapes?.[shapeIndex]
        );
        if (!contour || contour.closed || contour.nodes.length < 1) return null;
        const edge =
            nodeIndex === 0
                ? 'start'
                : nodeIndex === contour.nodes.length - 1
                  ? 'end'
                  : null;
        if (!edge) return null;
        const pathIndex = this.getPathIndexForShapeIndex(shapeIndex);
        if (pathIndex === null) return null;
        return {
            shapeIndex,
            pathIndex,
            nodeIndex,
            edge
        };
    }
    private findCoincidentOpenPathEndpointPairInDrawingModel(
        drawingModel: Babelfont.Layer
    ): {
        sourceEndpoint: OpenPathEndpointRef;
        targetEndpoint: OpenPathEndpointRef;
    } | null {
        const positionToEndpoints = new Map<
            string,
            Array<OpenPathEndpointRef>
        >();
        const shapes = (drawingModel.shapes || []) as Array<
            Babelfont.Shape & {
                isPath?: () => boolean;
                asPath?: () => {
                    closed: boolean;
                    nodes: Babelfont.Node[];
                } | null;
            }
        >;
        let pathIndex = 0;
        for (let shapeIndex = 0; shapeIndex < shapes.length; shapeIndex++) {
            const shape = shapes[shapeIndex];
            if (!shape?.isPath?.()) continue;
            const path = shape.asPath?.();
            if (!path?.closed && path?.nodes.length) {
                const startNode = path.nodes[0];
                const startKey = `${startNode.x},${startNode.y}`;
                const startEndpoints = positionToEndpoints.get(startKey) || [];
                startEndpoints.push({
                    shapeIndex,
                    pathIndex,
                    nodeIndex: 0,
                    edge: 'start'
                });
                positionToEndpoints.set(startKey, startEndpoints);
                const lastIndex = path.nodes.length - 1;
                if (lastIndex > 0) {
                    const endNode = path.nodes[lastIndex];
                    const endKey = `${endNode.x},${endNode.y}`;
                    const endEndpoints = positionToEndpoints.get(endKey) || [];
                    endEndpoints.push({
                        shapeIndex,
                        pathIndex,
                        nodeIndex: lastIndex,
                        edge: 'end'
                    });
                    positionToEndpoints.set(endKey, endEndpoints);
                }
            }
            pathIndex += 1;
        }
        for (const endpoints of positionToEndpoints.values()) {
            if (endpoints.length < 2) continue;
            for (
                let sourceIndex = 0;
                sourceIndex < endpoints.length;
                sourceIndex++
            ) {
                for (
                    let targetIndex = sourceIndex + 1;
                    targetIndex < endpoints.length;
                    targetIndex++
                ) {
                    const sourceEndpoint = endpoints[sourceIndex];
                    const targetEndpoint = endpoints[targetIndex];
                    if (
                        sourceEndpoint.pathIndex === targetEndpoint.pathIndex &&
                        sourceEndpoint.edge === targetEndpoint.edge
                    )
                        continue;
                    return {
                        sourceEndpoint,
                        targetEndpoint
                    };
                }
            }
        }
        return null;
    }
    private getHoveredOpenPathEndpointRef(): OpenPathEndpointRef | null {
        const hoveredPoint = this.hoveredPointIndex;
        if (!hoveredPoint) return null;
        return this.getOpenPathEndpointRef(
            hoveredPoint.contourIndex,
            hoveredPoint.nodeIndex
        );
    }
    private getPathIndexForShapeIndex(shapeIndex: number): number | null {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const shapes = currentDrawingData?.shapes;
        if (!shapes || shapeIndex < 0 || shapeIndex >= shapes.length)
            return null;
        let pathIndex = 0;
        for (let index = 0; index < shapes.length; index++) {
            if (!this.isPathShape(shapes[index])) continue;
            if (index === shapeIndex) return pathIndex;
            pathIndex += 1;
        }
        return null;
    }
    private getCommandPathPreviewSeed(): ActivePathDrawingSession | null {
        return (
            this.activePathDrawingSession ||
            this.getSelectedOpenPathEndpointSeed()
        );
    }
    private getCommandPathPreviewEndpointPoint(): Point | null {
        const session = this.getCommandPathPreviewSeed();
        if (!session) return null;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const contour = getEditableContour(
            currentDrawingData?.shapes?.[session.shapeIndex]
        );
        if (!contour?.nodes.length) return null;
        return {
            contourIndex: session.shapeIndex,
            nodeIndex: session.edge === 'start' ? 0 : contour.nodes.length - 1
        };
    }
    private shouldHideCommandPathPreviewWhileHoveringPoint(): boolean {
        if (!this.isPenDrawArmed() || !this.hoveredPointIndex) return false;
        if (this.getHoveredOpenPathEndpointRef()) return false;
        const previewEndpoint = this.getCommandPathPreviewEndpointPoint();
        if (!previewEndpoint) return false;
        return (
            this.hoveredPointIndex.contourIndex !==
                previewEndpoint.contourIndex ||
            this.hoveredPointIndex.nodeIndex !== previewEndpoint.nodeIndex
        );
    }
    private getCommandPathPreviewStartPoint(): { x: number; y: number } | null {
        const endpoint = this.getCommandPathPreviewEndpointPoint();
        if (!endpoint) return null;
        const contour = getEditableContour(
            this.getCurrentDrawingDataFromStack()?.shapes?.[
                endpoint.contourIndex
            ]
        );
        const node = contour?.nodes[endpoint.nodeIndex];
        return node ? { x: node.x, y: node.y } : null;
    }
    shouldRenderCommandPathPreview(): boolean {
        return Boolean(
            this.active &&
            this.isPenDrawArmed() &&
            !this.isPreviewMode &&
            !this.shouldHideCommandPathPreviewWhileHoveringPoint() &&
            this.getCommandPathPreviewStartPoint()
        );
    }
    getCommandPathPreviewLine(): {
        start: { x: number; y: number };
        end: { x: number; y: number };
    } | null {
        if (!this.shouldRenderCommandPathPreview()) return null;
        const start = this.getCommandPathPreviewStartPoint();
        if (!start) return null;
        const previewSnapState =
            this._getCommandPathPreviewSnapVisualizationState();
        const snappedEnd = previewSnapState?.snapTarget
            ? {
                  x: previewSnapState.snapTarget.snappedX,
                  y: previewSnapState.snapTarget.snappedY
              }
            : previewSnapState?.naturalPos ||
              (() => {
                  const { glyphX, glyphY } =
                      this.transformMouseToComponentSpace();
                  return { x: glyphX, y: glyphY };
              })();
        return {
            start,
            end: snappedEnd
        };
    }
    getCommandPathPreviewContourIndex(): number | null {
        return this.getCommandPathPreviewSeed()?.shapeIndex ?? null;
    }
    private shouldShowCommandPathCrosshair(): boolean {
        if (!this.active || !this.isPenDrawArmed() || this.isPreviewMode)
            return false;
        if (this.getCommandPathPreviewSeed()) return true;
        return this.isNeutralCommandCanvasTarget();
    }
    private shouldShowCommandCutCrosshair(): boolean {
        if (!this.active || this.isPreviewMode || this.altKeyPressed)
            return false;
        if (!this.cmdKeyPressed && !this.isCutArmed()) return false;
        return this.isCuttablePoint(this.hoveredPointIndex);
    }
    private startNewPathDrawingSession(): boolean {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const currentDrawingModel = this.getCurrentDrawingModel();
        if (!currentDrawingData || !currentDrawingModel) return false;
        const { glyphX, glyphY } = this.transformMouseToComponentSpace();
        const snappedStart = this._snapPointForDrawing({
            x: glyphX,
            y: glyphY
        });
        snappedStart.x = Math.round(snappedStart.x);
        snappedStart.y = Math.round(snappedStart.y);
        const linkedDrawings = currentDrawingModel._getLinkedDrawings?.() || [];
        let activePath = null;
        if (!this.checkOutlineWriteAllowed('Draw path')) return false;
        const previousSelectedDrawingId = this.selectedDrawingId;
        const previousGlyphStack = this.glyphStack;
        withSuppressedModelRecording(() => {
            activePath = currentDrawingModel.addPath(false);
            activePath?._appendLine(snappedStart);
            for (const linkedDrawing of linkedDrawings) {
                const linkedPath = linkedDrawing.addPath(false);
                linkedPath._appendLine(snappedStart);
            }
        });
        if (
            currentDrawingModel.id &&
            this.selectedDrawingId !== currentDrawingModel.id
        ) {
            this.selectedDrawingId = currentDrawingModel.id;
            this.rebuildGlyphStackWithNewDrawing(currentDrawingModel.id);
        }
        const pathIndex = currentDrawingModel.paths.length - 1;
        const shapeIndex = (currentDrawingModel.shapes?.length || 1) - 1;
        this.notePendingCommandPathEdit('draw');
        this.activePathDrawingSession = {
            shapeIndex,
            pathIndex,
            edge: 'end',
            startedFromExistingPath: false,
            originNodeIndex: 0,
            segmentCount: 0
        };
        if (currentDrawingModel.is_background) {
            // Materializing a virtual background replaces its synthetic ID with
            // a persisted sibling ID. Refresh the canvas snapshot as a whole
            // so later points and deletions stay on that sibling.
            this.syncCurrentExactDrawingDataFromModel();
            try {
                this.syncMaterializedBackgroundDrawing(currentDrawingModel);
            } catch (error) {
                this.selectedDrawingId = previousSelectedDrawingId;
                if (this.glyphStack !== previousGlyphStack) {
                    this.glyphStack = previousGlyphStack;
                    this.notifyGlyphStackChanged();
                }
                this.activePathDrawingSession = null;
                this.pendingCommandPathEdit = null;
                recoverRefusedEdit(this, error, {
                    rethrowInTransaction: true,
                    hitDetect: true
                });
                return false;
            }
        } else this.syncCurrentContourDataFromModel(pathIndex, shapeIndex);
        this.refreshAfterCommandPathEdit('starting command path drawing', {
            contourIndex: shapeIndex,
            nodeIndex: 0
        });
        return !!activePath;
    }
    private refreshAfterCommandPathEdit(
        compileReason: string,
        selectedPoint?: Point
    ): void {
        if (selectedPoint) {
            this.selectedPoints = [selectedPoint];
            this.clearNonPointSelection();
        }
        this.performHitDetection(null);
        this.glyphCanvas.updatePropertyPanel();
        this.glyphCanvas.render();
        this.queueStructuralOutlineCompileFromModel(compileReason);
    }
    private syncMaterializedBackgroundDrawing(drawing: Drawing): void {
        const bridge = window.patchSyncEngine;
        const glyph = this.getCurrentGlyphModel();
        const foregroundDrawing = drawing.background_drawing_id
            ? glyph?.findDrawingById?.(drawing.background_drawing_id)
            : null;
        if (
            !bridge ||
            !glyph?.name ||
            !foregroundDrawing?.id ||
            !drawing?.id ||
            typeof bridge.syncDrawingSnapshotsFromJson !== 'function'
        )
            return;
        bridge.beginTransaction('Draw path', null, {
            compileChangeSource: 'keyboard-outline',
            compileEditType: null
        });
        let failed = false;
        try {
            bridge.syncDrawingSnapshotsFromJson(
                [foregroundDrawing, drawing].map((drawingModel: any) => ({
                    glyphName: glyph.name,
                    layerId: drawingModel.id,
                    drawingJson: drawingModel.toJSON()
                })),
                'Draw path',
                undefined,
                undefined,
                undefined,
                undefined,
                'keyboard-outline',
                'keyboard-outline',
                null
            );
        } catch (error) {
            failed = true;
            throw error;
        } finally {
            this.finishSyncTransactionIfNeeded(bridge, true, failed, [
                glyph.name
            ]);
        }
    }
    private appendLineToPathSession(
        session: ActivePathDrawingSession,
        point: { x: number; y: number }
    ): boolean {
        const currentDrawingModel = this.getCurrentDrawingModel();
        if (!currentDrawingModel) return false;
        const activePath = currentDrawingModel.paths?.[session.pathIndex];
        if (!activePath) return false;
        const linkedDrawings = currentDrawingModel._getLinkedDrawings?.() || [];
        const snappedPoint = this._snapPointForDrawing(
            point,
            this.getCommandPathOriginPoint(session)
        );
        snappedPoint.x = Math.round(snappedPoint.x);
        snappedPoint.y = Math.round(snappedPoint.y);
        let insertedNodeIndex: number | null = null;
        if (!this.checkOutlineWriteAllowed('Draw path')) return false;
        withSuppressedModelRecording(() => {
            insertedNodeIndex = activePath._appendLine(
                snappedPoint,
                session.edge
            );
            for (const linkedDrawing of linkedDrawings) {
                const linkedPath = linkedDrawing.paths?.[session.pathIndex];
                linkedPath?._appendLine(snappedPoint, session.edge);
            }
        });
        if (insertedNodeIndex === null) return false;
        this.notePendingCommandPathEdit('draw');
        this.activePathDrawingSession = {
            ...session,
            segmentCount: session.segmentCount + 1
        };
        this.syncCurrentContourDataFromModel(
            session.pathIndex,
            session.shapeIndex
        );
        this.refreshAfterCommandPathEdit('extending command path drawing', {
            contourIndex: session.shapeIndex,
            nodeIndex: insertedNodeIndex
        });
        return true;
    }
    private closeActivePathDrawingSession(
        session: ActivePathDrawingSession
    ): boolean {
        const targetEndpoint = this.getHoveredOpenPathEndpointRef();
        if (!targetEndpoint) return false;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const contour = getEditableContour(
            currentDrawingData?.shapes?.[session.shapeIndex]
        );
        if (!contour?.nodes.length) return false;
        const sourceEndpoint = this.getOpenPathEndpointRef(
            session.shapeIndex,
            session.edge === 'start' ? 0 : contour.nodes.length - 1
        );
        if (!sourceEndpoint) return false;
        return this.completeOpenPathEndpointConnection(
            sourceEndpoint,
            targetEndpoint,
            {
                pendingCommandEdit: true,
                compileReason:
                    sourceEndpoint.pathIndex === targetEndpoint.pathIndex
                        ? 'closing command path drawing'
                        : 'connecting command path drawing'
            }
        );
    }
    private convertLineSegmentToCurve(hit: PathSegmentHit): boolean {
        const currentDrawingModel = this.getCurrentDrawingModel();
        if (!currentDrawingModel) return false;
        const activePath = currentDrawingModel.paths?.[hit.pathIndex];
        if (!activePath) return false;
        const linkedDrawings = currentDrawingModel._getLinkedDrawings?.() || [];
        const roundPathNodesToGrid = (
            path: { nodes?: Babelfont.Node[] } | null | undefined
        ): void => {
            if (!path?.nodes) return;
            for (const node of path.nodes) {
                node.x = Math.round(node.x);
                node.y = Math.round(node.y);
            }
        };
        let changed = false;
        if (!this.checkOutlineWriteAllowed('Convert segment')) return false;
        withSuppressedModelRecording(() => {
            changed = activePath._convertLineSegmentToCurve(
                hit.descriptor.segmentId
            );
            if (!changed) return;
            roundPathNodesToGrid(activePath);
            for (const linkedDrawing of linkedDrawings) {
                const linkedPath = linkedDrawing.paths?.[hit.pathIndex];
                linkedPath?._convertLineSegmentToCurve(
                    hit.descriptor.segmentId
                );
                roundPathNodesToGrid(linkedPath);
            }
        });
        if (!changed) return false;
        this.notePendingCommandPathEdit('convert');
        this.activePathDrawingSession = null;
        this.syncCurrentContourDataFromModel(hit.pathIndex, hit.shapeIndex);
        this.refreshAfterCommandPathEdit('converting line segment to curve');
        return true;
    }
    private cutPathAtNode(point: Point): boolean {
        if (!this.isCuttablePoint(point)) return false;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const contour = getEditableContour(
            currentDrawingData?.shapes?.[point.contourIndex]
        );
        if (!contour) return false;
        return contour.closed
            ? this.openClosedPathAtNode(point)
            : this.splitOpenPathAtNode(point);
    }
    private isCuttablePoint(point: Point | null): boolean {
        if (!point) return false;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const contour = getEditableContour(
            currentDrawingData?.shapes?.[point.contourIndex]
        );
        const node = contour?.nodes?.[point.nodeIndex] as
            Babelfont.Node | undefined;
        if (!contour || !isOnCurveNode(node)) return false;
        if (
            !contour.closed &&
            (point.nodeIndex === 0 ||
                point.nodeIndex === contour.nodes.length - 1)
        )
            return false;
        return true;
    }
    private _finalizeSelectedPointAfterPathEdit(
        currentGlyphModel: any,
        selectedPoint: Point,
        options?: {
            suppressCommandSeed?: boolean;
            syncExactDrawingData?: boolean;
            dispatchGlyphChanged?: boolean;
        }
    ): void {
        if (options?.syncExactDrawingData !== false)
            this.syncCurrentExactDrawingDataFromModel();
        if (options?.suppressCommandSeed)
            this.suppressSelectedEndpointCommandSeedUntilCommandRelease = true;
        this.selectedPoints = [selectedPoint];
        this.clearNonPointSelection();
        this.performHitDetection(null);
        this.glyphCanvas.updatePropertyPanel();
        this.glyphCanvas.render();
        if (options?.dispatchGlyphChanged !== false)
            this.dispatchStandaloneGlyphChanged(currentGlyphModel?.name);
    }
    private runStructuralPathMutation<T>(options: {
        contourIndex: number;
        expectClosed: boolean;
        label: string;
        transactionOptions: {
            onlyIfNotInTransaction?: boolean;
            reuseTransaction?: boolean;
        };
        syncContourBeforeCommit?: boolean;
        recomputeKeyedMetrics?: boolean;
        suppressCommandSeed?: boolean;
        canMutate?: (
            ctx: NonNullable<
                ReturnType<OutlineEditor['getActiveDrawingContext']>
            >,
            pathIndex: number
        ) => boolean;
        mutate: (
            ctx: NonNullable<
                ReturnType<OutlineEditor['getActiveDrawingContext']>
            >,
            activePath: any,
            pathIndex: number
        ) => T | null | false;
        getSelectedPoint: (
            ctx: NonNullable<
                ReturnType<OutlineEditor['getActiveDrawingContext']>
            >,
            pathIndex: number,
            result: T
        ) => Point;
    }): boolean {
        const ctx = this.getActiveDrawingContext();
        if (!ctx) return false;
        const pathIndex = this.getPathIndexForShapeIndex(options.contourIndex);
        if (pathIndex === null) return false;
        const activePath = ctx.drawing.paths?.[pathIndex];
        if (!activePath || Boolean(activePath.closed) !== options.expectClosed)
            return false;
        if (options.canMutate && !options.canMutate(ctx, pathIndex))
            return false;
        if (!this.checkOutlineWriteAllowed(options.label)) return false;
        const structuralDrawingTargets =
            this.getCurrentGlyphStructuralDrawingTargets();
        let result: T | null | false = null;
        try {
            this.withSyncTransaction(
                options.label,
                () => {
                    withSuppressedModelRecording(() => {
                        result = options.mutate(ctx, activePath, pathIndex);
                    });
                    if (!result) return;
                    if (options.syncContourBeforeCommit) {
                        this.syncCurrentContourDataFromModel(
                            pathIndex,
                            options.contourIndex
                        );
                    }
                    const bboxCenterAnchorScreen = options.recomputeKeyedMetrics
                        ? this.getBoundingBoxCenterScreenPosition()
                        : null;
                    const affectedGlyphNames = options.recomputeKeyedMetrics
                        ? this.recomputeMetricsKeysForGlyph(ctx.glyph.name)
                        : null;
                    this.commitStructuralOutlineChange(options.label, {
                        reuseTransaction: true,
                        layerTargets: structuralDrawingTargets
                    });
                    if (affectedGlyphNames) {
                        this.refreshKeyedMetricsAfterStructuralEdit(
                            affectedGlyphNames,
                            bboxCenterAnchorScreen
                        );
                    }
                },
                options.transactionOptions
            );
        } catch (error) {
            recoverRefusedEdit(this, error, {
                rethrowInTransaction: true,
                hitDetect: true
            });
            return false;
        }
        if (!result) return false;
        this._finalizeSelectedPointAfterPathEdit(
            ctx.glyph,
            options.getSelectedPoint(ctx, pathIndex, result),
            options.suppressCommandSeed
                ? { suppressCommandSeed: true }
                : undefined
        );
        return true;
    }
    private openClosedPathAtNode(point: Point): boolean {
        return this.runStructuralPathMutation<true>({
            contourIndex: point.contourIndex,
            expectClosed: true,
            label: 'Open path',
            transactionOptions: { onlyIfNotInTransaction: true },
            syncContourBeforeCommit: true,
            suppressCommandSeed: true,
            canMutate: (ctx, pathIndex) => {
                const supported = ctx.linkedDrawings.every(
                    (linkedDrawing: Drawing) => {
                        const linkedPath = linkedDrawing.paths?.[pathIndex];
                        const linkedNode = linkedPath?.nodes?.[point.nodeIndex];
                        return Boolean(
                            linkedPath?.closed &&
                            linkedPath.nodes.length >= 3 &&
                            linkedNode &&
                            isOnCurveNode(linkedNode) &&
                            linkedNode.nodetype !== 'Move'
                        );
                    }
                );
                if (!supported) {
                    console.warn(
                        'Cannot open a path because a linked drawing has no matching node.'
                    );
                }
                return supported;
            },
            mutate: (ctx, activePath, pathIndex) => {
                if (!activePath._openClosedPathAtNode(point.nodeIndex))
                    return false;
                for (const linkedDrawing of ctx.linkedDrawings) {
                    linkedDrawing.paths?.[pathIndex]?._openClosedPathAtNode(
                        point.nodeIndex
                    );
                }
                return true;
            },
            getSelectedPoint: (ctx, pathIndex) => {
                const newPath = ctx.drawing.paths?.[pathIndex];
                return {
                    contourIndex: point.contourIndex,
                    nodeIndex: newPath ? newPath.nodes.length - 1 : 0
                };
            }
        });
    }
    private splitOpenPathAtNode(point: Point): boolean {
        return this.runStructuralPathMutation<{
            shapeIndex: number;
            insertedShapeIndex: number;
        }>({
            contourIndex: point.contourIndex,
            expectClosed: false,
            label: 'Split path',
            transactionOptions: { onlyIfNotInTransaction: true },
            suppressCommandSeed: true,
            mutate: (ctx, _activePath, pathIndex) => {
                const splitResult = ctx.drawing.splitOpenPathAtNode(
                    pathIndex,
                    point.nodeIndex
                );
                if (!splitResult) return null;
                for (const linkedDrawing of ctx.linkedDrawings) {
                    linkedDrawing.splitOpenPathAtNode(
                        pathIndex,
                        point.nodeIndex
                    );
                }
                return splitResult;
            },
            getSelectedPoint: (_ctx, _pathIndex, splitResult) => ({
                contourIndex: splitResult.insertedShapeIndex,
                nodeIndex: 0
            })
        });
    }
    private completeOpenPathEndpointConnection(
        sourceEndpoint: OpenPathEndpointRef,
        targetEndpoint: OpenPathEndpointRef,
        options: {
            reuseTransaction?: boolean;
            pendingCommandEdit?: boolean;
            compileReason: string;
            changeLabel?: string;
            cascadeCoincidentConnections?: boolean;
        }
    ): boolean {
        const ctx = this.getActiveDrawingContext();
        if (!ctx) return false;
        const currentDrawingModel = ctx.drawing;
        const currentGlyphModel = ctx.glyph;
        const linkedDrawings = ctx.linkedDrawings;
        let result: {
            shapeIndex: number;
            boundaryNodeIndex: number;
            closed: boolean;
        } | null = null;
        const runConnectLoop = (): void => {
            withSuppressedModelRecording(() => {
                let pendingPair: {
                    sourceEndpoint: OpenPathEndpointRef;
                    targetEndpoint: OpenPathEndpointRef;
                } | null = {
                    sourceEndpoint,
                    targetEndpoint
                };
                while (pendingPair) {
                    result = currentDrawingModel.connectOpenPathEndpoints(
                        pendingPair.sourceEndpoint.pathIndex,
                        pendingPair.sourceEndpoint.edge,
                        pendingPair.targetEndpoint.pathIndex,
                        pendingPair.targetEndpoint.edge
                    );
                    if (!result) return;
                    for (const linkedDrawing of linkedDrawings) {
                        linkedDrawing.connectOpenPathEndpoints(
                            pendingPair.sourceEndpoint.pathIndex,
                            pendingPair.sourceEndpoint.edge,
                            pendingPair.targetEndpoint.pathIndex,
                            pendingPair.targetEndpoint.edge
                        );
                    }
                    pendingPair = options.cascadeCoincidentConnections
                        ? this.findCoincidentOpenPathEndpointPairInDrawingModel(
                              currentDrawingModel
                          )
                        : null;
                }
            });
        };
        if (
            !this.checkOutlineWriteAllowed(
                options.changeLabel || 'Connect path'
            )
        )
            return false;
        if (options.pendingCommandEdit) {
            // Deferred-commit flow: suppress recording during the edit;
            // finalizePendingCommandPathEdit will sync on key release.
            runConnectLoop();
        } else {
            // Granular path: transaction + skipGlyphSnapshot
            const closeLabel = options.changeLabel || 'Close path';
            let connected = false;
            this.withSyncTransaction(
                closeLabel,
                () => {
                    runConnectLoop();
                    if (!result) return;
                    connected = true;
                    const completedConnection = result as {
                        shapeIndex: number;
                        boundaryNodeIndex: number;
                        closed: boolean;
                    };
                    this.commitStructuralOutlineChange(
                        options.changeLabel ||
                            (completedConnection.closed
                                ? 'Close path'
                                : 'Connect path'),
                        {
                            reuseTransaction: true,
                            layerTargets:
                                this.getCurrentGlyphStructuralDrawingTargets()
                        }
                    );
                },
                { reuseTransaction: options.reuseTransaction }
            );
            if (!connected) return false;
        }
        if (!result) return false;
        const finalizedResult = result as {
            shapeIndex: number;
            boundaryNodeIndex: number;
            closed: boolean;
        };
        this.syncCurrentExactDrawingDataFromModel();
        if (options.pendingCommandEdit) {
            this.notePendingCommandPathEdit('draw');
            this.activePathDrawingSession = null;
            this._finalizeSelectedPointAfterPathEdit(
                currentGlyphModel,
                {
                    contourIndex: finalizedResult.shapeIndex,
                    nodeIndex: finalizedResult.boundaryNodeIndex
                },
                { syncExactDrawingData: false, dispatchGlyphChanged: false }
            );
            if (finalizedResult.closed) {
                // Closed contours must enter the committed funnel immediately
                // (same as contour delete) so other text-run slots recompile
                // from the new outline without waiting for Command/pen release.
                this.finalizePendingCommandPathEdit();
            } else {
                this.queueStructuralOutlineCompileFromModel(
                    options.compileReason
                );
            }
            return true;
        }
        const bboxCenterAnchorScreen =
            this.getBoundingBoxCenterScreenPosition();
        const affectedGlyphNames = this.recomputeMetricsKeysForGlyph(
            currentGlyphModel.name
        );
        this.refreshKeyedMetricsAfterStructuralEdit(
            affectedGlyphNames,
            bboxCenterAnchorScreen
        );
        this._finalizeSelectedPointAfterPathEdit(
            currentGlyphModel,
            {
                contourIndex: finalizedResult.shapeIndex,
                nodeIndex: finalizedResult.boundaryNodeIndex
            },
            { syncExactDrawingData: false }
        );
        return true;
    }
    private closeOpenPathByMerge(
        contourIndex: number,
        reuseTransaction: boolean = false
    ): boolean {
        return this.runStructuralPathMutation<true>({
            contourIndex,
            expectClosed: false,
            label: 'Close path',
            transactionOptions: { reuseTransaction },
            syncContourBeforeCommit: true,
            recomputeKeyedMetrics: true,
            mutate: (ctx, activePath, pathIndex) => {
                if (!activePath._closeOpenPathByMerge()) return false;
                for (const linkedDrawing of ctx.linkedDrawings)
                    linkedDrawing.paths?.[pathIndex]?._closeOpenPathByMerge();
                return true;
            },
            getSelectedPoint: () => ({ contourIndex, nodeIndex: 0 })
        });
    }
    private notePendingCommandPathEdit(kind: 'draw' | 'convert'): void {
        if (!this.pendingCommandPathEdit) {
            this.pendingCommandPathEdit = {
                didDraw: false,
                didConvertLine: false
            };
        }
        if (kind === 'draw') this.pendingCommandPathEdit.didDraw = true;
        else this.pendingCommandPathEdit.didConvertLine = true;
    }
    private prepareStructuralOutlineCompile(
        changeSource: string = 'keyboard-outline'
    ): void {
        fontManager.setEditingCompileContext(changeSource, null);
    }
    private queueStructuralOutlineCompileFromModel(
        _errorLabel: string,
        _useFullWorkerCacheUpdate: boolean = false
    ): void {
        const currentFont = fontManager.currentFont;
        if (!currentFont) return;
        if (
            !this.syncDrawingTargetsToCanonicalStorage(
                this.getCurrentGlyphStructuralDrawingTargets(),
                { contextLabel: 'structural preview drawing' }
            )
        )
            return;
        currentFont.markDirty?.('keyboard-outline');
        void fontManager.updateDirtyIndicator();
    }
    private finalizePendingCommandPathEdit(): void {
        const pendingEdit = this.pendingCommandPathEdit;
        this.activePathDrawingSession = null;
        this.pendingCommandPathEdit = null;
        if (!pendingEdit) return;
        const label = pendingEdit.didDraw
            ? pendingEdit.didConvertLine
                ? 'Edit path'
                : 'Draw path'
            : pendingEdit.didConvertLine
              ? 'Convert'
              : null;
        if (!label) return;
        const currentGlyphModel = this.getCurrentGlyphModel();
        const drawingId = this.getCurrentDrawingId();
        const bboxCenterAnchorScreen =
            this.getBoundingBoxCenterScreenPosition();
        const drawingTargets = this.getCurrentGlyphStructuralDrawingTargets();
        let affectedGlyphNames: Set<string>;
        try {
            affectedGlyphNames = this.withSyncTransaction(label, () => {
                const recomputedGlyphNames = this.recomputeMetricsKeysForGlyph(
                    currentGlyphModel?.name
                );
                this.commitStructuralOutlineChange(label, {
                    reuseTransaction: true,
                    layerTargets: drawingTargets.length
                        ? drawingTargets
                        : undefined
                });
                return recomputedGlyphNames;
            });
        } catch (error) {
            recoverRefusedEdit(this, error);
            this.syncEditToolAvailability();
            return;
        }
        this.dispatchStandaloneGlyphChanged(currentGlyphModel?.name, drawingId);
        this.refreshKeyedMetricsAfterStructuralEdit(
            affectedGlyphNames,
            bboxCenterAnchorScreen
        );
        this.performHitDetection(null);
        this.glyphCanvas.updatePropertyPanel();
        recordLiveTextDiagnostic(
            'outline.commandPath.finalizer.render',
            this.glyphCanvas.textRunEditor
        );
        this.glyphCanvas.render();
        this.syncEditToolAvailability();
    }
    onGlyphSelected() {
        // Perform mouse hit detection for objects at current mouse position
        if (this.active && this.selectedDrawingId && this.drawingData) {
            this.updateHoveredGuideHandle();
            this.updateHoveredComponent();
            this.updateHoveredPointAndAnchor();
            this.yieldComponentHoverToOutlineChrome();
            this.updateHoveredAddPointPreview();
        }
        this.syncEditToolAvailability();
    }
    private syncCurrentContourDataFromModel(
        pathIndex: number,
        shapeIndex: number = pathIndex
    ): void {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const currentDrawingModel = this.getCurrentDrawingModel();
        const path = currentDrawingModel?.paths?.[pathIndex];
        const shape = currentDrawingData?.shapes?.[shapeIndex];
        const contour = getPathShapeData(shape);
        if (!currentDrawingData || !path) return;
        const pathData = cloneJsonValue(path.toJSON()) as Babelfont.Path;
        const normalizedNodes = pathData.nodes;
        const normalizedPathData: Babelfont.Path = {
            ...pathData,
            nodes: normalizedNodes.map((node: Babelfont.Node) => ({
                ...node
            })),
            closed: Boolean(pathData.closed)
        };
        if (!contour || typeof contour !== 'object') {
            if (!currentDrawingData.shapes) currentDrawingData.shapes = [];
            currentDrawingData.shapes.splice(shapeIndex, 0, normalizedPathData);
            return;
        }
        contour.nodes = normalizedPathData.nodes;
        contour.closed = normalizedPathData.closed;
    }
    private syncCurrentExactDrawingDataFromModel(): void {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const currentDrawingModel = this.getCurrentDrawingModel();
        const workingCopyVerticalMetrics = (
            currentDrawingData as unknown as {
                _verticalMetrics?: Record<string, number> | null;
            } | null
        )?._verticalMetrics;
        const retainedVerticalMetrics =
            workingCopyVerticalMetrics ||
            this.renderVerticalMetrics ||
            this.getVerticalMetricsForDrawing(
                currentDrawingModel,
                fontManager.currentFont?.fontModel
            );
        const restoreRetainedVerticalMetrics = (): void => {
            const stackDrawing =
                this.getCurrentDrawingDataFromStack() as unknown as {
                    _verticalMetrics?: Record<string, number> | null;
                } | null;
            // Model toJSON has no `_verticalMetrics`. DrawingDataNormalizer then
            // writes `null`, which Object.assign would otherwise leave on the
            // working copy so the next keyboard/sidebearing sync has nothing
            // to retain and the metrics underlay vanishes until fetchDrawingData.
            if (stackDrawing && retainedVerticalMetrics)
                stackDrawing._verticalMetrics = retainedVerticalMetrics;
            this.setRenderVerticalMetrics(
                retainedVerticalMetrics
                    ? { _verticalMetrics: retainedVerticalMetrics }
                    : stackDrawing
            );
        };
        if (
            !currentDrawingData ||
            !currentDrawingModel ||
            typeof currentDrawingModel.toJSON !== 'function'
        ) {
            restoreRetainedVerticalMetrics();
            return;
        }
        const rawDrawingData = currentDrawingModel.toJSON();
        const exactNormalized = this.preserveMissingDrawingFields(
            DrawingDataNormalizer.normalize(rawDrawingData, false),
            rawDrawingData
        );
        if (!exactNormalized) return;
        if (currentDrawingData.id !== currentDrawingModel.id) {
            // A virtual background receives a persisted sibling ID when its
            // first path is added. Its old canvas snapshot belongs to the
            // virtual ID, so replace it rather than merging across identities.
            this.applyExactSelectedDrawingData(rawDrawingData);
            restoreRetainedVerticalMetrics();
            return;
        }
        const preferExactComponentTransforms =
            this.shouldPreferExactSelectedDrawingComponentTransforms(
                currentDrawingModel
            );
        if (exactNormalized.shapes && currentDrawingData.shapes?.length) {
            exactNormalized.shapes = this.mergeSelectedDrawingShapes(
                exactNormalized.shapes,
                currentDrawingData.shapes,
                preferExactComponentTransforms
            );
        }
        Object.assign(currentDrawingData, exactNormalized);
        restoreRetainedVerticalMetrics();
    }
    private getPathModelForContour(contourIndex: number): Path | null {
        const currentDrawingModel = this.getCurrentDrawingModel();
        const shape = currentDrawingModel?.shapes?.[contourIndex];
        if (shape && typeof shape.isPath === 'function' && shape.isPath())
            return shape.asPath();
        return null;
    }
    private canProportionalNudgePoint(point: Point): boolean {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const contour = getEditableContour(
            currentDrawingData?.shapes?.[point.contourIndex]
        );
        const node = contour?.nodes?.[point.nodeIndex];
        if (!contour || !node || !isOnCurveNode(node)) return false;
        return Boolean(
            captureAdjacentCurveNudgeSegment(
                contour.nodes,
                contour.closed,
                point.nodeIndex,
                -1
            ) ||
            captureAdjacentCurveNudgeSegment(
                contour.nodes,
                contour.closed,
                point.nodeIndex,
                1
            )
        );
    }
    private _captureProportionalNudgeDrag(points: Point[]): boolean {
        this._proportionalNudgeDrag = null;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData?.shapes?.length || !points.length) return false;
        const getContourData = createContourLookup(currentDrawingData.shapes);
        const selectedOnCurveKeys = new Set<string>();
        const onCurvePoints: Point[] = [];
        for (const pt of points) {
            const contour = getContourData(pt.contourIndex);
            const node = contour?.nodes?.[pt.nodeIndex];
            if (!contour || !node || !isOnCurveNode(node)) continue;
            const key = `${pt.contourIndex}:${pt.nodeIndex}`;
            if (selectedOnCurveKeys.has(key)) continue;
            selectedOnCurveKeys.add(key);
            onCurvePoints.push({ ...pt });
        }
        if (onCurvePoints.length === 0) return false;
        let hasAnyCurveSegment = false;
        const entries: NonNullable<
            OutlineEditor['_proportionalNudgeDrag']
        >['entries'] = [];
        for (const pt of onCurvePoints) {
            const contour = getContourData(pt.contourIndex)!;
            const node = contour.nodes[pt.nodeIndex];
            const rawPrev = captureAdjacentCurveNudgeSegment(
                contour.nodes,
                contour.closed,
                pt.nodeIndex,
                -1
            );
            const rawNext = captureAdjacentCurveNudgeSegment(
                contour.nodes,
                contour.closed,
                pt.nodeIndex,
                1
            );
            const rigidHandles: Array<{
                nodeIndex: number;
                x: number;
                y: number;
            }> = [];
            let prevSeg: PenNudgeSegmentSnapshot | null = null;
            if (rawPrev) {
                if (
                    selectedOnCurveKeys.has(
                        `${pt.contourIndex}:${rawPrev.anchorIndex}`
                    )
                ) {
                    rigidHandles.push({
                        nodeIndex: rawPrev.nearIndex,
                        x: rawPrev.nearStart.x,
                        y: rawPrev.nearStart.y
                    });
                } else {
                    prevSeg = rawPrev;
                    hasAnyCurveSegment = true;
                }
            }
            let nextSeg: PenNudgeSegmentSnapshot | null = null;
            if (rawNext) {
                if (
                    selectedOnCurveKeys.has(
                        `${pt.contourIndex}:${rawNext.anchorIndex}`
                    )
                ) {
                    rigidHandles.push({
                        nodeIndex: rawNext.nearIndex,
                        x: rawNext.nearStart.x,
                        y: rawNext.nearStart.y
                    });
                } else {
                    nextSeg = rawNext;
                    hasAnyCurveSegment = true;
                }
            }
            entries.push({
                contourIndex: pt.contourIndex,
                nodeIndex: pt.nodeIndex,
                startPos: {
                    x: node.x,
                    y: node.y,
                    smooth: Boolean(node.smooth)
                },
                prevSeg,
                nextSeg,
                rigidHandles
            });
        }
        if (!hasAnyCurveSegment) return false;
        this._proportionalNudgeDrag = {
            totalDeltaX: 0,
            totalDeltaY: 0,
            entries
        };
        return true;
    }
    private _applyProportionalNudgeDragDelta(
        deltaX: number,
        deltaY: number
    ): void {
        const drag = this._proportionalNudgeDrag;
        if (!drag || (deltaX === 0 && deltaY === 0)) return;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData?.shapes) return;
        drag.totalDeltaX += deltaX;
        drag.totalDeltaY += deltaY;
        const getContourData = createContourLookup(currentDrawingData.shapes);
        for (const entry of drag.entries) {
            const contour = getContourData(entry.contourIndex);
            if (!contour) continue;
            const node = contour.nodes[entry.nodeIndex];
            if (node) {
                node.x = entry.startPos.x + drag.totalDeltaX;
                node.y = entry.startPos.y + drag.totalDeltaY;
            }
            applyInterpolatedNudgeSegment(
                contour.nodes,
                entry.prevSeg,
                entry.startPos,
                drag.totalDeltaX,
                drag.totalDeltaY
            );
            applyInterpolatedNudgeSegment(
                contour.nodes,
                entry.nextSeg,
                entry.startPos,
                drag.totalDeltaX,
                drag.totalDeltaY
            );
            for (const rigid of entry.rigidHandles) {
                const handle = contour.nodes[rigid.nodeIndex];
                if (handle) {
                    handle.x = rigid.x + drag.totalDeltaX;
                    handle.y = rigid.y + drag.totalDeltaY;
                }
            }
        }
    }
    private canSlideSmoothPointOnCurve(point: Point): boolean {
        const path = this.getPathModelForContour(point.contourIndex);
        if (typeof path?._canSlideSmoothOnCurve === 'function')
            return Boolean(path._canSlideSmoothOnCurve(point.nodeIndex));
        return canSlideSmoothOnCurveFromContour(
            getEditableContour(
                this.getCurrentDrawingDataFromStack()?.shapes?.[
                    point.contourIndex
                ]
            ),
            point.nodeIndex
        );
    }
    /**
     * Switch an in-progress point drag to along-curve sliding when the
     * current selection is a single smooth node between two curves.
     */
    private tryBeginAlongCurveSlideFromCurrentSelection(): boolean {
        if (this.selectedPoints.length !== 1) return false;
        const currentPoint = this.selectedPoints[0];
        if (!this.canSlideSmoothPointOnCurve(currentPoint)) return false;
        this.isSlidingSmoothPointAlongCurve = true;
        this._dragType = 'slide-point';
        this._smoothOnCurveAltDragConstraint = null;
        this._pointDragPreserveHandlePositions = false;
        this.lastGlyphX = null;
        this.lastGlyphY = null;
        return true;
    }
    private slideSelectedSmoothPointAlongCurve(
        pointerX: number,
        pointerY: number
    ): boolean {
        if (this.selectedPoints.length !== 1) return false;
        const currentDrawingModel = this.getCurrentDrawingModel();
        const currentPoint = this.selectedPoints[0];
        const activePath = this.getPathModelForContour(
            currentPoint.contourIndex
        );
        if (!currentDrawingModel || !activePath) return false;
        const linkedDrawings = currentDrawingModel._getLinkedDrawings?.() || [];
        let result: {
            insertedNodeIndex: number;
            changed: boolean;
            t: number;
        } | null = null;
        if (!this.checkOutlineWriteAllowed('Slide point')) return false;
        withSuppressedModelRecording(() => {
            result = activePath._slideSmoothOnCurve(currentPoint.nodeIndex, {
                x: pointerX,
                y: pointerY
            });
            if (!result) return;
            for (const linkedDrawing of linkedDrawings) {
                const linkedShape =
                    linkedDrawing.shapes?.[currentPoint.contourIndex];
                const linkedPath =
                    linkedShape &&
                    typeof linkedShape.isPath === 'function' &&
                    linkedShape.isPath()
                        ? linkedShape.asPath()
                        : null;
                if (!linkedPath) continue;
                linkedPath._slideSmoothOnCurveAtT(
                    currentPoint.nodeIndex,
                    result.t
                );
            }
        });
        const slideResult = result as {
            insertedNodeIndex: number;
            changed: boolean;
            t: number;
        } | null;
        if (!slideResult) return false;
        const pathIndex = this.getPathIndexForShapeIndex(
            currentPoint.contourIndex
        );
        if (pathIndex !== null) {
            this.syncCurrentContourDataFromModel(
                pathIndex,
                currentPoint.contourIndex
            );
        }
        this.selectedPoints = [
            {
                contourIndex: currentPoint.contourIndex,
                nodeIndex: slideResult.insertedNodeIndex
            }
        ];
        return slideResult.changed;
    }
    moveSelectedPoints(
        deltaX: number,
        deltaY: number,
        preserveHandlePositions: boolean = false,
        options?: {
            deferRender?: boolean;
            deferAdvanceRefreshUntilCompile?: boolean;
            useVisibleDragScope?: boolean;
        }
    ): Set<string> | null {
        // Move all selected points by the given delta
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (
            !currentDrawingData ||
            !currentDrawingData.shapes ||
            this.selectedPoints.length === 0
        )
            return null;
        this.applySelectedPointMove(
            currentDrawingData,
            deltaX,
            deltaY,
            preserveHandlePositions
        );
        return this.finalizeSelectedGeometryMove(options);
    }
    private finalizeSelectedGeometryMove(options?: {
        deferRender?: boolean;
        deferAdvanceRefreshUntilCompile?: boolean;
        useVisibleDragScope?: boolean;
    }): Set<string> {
        const metricsUpdate = this.applyMetricsKeysToCurrentEditedDrawing(
            true,
            {
                useVisibleDragScope: options?.useVisibleDragScope === true,
                rebuildAutomaticComposites: true,
                deferAdvanceRefreshUntilCompile:
                    options?.deferAdvanceRefreshUntilCompile === true
            }
        );
        this.glyphCanvas.updatePropertyPanel();
        if (!options?.deferRender) this.glyphCanvas.render();
        return (
            metricsUpdate?.affectedGlyphNames ||
            new Set(
                [this.getCurrentGlyphModel()?.name].filter(
                    (glyphName): glyphName is string => !!glyphName
                )
            )
        );
    }
    moveSelectedAnchors(
        deltaX: number,
        deltaY: number,
        options?: {
            limitToDragVisibleGlyphs?: boolean;
            deferRender?: boolean;
        }
    ): boolean {
        // Move all selected anchors by the given delta
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (
            !currentDrawingData ||
            !currentDrawingData.anchors ||
            this.selectedAnchors.length === 0
        )
            return false;
        for (const anchorIndex of this.selectedAnchors) {
            const anchor = currentDrawingData.anchors[anchorIndex];
            if (anchor) {
                anchor.x += deltaX;
                anchor.y += deltaY;
            }
        }
        // Rebuild auto-composites before saving so downstream drawing data
        // is current when the preview overlay is staged and when the
        // debounced Yjs history entry is finally recorded.
        this._anchorAffectedGlyphNames =
            this.rebuildAutomaticCompositesForCurrentEditedGlyph(
                options?.limitToDragVisibleGlyphs
                    ? { limitToDragVisibleGlyphs: true }
                    : undefined
            );
        if (!options?.deferRender) this.glyphCanvas.render();
        return true;
    }
    moveSelectedComponents(
        deltaX: number,
        deltaY: number,
        options?: {
            deferRender?: boolean;
            deferAdvanceRefreshUntilCompile?: boolean;
            useVisibleDragScope?: boolean;
        }
    ): Set<string> | null {
        // Move all selected components by the given delta.
        // Use the stacked nested drawing (same as mouse drag), not root drawingData.
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (
            !currentDrawingData ||
            !currentDrawingData.shapes ||
            this.selectedComponents.length === 0
        )
            return null;
        // Gate on the *current* nested drawing being auto-composed. Entering a
        // non-auto nested glyph from an auto-composed base must still nudge.
        if (this.isAutomaticComposedDrawing()) {
            this.glyphCanvas.updatePropertyPanel();
            if (!options?.deferRender) this.glyphCanvas.render();
            return null;
        }
        for (const compIndex of this.selectedComponents) {
            const shape = currentDrawingData.shapes[compIndex];
            if (shape && 'reference' in shape) {
                if (!shape.transform) {
                    // Initialize transform if it doesn't exist
                    shape.transform = identityDecomposed();
                } else if (Array.isArray(shape.transform)) {
                    // Convert legacy array format to DecomposedAffine before mutating
                    shape.transform = DecomposedAffineTransform.fromAffine(
                        shape.transform
                    );
                }
                const transform = shape.transform as Babelfont.DecomposedAffine;
                if (!transform.translation) transform.translation = [0, 0];
                transform.translation[0] += deltaX;
                transform.translation[1] += deltaY;
            }
        }
        return this.finalizeSelectedGeometryMove(options);
    }
    private syncKeyboardOutlineDrawingEdit(
        label: string,
        metricsUpdate?: { affectedGlyphNames: Set<string> } | null
    ): void {
        // Use the unified recomposition closure to derive complete replay
        // targets (source drawing + composite dependents + automatic composites
        // + metrics-key dependents).  This is the committed path, so scope
        // is always 'all'.
        const { activeDrawingId, sourceTargets } =
            this.getActiveDrawingSourceTargets();
        const editKinds = this.getCurrentSelectionEditKinds();
        // Default to outline if the selection doesn't narrow it
        if (editKinds.size === 0) editKinds.add('outline');
        const closure = this.computeRecompositionClosure({
            sourceTargets,
            editKinds,
            scope: 'all',
            activeDrawingId
        });
        const { changedDrawingTargets, workerReplayTargets } =
            resolveDrawingSyncTargetsFromClosure(closure, sourceTargets);
        this._syncCurrentGlyphToYDoc(
            label,
            undefined,
            undefined,
            null,
            {
                changedDrawingTargets,
                workerReplayTargets
            },
            this.getCommittedCompileMetadata('keyboard-outline')
        );
    }
    private getCurrentDirectSidebearing(side: 'left' | 'right'): number | null {
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData || currentDrawingData.isInterpolated)
            return null;
        const bounds = Drawing.calculateBoundingBox(
            currentDrawingData,
            false,
            fontManager.currentFont?.fontModel,
            currentDrawingData.master?.master
        );
        if (side === 'left') return bounds ? bounds.minX : 0;
        return bounds
            ? (currentDrawingData.width || 0) - bounds.maxX
            : currentDrawingData.width || 0;
    }
    private getDirectSidebearingsForDrawingData(drawingData: {
        width?: number;
        master?: { master?: string } | null;
    }): { left: number; right: number } {
        const bounds = Drawing.calculateBoundingBox(
            drawingData,
            false,
            fontManager.currentFont?.fontModel,
            drawingData.master?.master
        );
        const width = Number(drawingData.width) || 0;
        return {
            left: bounds ? bounds.minX : 0,
            right: bounds ? width - bounds.maxX : width
        };
    }
    private inferEditedSideFromSidebearingDelta(
        previousSidebearings: { left: number; right: number },
        nextSidebearings: { left: number; right: number }
    ): SidebearingSide | null {
        const epsilon = 0.01;
        const leftDelta = Math.abs(
            nextSidebearings.left - previousSidebearings.left
        );
        const rightDelta = Math.abs(
            nextSidebearings.right - previousSidebearings.right
        );
        if (leftDelta <= epsilon && rightDelta <= epsilon) return null;
        if (leftDelta > rightDelta + epsilon) return 'left';
        if (rightDelta > leftDelta + epsilon) return 'right';
        return null;
    }
    private applyPendingSidebearingBackgroundTranslation(): void {
        const deltaX = this._pendingSidebearingBackgroundDeltaX;
        if (deltaX === 0) return;
        this._pendingSidebearingBackgroundDeltaX = 0;
        if (!this.isEditingBackgroundDrawing()) {
            this.getCurrentDrawingModel()?.translateMaterializedBackgroundDrawingContentsX?.(
                deltaX
            );
        }
    }
    private applySidebearingDelta(
        side: 'left' | 'right',
        sidebearingDelta: number,
        options: { deferBackgroundCommit?: boolean } = {}
    ): boolean {
        if (this.isEditingBackgroundDrawing() || sidebearingDelta === 0)
            return false;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData || currentDrawingData.isInterpolated)
            return false;
        const bboxCenterAnchorScreen =
            this.getBoundingBoxCenterScreenPosition();
        const previousWidth = currentDrawingData.width;
        this._pendingSidebearingBboxCenterAnchorScreen = bboxCenterAnchorScreen;
        if (side === 'left') {
            translateDrawingContentsX(
                {
                    shapes: currentDrawingData.shapes || [],
                    anchors: currentDrawingData.anchors || [],
                    getPathNodes: (shape) => {
                        const pathData = getPathShapeData(shape);
                        if (
                            !pathData ||
                            typeof pathData !== 'object' ||
                            !('nodes' in pathData) ||
                            !Array.isArray(pathData.nodes)
                        )
                            return null;
                        return pathData.nodes as Babelfont.Node[];
                    },
                    getOrCreateComponentTransform: (shape) => {
                        const componentData = getComponentShapeData(shape);
                        if (
                            !componentData ||
                            typeof componentData !== 'object' ||
                            !('reference' in componentData)
                        )
                            return null;
                        if (!componentData.transform)
                            componentData.transform = identityDecomposed();
                        else if (Array.isArray(componentData.transform)) {
                            componentData.transform =
                                DecomposedAffineTransform.fromAffine(
                                    componentData.transform
                                );
                        }
                        return componentData.transform as Babelfont.DecomposedAffine;
                    },
                    shiftAnchor: (anchor, deltaX) => {
                        anchor.x += deltaX;
                    }
                },
                sidebearingDelta
            );
            if (options.deferBackgroundCommit)
                this._pendingSidebearingBackgroundDeltaX += sidebearingDelta;
            else {
                this.getCurrentDrawingModel()?.translateMaterializedBackgroundDrawingContentsX?.(
                    sidebearingDelta
                );
            }
        }
        currentDrawingData.width =
            (currentDrawingData.width || 0) + sidebearingDelta;
        const parsed = this.parseGlyphStack();
        const glyphName =
            parsed.length > 0
                ? parsed[parsed.length - 1].glyphName
                : this.glyphCanvas.getCurrentGlyphName();
        const currentDrawingId = this.getCurrentDrawingId();
        let glyphAdvances: Record<string, number> | undefined;
        let previousGlyphAdvances: Record<string, number> | undefined;
        let nextWidth = currentDrawingData.width || 0;
        let affectedGlyphNames = new Set(
            [glyphName].filter(Boolean) as string[]
        );
        if (glyphName && currentDrawingId) {
            const stationId =
                typeof currentDrawingData.master === 'object' &&
                currentDrawingData.master
                    ? (currentDrawingData.master as { master?: string })
                          .master || null
                    : null;
            const advanceSnapshotGlyphNames = new Set<string>([glyphName]);
            const pendingMetricsKeyGlyphNames = [glyphName];
            while (pendingMetricsKeyGlyphNames.length > 0) {
                const sourceGlyphName = pendingMetricsKeyGlyphNames.shift();
                if (!sourceGlyphName) continue;
                for (const dependentGlyphName of fontManager.currentFont?.fontModel?.collectMetricsKeyDependentGlyphs?.(
                    new Set([sourceGlyphName])
                ) || []) {
                    if (advanceSnapshotGlyphNames.has(dependentGlyphName))
                        continue;
                    advanceSnapshotGlyphNames.add(dependentGlyphName);
                    pendingMetricsKeyGlyphNames.push(dependentGlyphName);
                }
            }
            // The post-recomposition width map also includes visible automatic
            // composites. Snapshot that same scope before mutating the source;
            // otherwise an unchanged composite width is mistaken for a delta.
            const fontModel = fontManager.currentFont?.fontModel;
            if (fontModel?.collectComponentDependentGlyphs) {
                for (const metricsGlyphName of advanceSnapshotGlyphNames) {
                    for (const automaticGlyphName of fontManager.getAutomaticCompositionDragScopeGlyphNames?.(
                        metricsGlyphName
                    ) || [])
                        advanceSnapshotGlyphNames.add(automaticGlyphName);
                }
            }
            previousGlyphAdvances = this.collectLiveAdvanceWidths(
                advanceSnapshotGlyphNames,
                currentDrawingId,
                stationId
            );
            this.syncEditorDrawingIntoModelForRecomposition(
                glyphName,
                currentDrawingId,
                currentDrawingData
            );
            const closure = this.computeRecompositionClosure({
                sourceTargets: [{ glyphName, layerId: currentDrawingId }],
                editKinds: new Set(['sidebearing']),
                scope: this.isDraggingSidebearing ? 'visible' : 'all'
            });
            affectedGlyphNames = closure.affectedGlyphNames;
            // Keyboard and property-panel edits persist immediately after this
            // method. Replace their working copy with the authoritative
            // recomposed drawing before it can overwrite rebuilt geometry.
            if (!this.isDraggingSidebearing)
                this.syncCurrentExactDrawingDataFromModel();
            // Pull editor working-copy width back only after the closure so
            // metrics/rebuild adjustments win, and never clobber the live
            // edit with a stale pre-sync model width.
            const drawingModel = fontManager.currentFont?.fontModel
                ?.findGlyph(glyphName)
                ?.findDrawingById(currentDrawingId);
            if (drawingModel && typeof drawingModel.width === 'number') {
                currentDrawingData.width = drawingModel.width;
                nextWidth = drawingModel.width;
            }
            const widthGlyphNames = new Set<string>([
                glyphName,
                ...closure.recomposeTargets.map((target) => target.glyphName)
            ]);
            glyphAdvances = this.collectLiveAdvanceWidths(
                widthGlyphNames,
                currentDrawingId,
                stationId
            );
            this.ensureLiveSidebearingSessionBaselines(
                previousGlyphAdvances || glyphAdvances
            );
            this._lastLiveSidebearingAdvances = { ...glyphAdvances };
            this._lastLiveSidebearingRecomposeTargets =
                normalizeWorkerReplayTargets([
                    ...(this._lastLiveSidebearingRecomposeTargets || []),
                    ...closure.recomposeTargets
                ]);
            this._lastLiveSidebearingPreviewTargets =
                normalizeWorkerReplayTargets([
                    {
                        glyphName,
                        layerId: currentDrawingId
                    },
                    ...this._lastLiveSidebearingRecomposeTargets
                ]);
            this._lastLiveSidebearingWidthGlyphNames = widthGlyphNames;
        }
        if (!this.isDraggingSidebearing)
            this._sidebearingAffectedGlyphNames = affectedGlyphNames;
        const deferKeyboardSidebearingAdvanceSync =
            this._keyboardPreviewCommitState.sidebearingActive &&
            Boolean(window.fontCompilation?.isInitialized);
        if (!deferKeyboardSidebearingAdvanceSync) {
            const { widthDelta } = applyLiveSidebearingVisualSync(
                this.glyphCanvas,
                {
                    glyphName,
                    glyphAdvanceDeltas: glyphAdvances
                        ? this.computeLiveAdvanceDeltas(
                              previousGlyphAdvances || {},
                              glyphAdvances
                          )
                        : { [glyphName]: nextWidth - previousWidth },
                    side,
                    previousWidth,
                    nextWidth,
                    render: false
                }
            );
            void widthDelta;
        }
        if (this.isLiveSidebearingInteractionActive())
            this.activeSidebearingDragLayout = { width: nextWidth };
        if (!deferKeyboardSidebearingAdvanceSync)
            this.applyBoundingBoxCenterScreenAnchor(bboxCenterAnchorScreen);
        if (!this.isDraggingSidebearing && bboxCenterAnchorScreen) {
            this._pendingSidebearingBboxCenterAnchorScreen =
                bboxCenterAnchorScreen;
        }
        if (this.isDraggingSidebearing) {
            // Pan and live advance changes alter screen→glyph conversion.
            // Rebase to the post-mutation pointer position rather than adding
            // an approximate width delta, which made the LSB handle drift.
            const pointer = this.transformMouseToComponentSpace();
            if (pointer) {
                this.lastGlyphX = pointer.glyphX;
                this.lastGlyphY = pointer.glyphY;
            }
        }
        return true;
    }
    setSidebearingValue(side: 'left' | 'right', targetValue: number): boolean {
        if (
            this.isEditingBackgroundDrawing() ||
            this.isAutomaticComposedDrawing()
        )
            return false;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (currentDrawingData?.isInterpolated) return false;
        const currentSidebearing = this.getCurrentDirectSidebearing(side);
        if (currentSidebearing === null) return false;
        // Plain numeric set means the user wants this exact value as a direct
        // sidebearing — clear any existing metrics key so the next
        // recomputeMetricsKeys pass doesn't re-derive the width back to the
        // keyed value (BUG: typing `60` over an existing `=50` left the key
        // intact and snapped back).
        if (!this.checkOutlineWriteAllowed('Set sidebearing')) return false;
        const previousPanX = this.glyphCanvas?.viewportManager?.panX;
        const previousPanY = this.glyphCanvas?.viewportManager?.panY;
        const bridge = window.patchSyncEngine;
        const hasTransaction = typeof bridge?.beginTransaction === 'function';
        if (hasTransaction) {
            bridge.beginTransaction('Set sidebearing', null, {
                compileChangeSource: 'keyboard-sidebearing',
                compileEditType: null
            });
        }
        let failed = false;
        try {
            const drawing = this.getSelectionScopeDrawingModel(
                this.getCurrentDrawingId()
            );
            const clearedKey = Boolean(
                drawing &&
                typeof drawing.clearEffectiveSidebearingKey === 'function' &&
                drawing.clearEffectiveSidebearingKey(side)
            );
            const delta = targetValue - currentSidebearing;
            const appliedDelta = this.applySidebearingDelta(side, delta);
            if (!appliedDelta && !(clearedKey && delta === 0)) {
                failed = true;
                return false;
            }
            this.saveDrawingData('keyboard-sidebearing');
            // Use unified recomposition closure.
            const { sourceTargets } = this.getActiveDrawingSourceTargets();
            const changedDrawingTargets = normalizeWorkerReplayTargets([
                ...sourceTargets,
                ...this._lastLiveSidebearingRecomposeTargets
            ]);
            const workerReplayTargets = normalizeWorkerReplayTargets(
                this._lastLiveSidebearingPreviewTargets.length > 0
                    ? this._lastLiveSidebearingPreviewTargets
                    : sourceTargets
            );
            this._syncCurrentGlyphToYDoc(
                'Set sidebearing',
                formatSidebearingHistoryValue(side, currentSidebearing),
                formatSidebearingHistoryValue(side, targetValue),
                side,
                {
                    changedDrawingTargets,
                    workerReplayTargets,
                    sourceDrawingIsRecomposed: true,
                    authoritativeOptionalDrawingFields: [
                        'anchors',
                        'format_specific'
                    ]
                },
                this.getCommittedCompileMetadata('keyboard-sidebearing')
            );
        } catch (error) {
            failed = true;
            throw error;
        } finally {
            this.finishSyncTransactionIfNeeded(bridge, hasTransaction, failed);
            if (failed) {
                this.revertLiveSidebearingSessionAdvances();
                if (
                    typeof previousPanX === 'number' &&
                    Number.isFinite(previousPanX) &&
                    this.glyphCanvas?.viewportManager
                )
                    this.glyphCanvas.viewportManager.panX = previousPanX;
                if (
                    typeof previousPanY === 'number' &&
                    Number.isFinite(previousPanY) &&
                    this.glyphCanvas?.viewportManager
                )
                    this.glyphCanvas.viewportManager.panY = previousPanY;
                this.syncCurrentExactDrawingDataFromModel();
            }
            this.clearLiveSidebearingSessionBaselines();
        }
        return true;
    }
    private adjustSelectedSidebearing(deltaX: number): boolean {
        if (
            !this.selectedSidebearingHandle ||
            !this.selectedSidebearingHandle.editable ||
            deltaX === 0
        )
            return false;
        const side = this.selectedSidebearingHandle.side;
        const sidebearingDelta = side === 'left' ? -deltaX : deltaX;
        return this.applySidebearingDelta(side, sidebearingDelta, {
            deferBackgroundCommit: true
        });
    }
    moveSelectedSidebearing(
        deltaX: number,
        options: { render?: boolean } = {}
    ): boolean {
        if (!this.adjustSelectedSidebearing(deltaX)) return false;
        this.glyphCanvas.updatePropertyPanel();
        if (options.render !== false) this.glyphCanvas.render();
        return true;
    }
    _updateDraggedSidebearing(deltaX: number): void {
        if (!this.isDraggingSidebearing) return;
        this.adjustSelectedSidebearing(deltaX);
        // During sidebearing drag, queue a live downstream refresh so that
        // metrics-key cascades update incrementally without saveDrawingData.
        const now = performance.now();
        this.refreshLiveVisibleSidebearingDependents(now);
    }
    private applySelectedPointMove(
        currentDrawingData: Babelfont.Layer,
        deltaX: number,
        deltaY: number,
        preserveHandlePositions: boolean = false,
        snapSmoothHandleTriplet: boolean = false,
        pointerX?: number,
        pointerY?: number,
        constrainWithAltModifier: boolean = false,
        allowPointerFallback: boolean = false
    ): void {
        const getContourData = createContourLookup(currentDrawingData.shapes);
        const selectedPointKeys = new Set(
            this.selectedPoints.map(
                ({ contourIndex, nodeIndex }) => `${contourIndex}:${nodeIndex}`
            )
        );
        const smoothAnchorsToRealign = new Set<string>();
        const movedOffCurveHandles: Array<{
            contourIndex: number;
            nodeIndex: number;
        }> = [];
        for (const { contourIndex, nodeIndex } of this.selectedPoints) {
            const contour = getContourData(contourIndex);
            const node = contour?.nodes[nodeIndex];
            if (!contour || !node || !isOnCurveNode(node)) continue;
            const { prevIndex, nextIndex } = getAdjacentNodeIndices(
                contour,
                nodeIndex
            );
            if (prevIndex !== null && isOffCurveNode(contour.nodes[prevIndex]))
                selectedPointKeys.delete(`${contourIndex}:${prevIndex}`);
            if (nextIndex !== null && isOffCurveNode(contour.nodes[nextIndex]))
                selectedPointKeys.delete(`${contourIndex}:${nextIndex}`);
        }
        for (const { contourIndex, nodeIndex } of this.selectedPoints) {
            if (!selectedPointKeys.has(`${contourIndex}:${nodeIndex}`))
                continue;
            const contour = getContourData(contourIndex);
            const node = contour?.nodes[nodeIndex];
            if (!contour || !node) continue;
            const freezeAdjacentHandlesForSmoothAlt =
                constrainWithAltModifier &&
                !!this._smoothOnCurveAltDragConstraint &&
                isOnCurveNode(node) &&
                contourIndex ===
                    this._smoothOnCurveAltDragConstraint.contourIndex &&
                nodeIndex === this._smoothOnCurveAltDragConstraint.nodeIndex;
            let adjustedDelta =
                preserveHandlePositions && isOnCurveNode(node)
                    ? getAltAnchorMoveDelta(contour, nodeIndex, deltaX, deltaY)
                    : { deltaX, deltaY };
            if (
                this._smoothOnCurveAltDragConstraint &&
                isOnCurveNode(node) &&
                this._snapDragStartNodePos &&
                this._snapDragStartMouseX !== null &&
                this._snapDragStartMouseY !== null &&
                contourIndex ===
                    this._smoothOnCurveAltDragConstraint.contourIndex &&
                nodeIndex === this._smoothOnCurveAltDragConstraint.nodeIndex
            ) {
                adjustedDelta = projectAltDragDelta(
                    node,
                    node.x + adjustedDelta.deltaX,
                    node.y + adjustedDelta.deltaY,
                    this._smoothOnCurveAltDragConstraint.linePointX,
                    this._smoothOnCurveAltDragConstraint.linePointY,
                    this._smoothOnCurveAltDragConstraint.directionX,
                    this._smoothOnCurveAltDragConstraint.directionY,
                    constrainWithAltModifier,
                    allowPointerFallback,
                    pointerX,
                    pointerY,
                    adjustedDelta
                );
            }
            if (
                this._offCurveAltDragConstraint &&
                isOffCurveNode(node) &&
                pointerX !== undefined &&
                pointerY !== undefined &&
                contourIndex === this._offCurveAltDragConstraint.contourIndex &&
                nodeIndex === this._offCurveAltDragConstraint.nodeIndex
            ) {
                adjustedDelta = projectAltDragDelta(
                    node,
                    pointerX,
                    pointerY,
                    this._offCurveAltDragConstraint.anchorX,
                    this._offCurveAltDragConstraint.anchorY,
                    this._offCurveAltDragConstraint.directionX,
                    this._offCurveAltDragConstraint.directionY,
                    constrainWithAltModifier,
                    allowPointerFallback,
                    pointerX,
                    pointerY,
                    adjustedDelta,
                    this._offCurveAltDragConstraint.anchorIsSmooth
                );
            }
            if (adjustedDelta.deltaX === 0 && adjustedDelta.deltaY === 0) {
                if (
                    isOffCurveNode(node) &&
                    constrainWithAltModifier &&
                    this._offCurveAltDragConstraint &&
                    contourIndex ===
                        this._offCurveAltDragConstraint.contourIndex &&
                    nodeIndex === this._offCurveAltDragConstraint.nodeIndex
                ) {
                    movedOffCurveHandles.push({ contourIndex, nodeIndex });
                }
                continue;
            }
            moveNodeByDelta(node, adjustedDelta.deltaX, adjustedDelta.deltaY);
            if (isOffCurveNode(node)) {
                movedOffCurveHandles.push({ contourIndex, nodeIndex });
            }
            if (
                isOnCurveNode(node) &&
                node.smooth &&
                !preserveHandlePositions &&
                !freezeAdjacentHandlesForSmoothAlt
            )
                smoothAnchorsToRealign.add(`${contourIndex}:${nodeIndex}`);
            if (!isOffCurveNode(node)) {
                const {
                    prevIndex: prevIndexForAlignment,
                    nextIndex: nextIndexForAlignment
                } = getAdjacentNodeIndices(contour, nodeIndex);
                if (
                    prevIndexForAlignment !== null &&
                    isOnCurveNode(contour.nodes[prevIndexForAlignment]) &&
                    contour.nodes[prevIndexForAlignment].smooth
                ) {
                    smoothAnchorsToRealign.add(
                        `${contourIndex}:${prevIndexForAlignment}`
                    );
                }
                if (
                    nextIndexForAlignment !== null &&
                    isOnCurveNode(contour.nodes[nextIndexForAlignment]) &&
                    contour.nodes[nextIndexForAlignment].smooth
                ) {
                    smoothAnchorsToRealign.add(
                        `${contourIndex}:${nextIndexForAlignment}`
                    );
                }
            }
            if (
                isOffCurveNode(node) ||
                preserveHandlePositions ||
                freezeAdjacentHandlesForSmoothAlt
            )
                continue;
            const { prevIndex, nextIndex } = getAdjacentNodeIndices(
                contour,
                nodeIndex
            );
            if (
                prevIndex !== null &&
                isOffCurveNode(contour.nodes[prevIndex])
            ) {
                moveNodeByDelta(
                    contour.nodes[prevIndex],
                    adjustedDelta.deltaX,
                    adjustedDelta.deltaY
                );
            }
            if (
                nextIndex !== null &&
                isOffCurveNode(contour.nodes[nextIndex])
            ) {
                moveNodeByDelta(
                    contour.nodes[nextIndex],
                    adjustedDelta.deltaX,
                    adjustedDelta.deltaY
                );
            }
        }
        for (const anchorKey of smoothAnchorsToRealign) {
            const [contourIndexString, anchorIndexString] =
                anchorKey.split(':');
            const contourIndex = Number(contourIndexString);
            const anchorIndex = Number(anchorIndexString);
            const contour = getContourData(contourIndex);
            if (contour) realignSmoothHandles(contour, anchorIndex);
        }
        const dualMovedSmoothAnchors = new Set<string>();
        for (const { contourIndex, nodeIndex } of movedOffCurveHandles) {
            const contour = getContourData(contourIndex);
            if (!contour) continue;
            const triplet = findSmoothHandleTriplet(
                contour,
                nodeIndex,
                isOnCurveNode
            );
            if (!triplet) continue;
            if (isOffCurveNode(triplet.oppositeNode)) {
                if (
                    selectedPointKeys.has(
                        `${contourIndex}:${triplet.oppositeIndex}`
                    )
                ) {
                    dualMovedSmoothAnchors.add(
                        `${contourIndex}:${triplet.neighborIndex}`
                    );
                    continue;
                }
                if (
                    constrainWithAltModifier &&
                    this._offCurveAltDragConstraint &&
                    contourIndex ===
                        this._offCurveAltDragConstraint.contourIndex &&
                    nodeIndex === this._offCurveAltDragConstraint.nodeIndex
                ) {
                    alignHandleAlongDirection(
                        triplet.neighborNode,
                        triplet.oppositeNode,
                        -this._offCurveAltDragConstraint.directionX,
                        -this._offCurveAltDragConstraint.directionY
                    );
                    continue;
                }
            }
            realignOppositeSmoothHandle(contour, nodeIndex);
        }
        for (const anchorKey of dualMovedSmoothAnchors) {
            const [contourIndexString, anchorIndexString] =
                anchorKey.split(':');
            const contourIndex = Number(contourIndexString);
            const anchorIndex = Number(anchorIndexString);
            const contour = getContourData(contourIndex);
            if (contour) realignSmoothHandles(contour, anchorIndex);
        }
        if (
            this.selectedPoints.length === 1 &&
            snapSmoothHandleTriplet &&
            pointerX !== undefined &&
            pointerY !== undefined
        ) {
            const { contourIndex, nodeIndex } = this.selectedPoints[0];
            const contour = getContourData(contourIndex);
            if (contour) {
                snapOffCurveHandleToAnchorAxis(
                    contour,
                    nodeIndex,
                    pointerX,
                    pointerY
                );
            }
        }
    }
    private togglePointSmoothSelection(points: Point[]): void {
        if (
            this._activeDragCommitPromise ||
            !this.checkOutlineWriteAllowed('Toggle smooth')
        )
            return;
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData || !currentDrawingData.shapes) return;
        const getContourData = createContourLookup(currentDrawingData.shapes);
        let changed = false;
        for (const point of points) {
            const contour = getContourData(point.contourIndex);
            const node = contour?.nodes[point.nodeIndex];
            if (!contour || !node || isOffCurveNode(node)) continue;
            if (
                !node.smooth &&
                !canOnCurvePointBeSmooth(contour, point.nodeIndex)
            )
                continue;
            node.smooth = !node.smooth;
            if (node.smooth)
                realignSmoothHandlesForToggle(contour, point.nodeIndex);
            changed = true;
        }
        if (!changed) return;
        const bridge = window.patchSyncEngine;
        const startedTransaction = Boolean(
            typeof bridge?.beginTransaction === 'function' &&
            !bridge.inTransaction
        );
        if (startedTransaction) {
            bridge?.beginTransaction?.('Toggle smooth', null, {
                compileChangeSource: 'keyboard-outline',
                compileEditType: null
            });
        }
        let metricsUpdate: ReturnType<
            OutlineEditor['applyMetricsKeysToCurrentEditedDrawing']
        > | null = null;
        try {
            metricsUpdate = this.applyMetricsKeysToCurrentEditedDrawing(false, {
                rebuildAutomaticComposites: true
            });
            this.saveDrawingData('keyboard-outline');
            this.syncKeyboardOutlineDrawingEdit('Toggle smooth', metricsUpdate);
            if (startedTransaction) bridge?.endTransaction?.();
        } catch (error) {
            if (startedTransaction) {
                if (typeof bridge?.abortTransaction === 'function') {
                    bridge.abortTransaction({
                        restoreModel: true,
                        glyphNames: this.getActiveTransactionAbortGlyphNames(
                            metricsUpdate?.affectedGlyphNames
                        )
                    });
                } else bridge?.endTransaction?.();
            }
            recoverRefusedEdit(this, error);
            return;
        }
        this.glyphCanvas.updatePropertyPanel();
        this.glyphCanvas.render();
    }
    togglePointSmooth(pointIndex: Point): void {
        this.togglePointSmoothSelection([pointIndex]);
    }
    /**
     * Delete selected nodes with proper segment merging across all linked drawings.
     * Handles off-curve nodes (converts to line), on-curve nodes with various
     * neighbor configurations (line-line, line-curve, curve-curve).
     */
    async deleteSelectedNodes(): Promise<void> {
        if (!(await this.settleActiveDragBeforeAction())) return;
        await this.flushKeyboardPreviewIfBusy();
        const ctx = this.getActiveDrawingContext();
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        const hasPointSelection = this.selectedPoints.length > 0;
        const hasAnchorSelection = this.selectedAnchors.length > 0;
        const hasComponentSelection = this.selectedComponents.length > 0;
        const hasGuideSelection = this.selectedGuideHandle !== null;
        if (
            !ctx ||
            !currentDrawingData ||
            (!hasPointSelection &&
                !hasAnchorSelection &&
                !hasComponentSelection &&
                !hasGuideSelection)
        )
            return;
        const currentDrawingModel = ctx.drawing;
        const currentGlyphModel = ctx.glyph;
        const linkedDrawings = ctx.linkedDrawings;
        // Group selected points by path/contour
        const pointsByPath = new Map<number, number[]>();
        for (const point of this.selectedPoints) {
            const indices = pointsByPath.get(point.contourIndex) || [];
            indices.push(point.nodeIndex);
            pointsByPath.set(point.contourIndex, indices);
        }
        const interpolatingDrawings = (currentGlyphModel.drawings || []).filter(
            (drawing: Drawing) => !!drawing.id
        );
        const bridge = window.patchSyncEngine;
        const structuralDrawingTargets = (
            hasAnchorSelection
                ? interpolatingDrawings
                : [currentDrawingModel, ...linkedDrawings]
        )
            .filter((drawing: Drawing) => !!drawing.id)
            .map((drawing: Drawing) => ({
                glyphName: currentGlyphModel.name,
                layerId: drawing.id!
            }));
        const fullContourIndices = new Set<number>();
        // Sort indices in descending order for each path (to maintain validity during deletion)
        for (const [pathIndex, nodeIndices] of pointsByPath) {
            const contour = getEditableContour(
                currentDrawingData.shapes?.[pathIndex]
            );
            const uniqueNodeIndices = [...new Set(nodeIndices)].filter(
                (nodeIndex) =>
                    Number.isInteger(nodeIndex) &&
                    nodeIndex >= 0 &&
                    nodeIndex < (contour?.nodes.length || 0)
            );
            const selectedNodeIndexSet = new Set(uniqueNodeIndices);
            const onCurveNodeIndices = contour
                ? contour.nodes
                      .map((node, index) =>
                          isOnCurveNode(node) ? index : null
                      )
                      .filter((index): index is number => index !== null)
                : [];
            if (
                contour &&
                onCurveNodeIndices.length > 0 &&
                onCurveNodeIndices.every((index) =>
                    selectedNodeIndexSet.has(index)
                )
            ) {
                fullContourIndices.add(pathIndex);
                pointsByPath.set(
                    pathIndex,
                    uniqueNodeIndices.sort((a, b) => b - a)
                );
                continue;
            }
            pointsByPath.set(
                pathIndex,
                uniqueNodeIndices.sort((a, b) => b - a)
            );
        }
        const selectedAnchorIndicesDescending = [
            ...new Set(this.selectedAnchors)
        ]
            .filter(
                (anchorIndex) =>
                    Number.isInteger(anchorIndex) &&
                    anchorIndex >= 0 &&
                    anchorIndex < (currentDrawingModel.anchors?.length || 0)
            )
            .sort((left, right) => right - left);
        const selectedAnchorNames = this.getAnchorNamesForSelectionIndices(
            this.selectedAnchors,
            currentDrawingData.anchors || []
        );
        const selectedComponentIndicesDescending = [
            ...new Set(this.selectedComponents)
        ]
            .filter(
                (shapeIndex) =>
                    Number.isInteger(shapeIndex) &&
                    currentDrawingModel.shapes?.[shapeIndex]?.isComponent()
            )
            .sort((left, right) => right - left);
        const selectedGuideHandle = this.selectedGuideHandle
            ? { ...this.selectedGuideHandle }
            : null;
        const selectedDrawingGuideName =
            selectedGuideHandle?.scope === 'drawing'
                ? currentDrawingModel.guides?.[selectedGuideHandle.index]?.name
                : null;
        // Perform deletions with granular recording inside a transaction
        const isGuideOnlyDelete =
            hasGuideSelection &&
            !hasPointSelection &&
            !hasAnchorSelection &&
            !hasComponentSelection;
        const deletionLabel = isGuideOnlyDelete
            ? 'Delete guide'
            : selectedComponentIndicesDescending.length > 0 &&
                !hasPointSelection &&
                !hasAnchorSelection &&
                !hasGuideSelection
              ? 'Delete component(s)'
              : 'Delete point(s)';
        if (!this.checkOutlineWriteAllowed(deletionLabel)) return;
        const hasTransaction = typeof bridge?.beginTransaction === 'function';
        if (hasTransaction) {
            bridge.beginTransaction(deletionLabel, null, {
                compileChangeSource: isGuideOnlyDelete
                    ? 'keyboard-guide'
                    : 'keyboard-outline',
                compileEditType: isGuideOnlyDelete ? 'guide' : null
            });
        }
        let affectedGlyphNames = new Set<string>(
            [currentGlyphModel.name].filter(Boolean) as string[]
        );
        let failed = false;
        try {
            const selectedComponentIndexSet = new Set(
                selectedComponentIndicesDescending
            );
            const shapeIndicesDescending = [
                ...new Set([
                    ...pointsByPath.keys(),
                    ...selectedComponentIndicesDescending
                ])
            ].sort((left, right) => right - left);
            const deleteShapesFromDrawing = (drawingModel: Drawing): void => {
                for (const shapeIndex of shapeIndicesDescending) {
                    const shape = drawingModel.shapes?.[shapeIndex];
                    if (
                        selectedComponentIndexSet.has(shapeIndex) &&
                        shape?.isComponent?.()
                    )
                        drawingModel.removeShape(shapeIndex);
                    else if (
                        pointsByPath.has(shapeIndex) &&
                        shape?.isPath?.()
                    ) {
                        if (fullContourIndices.has(shapeIndex)) {
                            drawingModel.removeShape(shapeIndex);
                            continue;
                        }
                        const nodeIndices = pointsByPath.get(shapeIndex) || [];
                        if (!nodeIndices.length) continue;
                        shape.asPath()._deleteNodes(nodeIndices);
                    }
                }
            };
            const removeAnchorsByName = (drawingModel: Drawing): void => {
                if (!selectedAnchorNames.length) return;
                const used = new Set<number>();
                const indicesToDelete: number[] = [];
                for (const anchorName of selectedAnchorNames) {
                    const match = drawingModel.anchors?.findIndex(
                        (anchor, index) =>
                            !used.has(index) && anchor.name === anchorName
                    );
                    if (match !== undefined && match >= 0) {
                        used.add(match);
                        indicesToDelete.push(match);
                    }
                }
                indicesToDelete
                    .sort((left, right) => right - left)
                    .forEach((index) => drawingModel.removeAnchor(index));
            };
            const removeSelectedGuideFromDrawing = (
                drawingModel: Drawing
            ): void => {
                if (selectedGuideHandle?.scope !== 'drawing') return;
                if (drawingModel === currentDrawingModel) {
                    drawingModel.removeGuide(selectedGuideHandle.index);
                    return;
                }
                if (!selectedDrawingGuideName) return;
                const linkedGuideIndex = drawingModel.guides?.findIndex(
                    (guide) => guide.name === selectedDrawingGuideName
                );
                if (linkedGuideIndex !== undefined && linkedGuideIndex >= 0)
                    drawingModel.removeGuide(linkedGuideIndex);
            };
            withSuppressedModelRecording(() => {
                deleteShapesFromDrawing(currentDrawingModel);
                selectedAnchorIndicesDescending.forEach((anchorIndex) =>
                    currentDrawingModel.removeAnchor(anchorIndex)
                );
                removeSelectedGuideFromDrawing(currentDrawingModel);
                for (const linkedDrawing of linkedDrawings) {
                    deleteShapesFromDrawing(linkedDrawing);
                    if (!hasAnchorSelection) removeAnchorsByName(linkedDrawing);
                    removeSelectedGuideFromDrawing(linkedDrawing);
                }
                if (hasAnchorSelection) {
                    for (const interpolatingDrawing of interpolatingDrawings) {
                        if (interpolatingDrawing === currentDrawingModel)
                            continue;
                        removeAnchorsByName(interpolatingDrawing);
                    }
                }
            });
            if (selectedGuideHandle?.scope === 'station') {
                this.getRootStationModel()?.removeGuide(
                    selectedGuideHandle.index
                );
            }
            const deletedPathGeometry = pointsByPath.size > 0;
            const deletedComponentStructure =
                selectedComponentIndicesDescending.length > 0;
            const deletedAnchorStructure =
                selectedAnchorIndicesDescending.length > 0;
            const deletedGuideStructure = selectedGuideHandle !== null;
            const deletedStructuralGeometry =
                deletedPathGeometry || deletedComponentStructure;
            let bboxCenterAnchorScreen: { x: number; y: number } | null = null;
            // Commit copies editor drawingData back onto the active model drawing.
            // Anchor/guide-only deletes mutate the model first, so refresh
            // that working copy before snapshotting or the deleted objects
            // are resurrected on the current drawing while linked drawings stay
            // deleted (fontc BadAnchor NoDefault).
            if (
                deletedStructuralGeometry ||
                deletedAnchorStructure ||
                deletedGuideStructure
            )
                this.syncCurrentExactDrawingDataFromModel();
            if (deletedStructuralGeometry) {
                bboxCenterAnchorScreen =
                    this.getBoundingBoxCenterScreenPosition();
                affectedGlyphNames = this.recomputeMetricsKeysForGlyph(
                    currentGlyphModel.name
                );
            }
            const compileChangeSource = isGuideOnlyDelete
                ? 'keyboard-guide'
                : deletedAnchorStructure &&
                    !deletedPathGeometry &&
                    !deletedComponentStructure
                  ? 'keyboard-anchor'
                  : 'keyboard-outline';
            const authoritativeOptionalDrawingFields: Array<
                'anchors' | 'guides' | 'format_specific'
            > = [];
            if (deletedAnchorStructure)
                authoritativeOptionalDrawingFields.push('anchors');
            if (deletedGuideStructure)
                authoritativeOptionalDrawingFields.push('guides');
            if (!(
                isGuideOnlyDelete && selectedGuideHandle?.scope === 'station'
            )) {
                this.commitStructuralOutlineChange(deletionLabel, {
                    reuseTransaction: true,
                    layerTargets: structuralDrawingTargets,
                    compileChangeSource,
                    authoritativeOptionalDrawingFields
                });
            }
            if (deletedStructuralGeometry) {
                this.refreshKeyedMetricsAfterStructuralEdit(
                    affectedGlyphNames,
                    bboxCenterAnchorScreen
                );
            }
        } catch (error) {
            failed = true;
            this.finishSyncTransactionIfNeeded(
                bridge,
                hasTransaction,
                true,
                affectedGlyphNames
            );
            recoverRefusedEdit(this, error);
            return;
        } finally {
            this.finishSyncTransactionIfNeeded(
                bridge,
                hasTransaction && !failed,
                false
            );
        }
        this.syncCurrentExactDrawingDataFromModel();
        // Clear selection
        this.selectedPoints = [];
        this.clearNonPointSelection();
        // Update UI
        this.performHitDetection(null);
        this.glyphCanvas.updatePropertyPanel();
        this.glyphCanvas.render();
        this.dispatchStandaloneGlyphChanged(currentGlyphModel.name);
        this.syncEditToolAvailability();
    }
    onSpaceKeyReleased() {
        if (!this.active || !this.isPreviewMode) return;
        this.spaceKeyPressed = false;
        console.log('  -> Exiting preview mode from Space release');
        this.glyphCanvas.setPreviewMode(false);
        // Restore cursor style
        if (this.glyphCanvas.canvas && this.cursorStyleBeforePreview) {
            this.glyphCanvas.canvas.style.cursor =
                this.cursorStyleBeforePreview;
            this.cursorStyleBeforePreview = null;
        }
        void this.autoSelectMatchingDrawing();
    }
    onKeyUp(e: KeyboardEvent) {
        if (!this.active) return;
        const isKeyboardPreviewArrowKey =
            !e.metaKey &&
            !e.ctrlKey &&
            (e.key === 'ArrowLeft' ||
                e.key === 'ArrowRight' ||
                e.key === 'ArrowUp' ||
                e.key === 'ArrowDown');
        if (isKeyboardPreviewArrowKey) this.cancelQueuedKeyboardPreviewMoves();
    }
    cancelQueuedKeyboardPreviewMoves() {
        this.keyboardPreviewEditFunnel.clearQueued();
    }
    onBlur() {
        this.cancelQueuedKeyboardPreviewMoves();
        this.setCommandKeyPressed(false);
        this.spaceKeyPressed = false;
        if (!this.isDragCommitInFlight) {
            const wasDragging =
                this._hasOpenDragTransaction ||
                this.isResizingSelection ||
                this.isDraggingPoint ||
                this.isDraggingAnchor ||
                this.isDraggingComponent ||
                this.isDraggingSidebearing ||
                this.isDraggingGuide ||
                Boolean(
                    this.draggingPenPoint ||
                    this.activePenDrag ||
                    this.activePenThicknessDrag
                );
            const wasMarqueeSelecting = this.isMarqueeSelecting;
            const wasDraggingTransientAnchor = this.isDraggingTransientAnchor;
            if (wasDragging) {
                this.cancelActivePointerDrag();
                this.glyphCanvas?.render?.();
            } else {
                this.resetInteractionState();
                if (wasMarqueeSelecting) this.resetMarqueeSelection();
                if (wasDraggingTransientAnchor) {
                    this._dragType = null;
                    this._transientDrag = null;
                    this._hasMoved = false;
                    this.resetDragGestureState();
                }
                if (wasMarqueeSelecting || wasDraggingTransientAnchor)
                    this.flushPendingRemoteRefreshAfterDrag();
            }
            this.isSlidingSmoothPointAlongCurve = false;
            this.isSnappedToCloseOpenPath = false;
        }
        // Exit preview mode if active
        if (this.isPreviewMode) {
            this.glyphCanvas.setPreviewMode(false);
            // Restore cursor visibility in text mode
            if (!this.active) this.glyphCanvas.cursorVisible = true;
            this.glyphCanvas.render();
        }
    }
    async interpolateCurrentGlyph(force: boolean = false): Promise<void> {
        // Interpolate the current glyph at current variation settings
        if (!this.currentGlyphName) {
            console.log('[OutlineEditor] Skipping interpolation:', {
                hasGlyphName: !!this.currentGlyphName
            });
            return;
        }
        if (this.isDeterministicRefreshActive && !force) return;
        // Allow interpolation during active interpolation OR drawing switch animation
        // OR loop animation (play button). Unless force=true (e.g., entering edit
        // mode at interpolated position)
        if (
            !force &&
            !this.isInterpolating &&
            !this.isDrawingSwitchAnimating &&
            !this.glyphCanvas.axesManager?.isLoopAnimating
        ) {
            console.log(
                '[OutlineEditor] Skipping interpolation - not in active interpolation state'
            );
            return;
        }
        if (
            !force &&
            this.glyphCanvas.axesManager?.isSliderActive &&
            this.findMatchingDrawingForActiveEdit()
        )
            return;
        // Coalesce to one follow-up request while allowing the in-flight frame
        // to paint at its own location. This keeps the outline and text run
        // synchronized without starving visible interpolation during dragging.
        if (this._interpolationRequestState.kind === 'in-flight') {
            this._interpolationRequestState.queued = {
                force:
                    (this._interpolationRequestState.queued?.force ?? false) ||
                    force
            };
            return;
        }
        // Capture the current generation and location snapshot for staleness check
        const myInterpolationId =
            this._interpolationRequestState.generation + 1;
        this._interpolationRequestState = {
            kind: 'in-flight',
            generation: myInterpolationId,
            bboxCenterAnchorScreen:
                this._interpolationRequestState.bboxCenterAnchorScreen,
            queued: null
        };
        const requestLocation = {
            ...this.glyphCanvas.axesManager!.variationSettings
        };
        console.log(
            '[OutlineEditor] Starting interpolation',
            myInterpolationId
        );
        try {
            // ALWAYS interpolate the root glyph (with full component tree)
            // This matches the architecture where drawingData always contains the root glyph
            // and we navigate to nested components using glyphStack
            const rootGlyphName = this.getAuthoringRootGlyphName();
            const shouldExtrapolate = true;
            const rootDrawingIds = this.getRootFeatureVariationDrawingIds();
            const interpolatedDrawing = rootDrawingIds
                ? await fontInterpolation.interpolateGlyph(
                      rootGlyphName,
                      requestLocation,
                      shouldExtrapolate,
                      rootDrawingIds
                  )
                : await fontInterpolation.interpolateGlyph(
                      rootGlyphName,
                      requestLocation,
                      shouldExtrapolate
                  );
            // Check if we've been superseded by a newer interpolation call
            // or if the location has moved on while we were computing
            if (myInterpolationId !== this.currentInterpolationId) {
                console.log(
                    '[OutlineEditor] 🚫 Aborting stale interpolation',
                    myInterpolationId,
                    '(current is',
                    this.currentInterpolationId,
                    ')'
                );
                return;
            }
            console.log(
                '[OutlineEditor] ✅ Rendering interpolation',
                myInterpolationId
            );
            // Don't apply interpolated data if we're no longer in an interpolating state
            // This can happen if a drawing switch animation completes while an interpolation is in flight
            if (
                !this.isInterpolating &&
                !this.isDrawingSwitchAnimating &&
                !this.glyphCanvas.axesManager?.isLoopAnimating &&
                !force
            ) {
                console.log(
                    '[OutlineEditor] 🚫 Skipping applyInterpolatedDrawing - no longer interpolating'
                );
                return;
            }
            // A later slider sample or arrow-key edit may have taken ownership
            // while this request was in flight. Never overwrite an uncommitted
            // keyboard preview or exact stored drawing with an interpolated frame.
            if (
                this.hasPendingKeyboardPreviewCommit() ||
                (this.glyphCanvas.axesManager?.isSliderActive &&
                    this.findMatchingDrawingForActiveEdit())
            ) {
                console.log(
                    '[OutlineEditor] 🚫 Skipping applyInterpolatedDrawing - active exact drawing or pending keyboard preview'
                );
                return;
            }
            // Apply interpolated data via shared normalizer
            this.applyRustDrawingData(interpolatedDrawing, true);
            // Shape text at the exact location that produced this outline.
            const textRun = this.glyphCanvas.textRunEditor;
            if (
                textRun &&
                textRun.hbFont &&
                Object.keys(requestLocation).length > 0
            ) {
                // The renderer uses hbFont while shaping may use a separate
                // shapingHbFont, so update both only when this outline arrives.
                textRun.hbFont.setVariations(requestLocation);
                textRun.shapeText(true, requestLocation);
            }
            this.reapplyInterpolationBboxCenterAnchor();
            // Render with the new interpolated data
            console.log(
                '[OutlineEditor] About to render with drawingData.width:',
                this.drawingData?.width
            );
            this.glyphCanvas.render();
            console.log(
                '[OutlineEditor] After render - drawingData.width:',
                this.drawingData?.width
            );
            console.log(
                `[OutlineEditor] ✅ Applied interpolated drawing for "${this.currentGlyphName}"`
            );
        } catch (error: any) {
            // Silently ignore cancellation errors
            if (error.message && error.message.includes('cancelled')) {
                console.log(
                    '[OutlineEditor] 🚫 Interpolation cancelled (newer request pending)'
                );
                return;
            }
            console.warn(
                `[OutlineEditor] ⚠️ Interpolation failed for "${this.currentGlyphName}":`,
                error
            );
            // On error, keep showing whatever data we have
        } finally {
            const queuedFollowUp =
                this._interpolationRequestState.kind === 'in-flight'
                    ? this._interpolationRequestState.queued
                    : null;
            this._interpolationRequestState = {
                kind: 'idle',
                generation: this._interpolationRequestState.generation,
                bboxCenterAnchorScreen:
                    this._interpolationRequestState.bboxCenterAnchorScreen
            };
            // If another interpolation was requested while we were busy,
            // start a new one with the latest current location.
            // This is "latest-request-wins" — at most one follow-up per completion.
            if (queuedFollowUp)
                void this.interpolateCurrentGlyph(queuedFollowUp.force);
            else if (
                this.isInterpolating &&
                !this.glyphCanvas.axesManager?.isSliderActive &&
                !this.glyphCanvas.axesManager?.isAnimating &&
                !this.isDrawingSwitchAnimating &&
                !this.glyphCanvas.axesManager?.isLoopAnimating
            ) {
                this.isInterpolating = false;
                if (window.stateManager) {
                    window.stateManager.editor_isInterpolating = false;
                }
                this.clearInterpolationBboxCenterAnchor();
            }
        }
    }
    private getRootFeatureVariation(): any | undefined {
        const rootStackItem = this.parseGlyphStack()[0];
        const glyph = fontManager.currentFont?.fontModel?.findGlyph?.(
            this.getAuthoringRootGlyphName()
        );
        const parsed = parseFeatureVariationGlyphName(rootStackItem?.glyphName);
        if (!parsed) return undefined;
        return glyph?.featureVariations?.[parsed.index];
    }
    private getRootFeatureVariationDrawingIds(): string[] | undefined {
        const drawingIds = this.getRootFeatureVariation()
            ?.drawings.map((drawing: Drawing) => drawing.id)
            .filter(
                (drawingId: string | undefined): drawingId is string =>
                    !!drawingId
            );
        return drawingIds?.length ? drawingIds : undefined;
    }
    async runDeterministicRefresh<T>(task: () => Promise<T>): Promise<T> {
        this.clearQueuedInterpolationRequest();
        this.isDeterministicRefreshActive = true;
        try {
            return await task();
        } finally {
            this.isDeterministicRefreshActive = false;
        }
    }
    async onKeyDown(e: KeyboardEvent) {
        if (!this.active) return;
        const isModifierOnlyKey =
            e.key === 'Shift' ||
            e.key === 'Alt' ||
            e.key === 'Meta' ||
            e.key === 'Control';
        if (this.isDragCommitInFlight && !isModifierOnlyKey) {
            await this.prepareForHistoryUndoRedo();
            if (!this.active) return;
        }
        const isKeyboardPreviewArrowKey =
            !e.metaKey &&
            !e.ctrlKey &&
            (e.key === 'ArrowLeft' ||
                e.key === 'ArrowRight' ||
                e.key === 'ArrowUp' ||
                e.key === 'ArrowDown') &&
            !!this.selectedDrawingId &&
            (this.selectedPoints.length > 0 ||
                this.selectedAnchors.length > 0 ||
                this.selectedComponents.length > 0 ||
                !!this.selectedSidebearingHandle);
        const inFlight = this._keyboardPreviewInFlightPromise();
        if (isKeyboardPreviewArrowKey && inFlight) await inFlight;
        if (
            this.hasPendingKeyboardPreviewCommit() &&
            !isKeyboardPreviewArrowKey &&
            !isModifierOnlyKey
        )
            await this.flushPendingKeyboardPreviewCommit();
        if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.code === 'KeyB') {
            e.preventDefault();
            await this.toggleBackgroundDrawingEditing();
            return;
        }
        if ((e.metaKey || e.ctrlKey) && e.altKey && e.code === 'KeyB') {
            e.preventDefault();
            this.togglePairedDrawingVisible();
            return;
        }
        if (
            (e.metaKey || e.ctrlKey) &&
            !e.shiftKey &&
            !e.altKey &&
            e.code === 'KeyB'
        ) {
            e.preventDefault();
            await this.copySelectedShapesToPairedDrawing();
            return;
        }
        // Handle space bar press to enter preview mode and enable panning
        if (e.code === 'Space') {
            e.preventDefault();
            this.spaceKeyPressed = true;
            // Only enter preview mode if not already in it (prevents key repeat from re-entering)
            if (!this.isPreviewMode) {
                this.glyphCanvas.setPreviewMode(true);
                // Store current cursor and change to grab cursor
                if (this.glyphCanvas.canvas) {
                    this.cursorStyleBeforePreview =
                        this.glyphCanvas.canvas.style.cursor;
                    this.glyphCanvas.canvas.style.cursor = 'grab';
                }
                this.glyphCanvas.render();
            }
            return;
        }
        // Editor tool shortcuts (T/V/P/I/C) — mouse-parity sticky tools
        if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat) {
            const toolShortcut = shortcutKeyToStickyEditTool(e.key);
            if (toolShortcut === 'text') {
                e.preventDefault();
                await this.requestExitGlyphEditMode();
                if (!this.active) this.requestEditToolFlash('text');
                return;
            }
            if (toolShortcut) {
                e.preventDefault();
                this.setActiveEditTool(toolShortcut, { flash: true });
                return;
            }
        }
        // Handle Cmd+Left/Right to navigate through glyphs in logical order.
        // Shift+Cmd/Ctrl+Arrow is a 100× nudge and does not navigate.
        // Only when in glyph edit mode but NOT in nested component mode
        if (
            (e.metaKey || e.ctrlKey) &&
            !e.shiftKey &&
            !this.isEditingComponent()
        ) {
            if (e.key === 'ArrowLeft') {
                e.preventDefault();
                if (this.active && !this.isEditingComponent())
                    this.glyphCanvas.textRunEditor!.navigateToPreviousGlyphLogical();
                return;
            } else if (e.key === 'ArrowRight') {
                e.preventDefault();
                this.glyphCanvas.textRunEditor!.navigateToNextGlyphLogical();
                return;
            }
        }
        if (
            (e.metaKey || e.ctrlKey) &&
            e.altKey &&
            !e.shiftKey &&
            (e.key === 'ArrowUp' || e.key === 'ArrowDown')
        ) {
            e.preventDefault();
            if (!this.isEditingComponent())
                await this.cycleRootFeatureVariations(e.key === 'ArrowUp');
            return;
        }
        // Handle Cmd+Up/Down to cycle through drawings.
        // Allow when a drawing is selected, or when we have saved free-drawing
        // neighbors so navigation can resume after switching to a glyph that
        // doesn't have that free drawing.
        const canCycleDrawings =
            this.selectedDrawingId !== null ||
            this.freeDrawingNeighborAboveStationId !== null ||
            this.freeDrawingNeighborBelowStationId !== null;
        if ((e.metaKey || e.ctrlKey) && !e.shiftKey && canCycleDrawings) {
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                e.preventDefault();
                this.cycleDrawings(e.key === 'ArrowUp');
                return;
            }
        }
        if (
            (e.metaKey || e.ctrlKey) &&
            e.key.toLowerCase() === 'a' &&
            !e.shiftKey &&
            !e.altKey
        ) {
            if (this.selectAllCurrentDrawingObjects()) e.preventDefault();
            return;
        }
        // Handle arrow keys for the plugin anchor without touching font anchors.
        const transientNudge = this.selectedTransientAnchor
            ? this.getArrowKeyNudgeDelta(e)
            : null;
        if (transientNudge) {
            e.preventDefault();
            this.nudgeSelectedTransientAnchor(
                transientNudge.dx,
                transientNudge.dy
            );
            return;
        }
        // Handle arrow keys for point/anchor/component movement
        if (
            this.selectedDrawingId &&
            (this.selectedPoints.length > 0 ||
                this.selectedAnchors.length > 0 ||
                this.selectedComponents.length > 0 ||
                this.selectedSidebearingHandle)
        ) {
            const nudge = this.getArrowKeyNudgeDelta(e);
            const preMoveDesc = this.getCurrentKeyboardSelectionHistoryDesc();
            if (nudge) {
                e.preventDefault();
                if (!this.checkOutlineWriteAllowed('Arrow key')) return;
                this.ensureGlyphModelRebuildSubscription();
                this.capturePreviewEditBaseline();
                this.queueKeyboardPreviewMovement(() => {
                    const dx = nudge.dx;
                    const dy = nudge.dy;
                    let anchorMoved = false;
                    let sidebearingMoved = false;
                    const outlineAffectedGlyphNames = new Set<string>();
                    const deferCascadingOutlinePresentation =
                        Boolean(window.fontCompilation?.isInitialized) &&
                        this.hasVisibleOutlineCascadeDependents();
                    if (this.selectedPoints.length > 0) {
                        this.mergeGlyphNames(
                            outlineAffectedGlyphNames,
                            this.moveSelectedPoints(dx, dy, e.altKey, {
                                useVisibleDragScope: true,
                                ...(deferCascadingOutlinePresentation
                                    ? {
                                          deferRender: true,
                                          deferAdvanceRefreshUntilCompile: true
                                      }
                                    : undefined)
                            })
                        );
                    }
                    if (this.selectedAnchors.length > 0) {
                        anchorMoved =
                            this.moveSelectedAnchors(dx, dy, {
                                limitToDragVisibleGlyphs: true,
                                deferRender: deferCascadingOutlinePresentation
                            }) || anchorMoved;
                    }
                    if (this.selectedComponents.length > 0) {
                        this.mergeGlyphNames(
                            outlineAffectedGlyphNames,
                            this.moveSelectedComponents(dx, dy, {
                                useVisibleDragScope: true,
                                ...(deferCascadingOutlinePresentation
                                    ? {
                                          deferRender: true,
                                          deferAdvanceRefreshUntilCompile: true
                                      }
                                    : undefined)
                            })
                        );
                    }
                    if (
                        this.selectedSidebearingHandle &&
                        dx !== 0 &&
                        dy === 0
                    ) {
                        this._keyboardPreviewCommitState.sidebearingActive = true;
                        sidebearingMoved =
                            this.moveSelectedSidebearing(dx, {
                                render: false
                            }) || sidebearingMoved;
                        if (!sidebearingMoved)
                            this._keyboardPreviewCommitState.sidebearingActive = false;
                    }
                    const moved =
                        anchorMoved ||
                        sidebearingMoved ||
                        outlineAffectedGlyphNames.size > 0;
                    if (!moved) return null;
                    this.armPendingKeyboardPreviewCommit(
                        preMoveDesc,
                        outlineAffectedGlyphNames.size > 0
                            ? outlineAffectedGlyphNames
                            : undefined
                    );
                    this.notePreviewEditApplied();
                    if (sidebearingMoved) {
                        return {
                            previewKind: 'sidebearing' as const
                        };
                    }
                    if (anchorMoved) {
                        return {
                            previewKind: 'anchor' as const
                        };
                    }
                    return {
                        previewKind: 'outline' as const,
                        affectedGlyphNames: outlineAffectedGlyphNames
                    };
                });
                return;
            }
        }
        // Handle Enter/Return to toggle smooth ↔ corner on selected on-curve nodes.
        if (
            e.key === 'Enter' &&
            !e.metaKey &&
            !e.ctrlKey &&
            !e.altKey &&
            !e.shiftKey &&
            !e.repeat &&
            this.selectedDrawingId &&
            !this.isPreviewMode &&
            this.selectedPoints.length > 0
        ) {
            e.preventDefault();
            this.togglePointSmoothSelection(this.selectedPoints);
            return;
        }
        // Handle Delete/Backspace for structural selection deletion.
        if (e.key === 'Delete' || e.key === 'Backspace') {
            if ((this.selectedPenPointIds?.size ?? 0) > 0) {
                e.preventDefault();
                await this.deleteSelectedPenPoints();
                return;
            }
            if (this.selectedPenPoint) {
                e.preventDefault();
                this.setSelectedNodesPenPoint(null);
                return;
            }
            if (
                this.selectedPoints.length > 0 ||
                this.selectedAnchors.length > 0 ||
                this.selectedComponents.length > 0 ||
                this.selectedGuideHandle
            ) {
                e.preventDefault();
                await this.deleteSelectedNodes();
                return;
            }
        }
    }
    async cycleDrawings(moveUp: boolean): Promise<void> {
        const featureVariation = this.isEditingComponent()
            ? undefined
            : this.getRootFeatureVariation();
        let sortedDrawings = this.glyphCanvas.getSortedDrawings(
            featureVariation?.drawings
        );
        if (sortedDrawings.length === 0) return;
        // Cycle through drawings with Cmd+Up (previous) or Cmd+Down (next)
        // Find current drawing index
        const selectedDrawingId = this.isEditingBackgroundDrawing()
            ? this.getPairedDrawingModel()?.id || this.selectedDrawingId
            : this.selectedDrawingId;
        const currentIndex = sortedDrawings.findIndex(
            (drawing) => drawing.id === selectedDrawingId
        );
        if (currentIndex === -1) {
            // No drawing selected. If we last had a free drawing selected, resume
            // navigation from the saved adjacent station position.
            const neighborStationId = moveUp
                ? this.freeDrawingNeighborAboveStationId
                : this.freeDrawingNeighborBelowStationId;
            if (neighborStationId) {
                const neighborIndex = sortedDrawings.findIndex(
                    (l) => l._station === neighborStationId
                );
                const targetIndex = neighborIndex !== -1 ? neighborIndex : 0;
                const drawingToSelect = this.getFullDrawingData(
                    sortedDrawings[targetIndex].id
                );
                if (drawingToSelect) await this.selectDrawing(drawingToSelect);
            } else {
                // Default: select first drawing
                const drawingToSelect = this.getFullDrawingData(
                    sortedDrawings[0].id
                );
                if (drawingToSelect) await this.selectDrawing(drawingToSelect);
            }
            return;
        }
        // Calculate next index (with wrapping)
        let nextIndex;
        if (moveUp) {
            nextIndex = currentIndex - 1;
            if (nextIndex < 0) {
                nextIndex = sortedDrawings.length - 1; // Wrap to last
            }
        } else {
            nextIndex = currentIndex + 1;
            if (nextIndex >= sortedDrawings.length) {
                nextIndex = 0; // Wrap to first
            }
        }
        // Get full drawing data from font model before selecting
        const drawingToSelect = this.getFullDrawingData(
            sortedDrawings[nextIndex].id
        );
        if (drawingToSelect) await this.selectDrawing(drawingToSelect);
    }
    private async cycleRootFeatureVariations(moveUp: boolean): Promise<void> {
        if (!(await this.settleActiveDragBeforeAction())) return;
        const featureVariations =
            this.getRootGlyphModel()?.featureVariations || [];
        if (featureVariations.length === 0) return;
        const choices = [
            null,
            ...featureVariations.map((featureVariation: any) =>
                String(featureVariation.id)
            )
        ];
        const currentIndex = Math.max(
            0,
            choices.indexOf(this.getSelectedRootFeatureVariationId())
        );
        const nextIndex = moveUp
            ? (currentIndex - 1 + choices.length) % choices.length
            : (currentIndex + 1) % choices.length;
        this.setRootFeatureVariationSelection(choices[nextIndex], {
            clearDrawingSelection: true
        });
        await this.autoSelectMatchingDrawing({ skipRender: true });
        if (this.selectedDrawingId === null)
            await this.interpolateCurrentGlyph(true);
        await this.glyphCanvas.updatePropertiesUI({
            skipAutoSelectMatchingDrawing: true
        });
        this.glyphCanvas.render();
    }
    /**
     * Get full drawing data from font model by drawing ID
     * Converts Drawing wrapper to plain Babelfont.Layer object
     */
    private getFullDrawingData(drawingId: string): Babelfont.Layer | null {
        const fontModel = fontManager.currentFont?.fontModel;
        if (!fontModel) return null;
        const parsedStack = this.parseGlyphStack();
        const glyphName =
            parsedStack[parsedStack.length - 1]?.glyphName ??
            this.glyphCanvas.getCurrentGlyphName();
        const glyph =
            typeof fontModel.resolveGlyphView === 'function'
                ? fontModel.resolveGlyphView(glyphName)
                : fontModel.glyphs?.find((g: any) => g.name === glyphName);
        if (!glyph || !glyph.drawings) return null;
        const drawing = glyph.drawings.find((l: any) => l.id === drawingId);
        if (!drawing) return null;
        // Convert Drawing wrapper to plain Babelfont.Layer object
        return {
            id: drawing.id,
            name: drawing.name,
            master: drawing.station,
            location: drawing.location,
            width: drawing.width,
            shapes: drawing.shapes?.map((s: any) => ({ ...s })),
            anchors: drawing.anchors?.map((anchor: any) => ({
                name: anchor.name,
                x: anchor.x,
                y: anchor.y
            })),
            guides: drawing.guides?.map((guide: any) => ({
                pos: {
                    x: guide.pos.x,
                    y: guide.pos.y,
                    angle: guide.pos.angle
                },
                ...(guide.name && { name: guide.name }),
                ...(guide.color && { color: guide.color })
            })),
            isInterpolated: false
        };
    }
    private _prepareDrawingSelectionTransition(
        drawing: Babelfont.Layer | Drawing,
        previousDrawing: Babelfont.Layer | Drawing | null,
        rootGlyphName: string,
        requireMatchingRootForRebuild: boolean
    ): {
        selectionTargetDrawing: Babelfont.Layer | Drawing;
        nextSelectionState: DrawingSelectionState;
    } {
        this.selectedDrawingId = drawing.id || null;
        if (
            this.glyphStack &&
            this.glyphStack !== '' &&
            (!requireMatchingRootForRebuild ||
                this.getAuthoringRootGlyphName() === rootGlyphName)
        ) {
            this.rebuildGlyphStackWithNewDrawing(drawing.id!);
        } else {
            this.buildGlyphStack(rootGlyphName, drawing.id!, []);
        }
        const selectionTargetDrawing =
            this.isEditingComponent() && drawing.id
                ? this.getSelectionScopeDrawingModel(drawing.id) || drawing
                : drawing;
        const nextSelectionState = this.getSelectionStateForDrawingTransition(
            previousDrawing,
            selectionTargetDrawing
        );
        return { selectionTargetDrawing, nextSelectionState };
    }
    async selectDrawing(drawing: Babelfont.Layer | Drawing): Promise<void> {
        const wasActive = this.active;
        if (this.isDragLifecycleBusy()) await this.prepareForHistoryUndoRedo();
        await this.flushPendingKeyboardPreviewCommit();
        if (wasActive && !this.active) return;
        drawing = this.resolveDrawingForSelection(drawing);
        this.cancelPendingDrawingSwitchAnimation();
        if (this.active) this.captureInterpolationBboxCenterAnchor();
        this.suppressAutoDrawingMatching = true;
        // Clear all slider/play interpolation state so explicit drawing selection
        // is a hard boundary — stale in-flight or incomplete interpolation results
        // must not apply after this point.
        this.isInterpolating = false;
        this.clearQueuedInterpolationRequest();
        fontInterpolation.resetRequestTracking();
        // Clear previous state when explicitly selecting a drawing
        this.escapeState.clear();
        const previousDrawing = this.getCurrentDrawingModel();
        // When a free drawing is selected, record the station IDs of the drawings
        // immediately above and below it in the sorted list. This lets
        // Cmd+Up/Down resume from the right position when switching to a glyph
        // that doesn't have the same free drawing.
        if (hasDrawingLocation(drawing)) {
            const sortedDrawings = this.glyphCanvas.getSortedDrawings();
            const braceIndex = sortedDrawings.findIndex(
                (l) => l.id === drawing.id
            );
            if (braceIndex !== -1) {
                const above =
                    braceIndex > 0 ? sortedDrawings[braceIndex - 1] : undefined;
                const below =
                    braceIndex < sortedDrawings.length - 1
                        ? sortedDrawings[braceIndex + 1]
                        : undefined;
                this.freeDrawingNeighborAboveStationId =
                    above?._station ?? null;
                this.freeDrawingNeighborBelowStationId =
                    below?._station ?? null;
            }
        } else {
            this.freeDrawingNeighborAboveStationId = null;
            this.freeDrawingNeighborBelowStationId = null;
        }
        const { selectionTargetDrawing, nextSelectionState } =
            this._prepareDrawingSelectionTransition(
                drawing,
                previousDrawing,
                this.getAuthoringRootGlyphName(),
                false
            );
        // Immediately clear interpolated flag on existing data
        // to prevent rendering with monochrome colors
        if (this.drawingData) this.drawingData.isInterpolated = false;
        // Store current drawing data before fetching new one (for animation)
        const oldDrawingData = this.drawingData;
        // CRITICAL SECTION: Suppress all renders during drawing data fetch and swap
        // This prevents the target drawing from flashing before animation starts
        this.glyphCanvas.renderSuppressed = true;
        try {
            await this.fetchDrawingData(true);
            if (this.active && this.drawingData) {
                this.targetDrawingData = this.drawingData;
                this.drawingData = oldDrawingData;
                this.isDrawingSwitchAnimating = true;
            }
            this.performHitDetection(null);
        } finally {
            this.glyphCanvas.renderSuppressed = false;
            if (this.glyphCanvas.hasDeferredRenderRequest)
                this.glyphCanvas.requestRepaintAfterCompile();
        }
        this.applySelectionStateForDrawing(
            nextSelectionState,
            selectionTargetDrawing,
            this.getActiveSelectionScopeGlyphName()
        );
        const targetUserspaceLocation =
            this.getUserspaceLocationForDrawingRecord(drawing) ||
            this.getUserspaceLocationForDrawing(
                drawing.id!,
                this.parseGlyphStack()[0]?.glyphName
            );
        const abortSelectDrawing = async (): Promise<void> => {
            await this.restoreTargetDrawingDataAfterAnimating();
            this.isDrawingSwitchAnimating = false;
            this.suppressAutoDrawingMatching = false;
            await this.glyphCanvas.updatePropertiesUI({
                skipAutoSelectMatchingDrawing: true
            });
            this.syncAddDrawingButtonForExplicitSelection();
        };
        if (!targetUserspaceLocation) {
            console.warn('No location found for drawing', {
                layerId: drawing.id
            });
            await abortSelectDrawing();
            return;
        }
        if (this.isEditingComponent()) {
            const rootGlyphName = this.parseGlyphStack()[0]?.glyphName;
            const activeGlyphName =
                this.parseGlyphStack()[this.parseGlyphStack().length - 1]
                    ?.glyphName || this.currentGlyphName;
            const rootMatchingDrawing = rootGlyphName
                ? this._findMatchingDrawingForGlyphAtUserspaceLocation(
                      rootGlyphName,
                      targetUserspaceLocation,
                      {
                          excludeDrawingId: drawing.id!,
                          excludeGlyphName: activeGlyphName
                      }
                  )
                : null;
            this.rebuildGlyphStackWithNewDrawing(drawing.id!, {
                rootDrawingId: rootMatchingDrawing?.id || null
            });
        }
        const newSettings: UserspaceLocation = {};
        for (const [axisTag, value] of Object.entries(targetUserspaceLocation))
            newSettings[axisTag] = value;
        if (Object.keys(newSettings).length === 0) {
            await abortSelectDrawing();
            return;
        }
        this.glyphCanvas.axesManager!._setupAnimation(newSettings);
        await this.glyphCanvas.updatePropertiesUI({
            skipAutoSelectMatchingDrawing: true
        });
        this.syncAddDrawingButtonForExplicitSelection();
    }
    findMatchingDrawing(
        rootGlyphName: string = this.getAuthoringRootGlyphName()
    ): Babelfont.Layer | null {
        const currentUserspaceLocation = {
            ...this.glyphCanvas.axesManager!.variationSettings
        };
        return this._findMatchingDrawingForGlyphAtUserspaceLocation(
            rootGlyphName,
            currentUserspaceLocation,
            { allowedDrawingIds: this.getRootFeatureVariationDrawingIds() }
        ) as Babelfont.Layer | null;
    }
    /**
     * Userspace location used to match stored drawings. While a slider drag is
     * easing, `variationSettings` lags behind the thumb; match the animation
     * target (the slider value) so an exact drawing paints immediately.
     */
    private getDrawingMatchUserspaceLocation(): UserspaceLocation {
        const axes = this.glyphCanvas.axesManager!;
        if (
            axes.isSliderActive &&
            axes.isAnimating &&
            !this.isDrawingSwitchAnimating &&
            axes.animationTargetValues &&
            Object.keys(axes.animationTargetValues).length > 0
        ) {
            return {
                ...axes.variationSettings,
                ...axes.animationTargetValues
            };
        }
        return { ...axes.variationSettings };
    }
    /**
     * Stored drawing at the current slider location for the glyph being edited.
     */
    findMatchingDrawingForActiveEdit(): Babelfont.Layer | null {
        const parsedStack = this.parseGlyphStack();
        const rootGlyphName = this.getAuthoringRootGlyphName();
        const activeGlyphName = this.isEditingComponent()
            ? parsedStack[parsedStack.length - 1]?.glyphName ||
              this.currentGlyphName ||
              rootGlyphName
            : rootGlyphName;
        return this._findMatchingDrawingForGlyphAtUserspaceLocation(
            activeGlyphName,
            this.getDrawingMatchUserspaceLocation(),
            this.isEditingComponent()
                ? undefined
                : {
                      allowedDrawingIds:
                          this.getRootFeatureVariationDrawingIds()
                  }
        ) as Babelfont.Layer | null;
    }
    private async syncSelectionAfterDrawingReinterpolate(
        drawingId: string,
        nextDrawing: Drawing,
        glyphName: string,
        shouldSelectNewDrawing: boolean
    ): Promise<void> {
        if (shouldSelectNewDrawing) {
            if (this.selectedDrawingId === nextDrawing.id) {
                await this.refreshSelectedDrawingWithoutAnimation(
                    nextDrawing,
                    glyphName
                );
            } else await this.selectDrawing(nextDrawing);
        } else if (this.selectedDrawingId === drawingId) {
            this.selectedDrawingId = null;
            this.drawingData = null;
            this.renderVerticalMetrics = null;
            this.clearAllSelections();
            this.updateDrawingSelection();
            this.glyphCanvas.updatePropertyPanel();
            this.glyphCanvas.render();
        }
    }
    private resolveExactDrawingTarget(
        rootGlyphName?: string | null
    ): { glyphName: string; selectionGlyphName: string } | null {
        const glyphName =
            (rootGlyphName
                ? this.getAuthoringGlyphName(rootGlyphName)
                : null) ?? this.getAuthoringRootGlyphName();
        const parsedStack = this.parseGlyphStack();
        const selectionGlyphName =
            this.isEditingComponent() && parsedStack.length > 0
                ? this.getAuthoringGlyphName(
                      parsedStack[parsedStack.length - 1].glyphName
                  ) || glyphName
                : glyphName;
        if (
            !glyphName ||
            glyphName === 'undefined' ||
            glyphName.startsWith('GID ')
        )
            return null;
        return { glyphName, selectionGlyphName };
    }
    /**
     * Paint the selected stored drawing from the object model without waiting
     * for a WASM interpolation round-trip.
     */
    private paintExactSelectedDrawingFromModel(skipRender: boolean): boolean {
        return this.loadExactSelectedDrawingFromModel({
            finalizeSkipRender: skipRender,
            warnContext: 'paint exact drawing from model during slider drag'
        });
    }
    async autoSelectMatchingDrawing(options?: {
        skipRender?: boolean;
    }): Promise<void> {
        if (this.suppressAutoDrawingMatching) {
            if (
                this.isDrawingSwitchAnimating ||
                this.glyphCanvas.axesManager?.isAnimating
            )
                return;
            this.suppressAutoDrawingMatching = false;
        }
        if (this.isDragCommitInFlight) {
            await this.prepareForHistoryUndoRedo();
            if (!this.active || this.suppressAutoDrawingMatching) return;
        }
        const rootGlyphName = this.getAuthoringRootGlyphName();
        const skipRender = options?.skipRender === true;
        const previousDrawing = this.isEditingComponent()
            ? this.getCurrentDrawingModel()
            : this.getTransitionPreviousDrawingModel(rootGlyphName);
        if (this.getCurrentDrawingModel()?.is_background) {
            if (!this.isInterpolating && !this.isDrawingSwitchAnimating) {
                await this.fetchDrawingData(skipRender);
                this.performHitDetection(null);
            }
            if (this.active && !skipRender) {
                this.glyphCanvas.updatePropertyPanel();
                this.glyphCanvas.render();
            }
            this.updateDrawingSelection();
            this.glyphCanvas.updatePropertyPanel();
            return;
        }
        const matchingDrawing = this.findMatchingDrawingForActiveEdit();
        if (matchingDrawing) {
            const { selectionTargetDrawing, nextSelectionState } =
                this._prepareDrawingSelectionTransition(
                    matchingDrawing,
                    previousDrawing,
                    rootGlyphName,
                    true
                );
            // Fetch drawing data EXCEPT during drawing switch animation (interpolated
            // frames) and EXCEPT during off-slider interpolation (mouseup / animation
            // complete still fetch via those callers). While a slider is down on an
            // exact stored location, paint the object-model drawing immediately.
            if (!this.isDrawingSwitchAnimating) {
                if (
                    this.isInterpolating &&
                    this.glyphCanvas.axesManager?.isSliderActive
                )
                    this.paintExactSelectedDrawingFromModel(skipRender);
                else if (!this.isInterpolating) {
                    await this.fetchDrawingData(skipRender);
                    this.performHitDetection(null);
                }
            }
            this.applySelectionStateForDrawing(
                nextSelectionState,
                selectionTargetDrawing,
                this.getActiveSelectionScopeGlyphName()
            );
            // Keep interpolating while the pointer is still down (or looping)
            // so leaving this location continues live interpolation.
            if (
                !this.glyphCanvas.axesManager?.isSliderActive &&
                !this.glyphCanvas.axesManager?.isLoopAnimating
            ) {
                this.isInterpolating = false;
                if (window.stateManager) {
                    window.stateManager.editor_isInterpolating = false;
                }
            }
            if (this.active && !skipRender) {
                this.glyphCanvas.updatePropertyPanel();
                this.glyphCanvas.render();
            }
            this.updateDrawingSelection();
            this.glyphCanvas.updatePropertyPanel();
            return;
        }
        // No matching drawing found - deselect current drawing
        if (this.selectedDrawingId !== null) {
            if (previousDrawing)
                this.storeSelectionStateForDrawing(previousDrawing);
            this.selectedDrawingId = null;
            // Don't clear drawing data during interpolation - keep showing interpolated data
            if (!this.isInterpolating) {
                this.drawingData = null;
            }
            this.selectedPointIndex = null;
            this.hoveredPointIndex = null;
            this.hoveredPathSegment = null;
            this.updateDrawingSelection();
            this.glyphCanvas.updatePropertyPanel();
        } else this.updateDrawingSelection();
        // If we're in glyph edit mode and not on a drawing, interpolate at current position
        if (this.active && this.selectedDrawingId === null && rootGlyphName) {
            if (!this.glyphStack) this.buildGlyphStack(rootGlyphName, '', []);
            await this.interpolateCurrentGlyph(true);
            this.syncEditToolAvailability();
        }
    }
    /**
     * Walk glyphStack once. `drawingData` is the edited level (null if a
     * component on the path has no drawing data). `transform` maps that
     * level's local space into the root glyph, and keeps every component
     * applied before a broken step.
     */
    resolveStackLevel(): {
        layerData: Babelfont.Layer | null;
        transform: Transform;
    } {
        const identity: Transform = [1, 0, 0, 1, 0, 0];
        if (!this.drawingData) return { layerData: null, transform: identity };
        if (!this.glyphStack)
            return { layerData: this.drawingData, transform: identity };
        const parsed = this.parseGlyphStack();
        if (parsed.length === 0)
            return { layerData: this.drawingData, transform: identity };
        let drawingData: Babelfont.Layer | null = this.drawingData;
        let transform: Transform = identity;
        for (let i = 0; i < parsed.length; i++) {
            const item = parsed[i];
            if (item.componentIndex === undefined) continue;
            if (
                !drawingData ||
                !drawingData.shapes ||
                !drawingData.shapes[item.componentIndex]
            ) {
                console.error(
                    '[GlyphStack] Invalid navigation at index',
                    i,
                    'componentIndex:',
                    item.componentIndex
                );
                drawingData = null;
                break;
            }
            const shape: Babelfont.Shape =
                drawingData.shapes[item.componentIndex];
            if (!('reference' in shape)) {
                console.error(
                    '[GlyphStack] Shape at index',
                    item.componentIndex,
                    'is not a component'
                );
                drawingData = null;
                break;
            }
            if (shape.transform) {
                transform = multiplyAffineTransforms(
                    transform,
                    normalizeAffineTransform(shape.transform)
                );
            }
            const nextDrawingData: Babelfont.Layer | null =
                shape.layerData || null;
            if (!nextDrawingData) {
                console.error(
                    '[GlyphStack] Component at index',
                    item.componentIndex,
                    'has no layerData'
                );
                drawingData = null;
                break;
            }
            drawingData = nextDrawingData;
        }
        return { layerData: drawingData, transform };
    }
    /** Map a point from root-glyph space into the edited component's space. */
    rootToEditedSpace(x: number, y: number): { x: number; y: number } {
        if (!this.isEditingComponent()) return { x, y };
        const inverse = invertAffine(this.getAccumulatedTransform());
        if (!inverse) return { x, y };
        return transformPointWithAffine(inverse, x, y);
    }
    /** Map a point from the edited component's space into root-glyph space. */
    editedToRootSpace(x: number, y: number): { x: number; y: number } {
        if (!this.isEditingComponent()) return { x, y };
        return transformPointWithAffine(this.getAccumulatedTransform(), x, y);
    }
    /**
     * Get the drawing data for the current position in glyph_stack
     * Always starts from root drawingData and navigates through components
     * @returns The drawing data at the current glyph_stack position
     */
    getCurrentDrawingDataFromStack(): Babelfont.Layer | null {
        if (!this.drawingData || !this.glyphStack) return this.drawingData;
        if (this.parseGlyphStack().length === 0) return this.drawingData;
        return this.resolveStackLevel().layerData;
    }
    getAccumulatedTransform(): Transform {
        if (!this.drawingData || !this.glyphStack) return [1, 0, 0, 1, 0, 0];
        return this.resolveStackLevel().transform;
    }
    async fetchDrawingData(
        skipRender: boolean = false,
        rootGlyphName?: string,
        retryCount: number = 0
    ): Promise<void> {
        if (
            this.protectPendingPreviewBeforeReload('fetch-drawing-data') ===
            'deferred'
        )
            return;
        this.ensureGlyphModelRebuildSubscription();
        const fetchGeneration = ++this._drawingDataFetchGeneration;
        const isCurrentFetch = () =>
            fetchGeneration === this._drawingDataFetchGeneration;
        // Reset interpolation request tracking since we're loading exact drawing data
        this.clearQueuedInterpolationRequest();
        fontInterpolation.resetRequestTracking();
        // ALWAYS fetch root glyph drawing data (with nested components)
        // Never fetch drawing data for a component separately
        if (!this.selectedDrawingId) {
            this.drawingData = null;
            this.renderVerticalMetrics = null;
            return;
        }
        // Always fetch root glyph name - never component reference
        const target = this.resolveExactDrawingTarget(rootGlyphName);
        if (!target) {
            console.warn(
                '[OutlineEditor] Skipping fetchDrawingData due to invalid glyph name',
                rootGlyphName ?? this.getAuthoringRootGlyphName()
            );
            return;
        }
        const { glyphName, selectionGlyphName } = target;
        console.log(
            `🔍 Fetching ROOT drawing data for glyph: "${glyphName}", drawing: ${this.selectedDrawingId}`
        );
        let exactDrawingData: any | null = null;
        try {
            exactDrawingData = this.getExactDrawingDataForSelection(
                selectionGlyphName,
                this.selectedDrawingId
            );
        } catch (error) {
            console.warn(
                '[OutlineEditor] Could not build exact selected drawing data; falling back to interpolation result',
                error
            );
        }
        if (
            exactDrawingData &&
            isCurrentFetch() &&
            !this.draggingSomething &&
            !this.isDragCommitInFlight
        ) {
            this.applyExactSelectedDrawingData(exactDrawingData, null);
            this.finalizeFetchedDrawingData(glyphName, skipRender);
            // PM-352: When exact model data already covers a non-composite
            // selected drawing, return immediately instead of awaiting a
            // redundant `fontInterpolation.interpolateGlyph(...)` queued behind
            // `compileEditingCached` on `fontc-worker`.
            const hasComponentShapes =
                Array.isArray(exactDrawingData?.shapes) &&
                exactDrawingData.shapes.some((shape: any) =>
                    Boolean(
                        shape &&
                        typeof shape === 'object' &&
                        ('reference' in shape || 'Component' in shape)
                    )
                );
            if (
                !this.isEditingComponent() &&
                !hasComponentShapes &&
                this.canRefreshSelectedDrawingFromModelExactly()
            ) {
                return;
            }
        }
        if (this.getRootDrawingModel()?.is_background) return;
        try {
            // Compute the userspace location for this drawing
            const userspaceLocation = this.getUserspaceLocationForDrawing(
                this.selectedDrawingId,
                selectionGlyphName
            );
            if (!userspaceLocation) {
                console.warn(
                    `[OutlineEditor] Could not resolve location for drawing ${this.selectedDrawingId}`
                );
                if (!exactDrawingData) {
                    this.drawingData = null;
                    this.renderVerticalMetrics = null;
                }
                return;
            }
            // Fetch via Rust WASM — same path as interpolation.
            // The Rust FONT_CACHE is already up-to-date via incremental
            // incremental drawing-update batches during edits and storeFontJson at font-open time.
            const rootDrawingIds = this.getRootFeatureVariationDrawingIds();
            const rustResult = rootDrawingIds
                ? await fontInterpolation.interpolateGlyph(
                      glyphName,
                      userspaceLocation,
                      false,
                      rootDrawingIds
                  )
                : await fontInterpolation.interpolateGlyph(
                      glyphName,
                      userspaceLocation
                  );
            if (this.hasPendingKeyboardPreviewCommit()) {
                this._markRefreshAfterPreviewCommit();
                return;
            }
            if (
                !isCurrentFetch() ||
                this.draggingSomething ||
                this.isDragCommitInFlight
            )
                return;
            if (exactDrawingData) {
                this.applyExactSelectedDrawingData(
                    exactDrawingData,
                    rustResult
                );
            } else {
                // Fallback for unexpected selection/model desync.
                this.applyRustDrawingData(rustResult, false);
            }
            this.finalizeFetchedDrawingData(glyphName, skipRender);
        } catch (error) {
            // Silently ignore cancellations — these happen when a newer fetchDrawingData
            // call supersedes this one during startup or rapid glyph switching.
            if (
                error instanceof Error &&
                error.message.includes('Interpolation cancelled')
            ) {
                if (retryCount < 1 && isCurrentFetch()) {
                    await this.fetchDrawingData(
                        skipRender,
                        rootGlyphName,
                        retryCount + 1
                    );
                }
                return;
            }
            console.error('Error fetching drawing data via Rust:', error);
            if (!exactDrawingData) {
                this.drawingData = null;
                this.renderVerticalMetrics = null;
            }
        }
    }
    /**
     * Commit drawing data into Y.Doc after an edit.
     *
     * The caller has already:
     *   1. Mutated the drawing data
     *   2. Called saveDrawingData() to persist to the model and babelfontData
     *   3. Computed the recomposition closure via computeRecompositionClosure()
     *
     * This method receives the pre-computed closure targets, collects explicit
     * next-drawing snapshots for every changed target, then commits those
     * snapshots to Yjs.  The complete closure (allTargets) is stamped as
     * workerReplayTargets metadata on every change-log entry so the Rust worker
     * refreshes the subset/font/filter cache for every affected glyph, not just
     * the ones whose Yjs data changed.
     *
     * @param label        Human-readable edit label for the history view.
     * @param oldValue     Previous state description for undo/redo display.
     * @param newValue     New state description for undo/redo display.
     * @param visualAnchorSide Which side was edited (for viewport pan).
     * @param drawingSyncTargets Pre-computed changed-drawing targets and
     *   replay metadata targets from the caller.  `changedDrawingTargets`
     *   controls which drawing JSON fragments are diffed into Yjs;
     *   `workerReplayTargets` stays metadata-only for downstream cache
     *   refresh and compile scoping.
     */
    private _syncCurrentGlyphToYDoc(
        label: string,
        oldValue?: string,
        newValue?: string,
        visualAnchorSide?: SidebearingSide | null,
        drawingSyncTargets?: {
            changedDrawingTargets?: Array<{
                glyphName: string;
                layerId: string;
            }>;
            workerReplayTargets?: Array<{
                glyphName: string;
                layerId: string;
            }>;
            sourceDrawingIsRecomposed?: boolean;
            authoritativeOptionalDrawingFields?: Array<
                'anchors' | 'guides' | 'format_specific'
            >;
            fallbackDrawingId?: string | null;
            preSerializedDirectDrawing?: Babelfont.Layer | null;
        },
        compileMetadata?: {
            editSource: string;
            changeSource: string;
            editType: string | null;
        }
    ): void {
        if (!window.patchSyncEngine) return;
        const parsed = this.parseGlyphStack();
        const activeDrawingId =
            this.getCurrentDrawingId() ??
            this.selectedDrawingId ??
            drawingSyncTargets?.fallbackDrawingId ??
            null;
        const rawEditedGlyphName =
            parsed.length > 0
                ? parsed[parsed.length - 1].glyphName
                : this.glyphCanvas.getCurrentGlyphName();
        const editedGlyphName = this.getAuthoringGlyphName(rawEditedGlyphName);
        if (!editedGlyphName) return;
        const activeModelDrawing = activeDrawingId
            ? fontManager.currentFont?.fontModel
                  ?.findGlyph(editedGlyphName)
                  ?.findDrawingById?.(activeDrawingId)
            : null;
        if (activeDrawingId?.startsWith('background-') && !activeModelDrawing)
            return;
        // Build the full set of targets: directly edited drawing + closure-derived targets.
        // The caller is responsible for supplying pre-computed complete closure targets.
        // This method does NOT perform additional dependent discovery — the shared
        // recomposition-closure module is the single source of truth.
        const directTarget = activeDrawingId
            ? [{ glyphName: editedGlyphName, layerId: activeDrawingId }]
            : [];
        const replayTargets = normalizeWorkerReplayTargets([
            ...directTarget,
            ...(drawingSyncTargets?.workerReplayTargets ?? [])
        ]);
        const changedDrawingTargets = normalizeWorkerReplayTargets(
            drawingSyncTargets?.changedDrawingTargets?.length
                ? drawingSyncTargets.changedDrawingTargets
                : directTarget
        );
        const authoritativeOptionalDrawingFields =
            drawingSyncTargets?.authoritativeOptionalDrawingFields ??
            this.getAuthoritativeOptionalDrawingFields(
                this.getCurrentSelectionEditKinds()
            );
        if (
            changedDrawingTargets.length &&
            typeof window.patchSyncEngine.syncDrawingSnapshotsFromJson ===
                'function'
        ) {
            window.patchSyncEngine.assertLocalWriteAllowed?.(
                label ? `edit “${label}”` : 'edit'
            );
            const drawingSnapshots: Array<{
                glyphName: string;
                layerId: string;
                drawingJson: unknown;
                authoritativeOptionalDrawingFields?: Array<
                    'anchors' | 'guides' | 'format_specific'
                >;
            }> = [];
            const fontModel = fontManager.currentFont?.fontModel;
            if (fontModel) {
                const currentDrawingData =
                    this.getCurrentDrawingDataFromStack();
                const directModelDrawing = activeDrawingId
                    ? fontModel
                          .findGlyph(editedGlyphName)
                          ?.findDrawingById?.(activeDrawingId)
                    : null;
                const hasDirectEditedDrawingTarget = changedDrawingTargets.some(
                    (target) =>
                        target.glyphName === editedGlyphName &&
                        target.layerId === activeDrawingId
                );
                const canReusePreSerializedDirect =
                    Boolean(drawingSyncTargets?.preSerializedDirectDrawing) &&
                    hasDirectEditedDrawingTarget &&
                    !drawingSyncTargets?.sourceDrawingIsRecomposed &&
                    authoritativeOptionalDrawingFields.length === 0;
                if (canReusePreSerializedDirect) {
                    if (changedDrawingTargets.length <= 1) {
                        fontModel.invalidateLayoutCachesForGlyphs?.(
                            new Set([editedGlyphName])
                        );
                    }
                } else if (
                    hasDirectEditedDrawingTarget &&
                    !drawingSyncTargets?.sourceDrawingIsRecomposed &&
                    currentDrawingData &&
                    directModelDrawing &&
                    typeof directModelDrawing.syncFromEditorDrawingData ===
                        'function'
                ) {
                    this.syncWorkingDrawingDataToModel(
                        currentDrawingData,
                        directModelDrawing,
                        {
                            reconcilePendingRemote: true,
                            authoritativeOptionalDrawingFields,
                            onAfterSync: () => {
                                // Producers already ran computeDrawingRecompositionClosure
                                // (which invalidated component dependents' layout caches)
                                // before sync. Only invalidate the edited glyph itself here
                                // when no downstream cascade targets were recomposed.
                                if (changedDrawingTargets.length <= 1) {
                                    fontModel.invalidateLayoutCachesForGlyphs?.(
                                        new Set([editedGlyphName])
                                    );
                                }
                            }
                        }
                    );
                }
                const snapshotTargets = normalizeWorkerReplayTargets([
                    ...changedDrawingTargets,
                    ...changedDrawingTargets.flatMap((target) => {
                        const foregroundDrawing = fontModel
                            .findGlyph(target.glyphName)
                            ?.findDrawingById?.(target.layerId);
                        const backgroundDrawingId =
                            foregroundDrawing?.is_background
                                ? null
                                : foregroundDrawing?.background_drawing_id;
                        const backgroundDrawing = backgroundDrawingId
                            ? fontModel
                                  .findGlyph(target.glyphName)
                                  ?.findDrawingById?.(backgroundDrawingId)
                            : null;
                        return backgroundDrawing?.is_background &&
                            backgroundDrawing.id
                            ? [
                                  {
                                      glyphName: target.glyphName,
                                      layerId: backgroundDrawing.id
                                  }
                              ]
                            : [];
                    })
                ]);
                for (const target of snapshotTargets) {
                    const modelGlyph = fontModel.findGlyph(target.glyphName);
                    const modelDrawing = modelGlyph?.findDrawingById?.(
                        target.layerId
                    );
                    const isDirectEditedDrawing =
                        target.glyphName === editedGlyphName &&
                        target.layerId === activeDrawingId;
                    if (
                        isDirectEditedDrawing &&
                        canReusePreSerializedDirect &&
                        drawingSyncTargets?.preSerializedDirectDrawing
                    ) {
                        drawingSnapshots.push({
                            glyphName: target.glyphName,
                            layerId: target.layerId,
                            drawingJson:
                                drawingSyncTargets.preSerializedDirectDrawing,
                            authoritativeOptionalDrawingFields
                        });
                        continue;
                    }
                    const targetCurrentDrawingData = isDirectEditedDrawing
                        ? currentDrawingData
                        : null;
                    if (!modelDrawing && !targetCurrentDrawingData) continue;
                    const modelDrawingJson =
                        typeof modelDrawing?.toJSON === 'function'
                            ? modelDrawing.toJSON()
                            : (targetCurrentDrawingData ?? modelDrawing);
                    const targetAuthoritativeOptionalDrawingFields: Array<
                        'anchors' | 'guides' | 'format_specific'
                    > = isDirectEditedDrawing
                        ? authoritativeOptionalDrawingFields
                        : [
                              ...new Set<
                                  'anchors' | 'guides' | 'format_specific'
                              >([
                                  ...authoritativeOptionalDrawingFields,
                                  'anchors',
                                  'format_specific'
                              ])
                          ];
                    const serializedDrawing =
                        fontManager.serializeDrawingForCommittedSync(
                            target.glyphName,
                            target.layerId,
                            modelDrawingJson,
                            targetAuthoritativeOptionalDrawingFields.length
                                ? {
                                      authoritativeOptionalDrawingFields:
                                          targetAuthoritativeOptionalDrawingFields
                                  }
                                : undefined
                        );
                    if (!serializedDrawing) continue;
                    const storedGlyph =
                        fontManager.getGlyph(target.glyphName) ?? null;
                    const storedDrawings = storedGlyph?.layers;
                    const storedDrawingIndex = Array.isArray(storedDrawings)
                        ? storedDrawings.findIndex(
                              (drawing: any) => drawing?.id === target.layerId
                          )
                        : -1;
                    if (
                        !Array.isArray(storedDrawings) ||
                        storedDrawingIndex < 0
                    ) {
                        throw new Error(
                            `[OutlineEditor] Missing stored drawing ${target.glyphName}/${target.layerId} for committed drawing snapshot sync.`
                        );
                    }
                    storedDrawings[storedDrawingIndex] = serializedDrawing;
                    modelDrawing?.invalidateContentCaches?.();
                    drawingSnapshots.push({
                        glyphName: target.glyphName,
                        layerId: target.layerId,
                        drawingJson: serializedDrawing,
                        authoritativeOptionalDrawingFields:
                            targetAuthoritativeOptionalDrawingFields
                    });
                }
            }
            if (drawingSnapshots.length) {
                // Diff only the drawings whose committed JSON actually changed.
                // Replay targets stay metadata-only so downstream caches can still
                // refresh broader dependent glyph closures without widening the
                // authoritative Yjs mutation set.
                window.patchSyncEngine.syncDrawingSnapshotsFromJson(
                    drawingSnapshots,
                    label,
                    oldValue,
                    newValue,
                    visualAnchorSide,
                    replayTargets,
                    compileMetadata?.editSource ??
                        compileMetadata?.changeSource ??
                        null,
                    compileMetadata?.changeSource ?? null,
                    compileMetadata?.editType ?? null
                );
                return;
            }
        }
        window.patchSyncEngine.syncGlyphFromJson(
            editedGlyphName,
            label,
            oldValue,
            newValue,
            activeDrawingId,
            visualAnchorSide,
            undefined,
            compileMetadata?.editSource ??
                compileMetadata?.changeSource ??
                null,
            compileMetadata?.changeSource ?? null,
            compileMetadata?.editType ?? null
        );
    }
    private getCommittedCompileMetadata(changeSource: string): {
        editSource: string;
        changeSource: string;
        editType: string | null;
    } {
        if (
            changeSource === 'mouse-drag-sidebearing' ||
            changeSource === 'keyboard-sidebearing'
        ) {
            return {
                editSource: changeSource,
                changeSource: 'keyboard-sidebearing',
                editType: null
            };
        }
        // Preview-backed outline/component/anchor interactions already compiled
        // from the live overlay under the no-jitter canvas contract. Commit
        // stamps editType null so the funnel runs one authoritative full
        // compile (like sidebearing) instead of incomplete outline-only /
        // anchor-only + deferred full.
        if (changeSource.endsWith('-anchor')) {
            return {
                editSource: changeSource,
                changeSource,
                editType: null
            };
        }
        if (changeSource.endsWith('-guide')) {
            return {
                editSource: changeSource,
                changeSource,
                editType: 'guide'
            };
        }
        if (
            changeSource.endsWith('-outline') ||
            changeSource === 'keyboard-outline'
        ) {
            return {
                editSource: changeSource,
                changeSource,
                editType: null
            };
        }
        return {
            editSource: changeSource,
            changeSource,
            editType: null
        };
    }
    private getCommittedKeyboardSelectionChangeSource(): string {
        if (this.selectedSidebearingHandle?.editable)
            return 'keyboard-sidebearing';
        const editKinds = this.getCurrentSelectionEditKinds();
        if (editKinds.size === 1 && editKinds.has('anchor'))
            return 'keyboard-anchor';
        return 'keyboard-outline';
    }
    /**
     * Format a glyph-space coordinate pair as "(X, Y)" with integers.
     */
    private _fmtCoord(x: number, y: number): string {
        return `(${Math.round(x)}, ${Math.round(y)})`;
    }
    /**
     * Build a description string for the selected anchors given their
     * current positions in drawingData.
     * @param coordsOnly - If true, return only "(X, Y)" without the anchor label.
     */
    private _buildAnchorDesc(coordsOnly = false): string {
        const drawing = this.getCurrentDrawingDataFromStack();
        if (!drawing?.anchors || this.selectedAnchors.length === 0) return '';
        const first = drawing.anchors[this.selectedAnchors[0]];
        if (!first) return '';
        const pos = this._fmtCoord(first.x, first.y);
        if (coordsOnly) return pos;
        const label = first.name ? `anchor '${first.name}'` : 'anchor';
        if (this.selectedAnchors.length === 1) return `${label}: ${pos}`;
        return `${label} (+${this.selectedAnchors.length - 1} more): ${pos}`;
    }
    /**
     * Build a description string for the selected nodes given their
     * current positions in drawingData.
     * @param coordsOnly - If true, return only "(X, Y)" without the node label.
     */
    private _buildNodeDesc(coordsOnly = false): string {
        const drawing = this.getCurrentDrawingDataFromStack();
        if (!drawing?.shapes || this.selectedPoints.length === 0) return '';
        const first = this.selectedPoints[0];
        const shape = drawing.shapes[first.contourIndex];
        let nodes: Babelfont.Node[] | null = null;
        if ('Path' in shape && (shape as any).Path?.nodes)
            nodes = (shape as any).Path.nodes;
        else if ('nodes' in shape && (shape as any).nodes)
            nodes = (shape as any).nodes;
        if (!nodes) return '';
        const node = nodes[first.nodeIndex];
        if (!node) return '';
        const pos = this._fmtCoord(node.x, node.y);
        if (coordsOnly) return pos;
        const label = `node ${first.contourIndex}.${first.nodeIndex}`;
        if (this.selectedPoints.length === 1) return `${label}: ${pos}`;
        return `${label} (+${this.selectedPoints.length - 1} more): ${pos}`;
    }
    /**
     * Build a description string for the selected components given their
     * current transforms in drawingData.
     * @param coordsOnly - If true, return only "(X, Y)" without the component label.
     */
    private _buildComponentDesc(coordsOnly = false): string {
        const drawing = this.getCurrentDrawingDataFromStack();
        if (!drawing?.shapes || this.selectedComponents.length === 0) return '';
        const idx = this.selectedComponents[0];
        const shape = drawing.shapes[idx];
        if (!shape || !('reference' in shape || 'Component' in shape))
            return '';
        const compData =
            'Component' in shape ? (shape as any).Component : shape;
        const ref = compData.reference ?? `component[${idx}]`;
        const transform = compData.transform;
        let tx = 0;
        let ty = 0;
        if (Array.isArray(transform)) {
            tx = transform[4] ?? 0;
            ty = transform[5] ?? 0;
        } else if (transform?.translation) {
            tx = transform.translation[0] ?? 0;
            ty = transform.translation[1] ?? 0;
        }
        const pos = this._fmtCoord(tx, ty);
        if (coordsOnly) return pos;
        const label = `component '${ref}'`;
        if (this.selectedComponents.length === 1) return `${label}: ${pos}`;
        return `${label} (+${this.selectedComponents.length - 1} more): ${pos}`;
    }
    /**
     * Build a description string for the selected guide handle.
     * @param coordsOnly - If true, return only "(X, Y)" without the guide label.
     */
    private _buildGuideDesc(coordsOnly = false): string {
        const guideEntry = this.getSelectedGuide();
        if (!guideEntry) return '';
        const pos = this._fmtCoord(
            guideEntry.guide.pos.x,
            guideEntry.guide.pos.y
        );
        if (coordsOnly) return pos;
        const scopeLabel =
            guideEntry.scope === 'station' ? 'station guide' : 'drawing guide';
        const nameLabel = guideEntry.guide.name
            ? ` '${guideEntry.guide.name}'`
            : '';
        return `${scopeLabel}${nameLabel}: ${pos}`;
    }
    /**
     * When a collaborator updated the authoritative model drawing mid-drag
     * (`pendingRemoteRefreshAfterDrag === true`), preserve untouched remote
     * fields (such as width, anchors, guides, or shapes) on the editor’s
     * cached `drawingData` before `saveDrawingData()` writes back to the
     * model so the drag commit never clobbers a concurrent disjoint edit
     * (PM-383).
     */
    applyGlyphRenamesToFeatureVariationContext(
        renames: ReadonlyMap<string, string>
    ): void {
        if (renames.size === 0) return;
        if (this.authoringRootGlyphName) {
            const renamedRoot = renames.get(this.authoringRootGlyphName);
            if (renamedRoot) this.authoringRootGlyphName = renamedRoot;
        }
        if (this.rootFeatureVariationSelection) {
            const renamedSelection = renames.get(
                this.rootFeatureVariationSelection.glyphName
            );
            if (renamedSelection) {
                this.rootFeatureVariationSelection = {
                    ...this.rootFeatureVariationSelection,
                    glyphName: renamedSelection
                };
            }
        }
    }
    private _reconcilePendingRemoteDrawingFieldsBeforeDragSave(
        currentDrawingData: Babelfont.Layer,
        activeStoredDrawing: { width?: number; toJSON?: () => unknown }
    ): Babelfont.Layer | null {
        const policy = this.resolveCurrentWorkingDrawingWritePolicy();
        if (!this.pendingRemoteRefreshAfterDrag || !policy.effectiveDragType)
            return null;
        const storedJson =
            typeof activeStoredDrawing.toJSON === 'function'
                ? (activeStoredDrawing.toJSON() as Babelfont.Layer)
                : null;
        const storedWidth =
            typeof storedJson?.width === 'number'
                ? storedJson.width
                : typeof activeStoredDrawing.width === 'number'
                  ? activeStoredDrawing.width
                  : null;
        if (policy.reconcileFromStored.width && storedWidth !== null)
            currentDrawingData.width = storedWidth;
        if (storedJson && policy.reconcileFromStored.anchors) {
            currentDrawingData.anchors = Array.isArray(storedJson.anchors)
                ? cloneJsonValue(storedJson.anchors)
                : [];
        }
        if (storedJson && policy.reconcileFromStored.shapes) {
            currentDrawingData.shapes = Array.isArray(storedJson.shapes)
                ? cloneJsonValue(storedJson.shapes)
                : [];
        }
        if (storedJson && policy.reconcileFromStored.guides) {
            currentDrawingData.guides = Array.isArray(storedJson.guides)
                ? cloneJsonValue(storedJson.guides)
                : [];
        }
        if (storedJson && policy.reconcileFromStored.metadata) {
            const metadataKeys = [
                'name',
                'location',
                'color',
                'background_layer_id',
                'master',
                'height',
                'vertWidth',
                'layer_index',
                'is_background',
                'smart_component_location'
            ] as const;
            const target = currentDrawingData as unknown as Record<
                string,
                unknown
            >;
            const source = storedJson as unknown as Record<string, unknown>;
            for (const key of metadataKeys) {
                const value = source[key];
                if (value !== undefined) {
                    target[key] =
                        typeof value === 'object' && value !== null
                            ? cloneJsonValue(value)
                            : value;
                } else delete target[key];
            }
        }
        if (storedJson && policy.reconcileFromStored.formatSpecific) {
            if (
                storedJson.format_specific &&
                typeof storedJson.format_specific === 'object' &&
                Object.keys(storedJson.format_specific).length > 0
            ) {
                currentDrawingData.format_specific = cloneJsonValue(
                    storedJson.format_specific
                );
            } else delete currentDrawingData.format_specific;
        }
        return storedJson;
    }
    private _reconcileDrawingBeforeDragSave(
        currentDrawingData: any,
        activeStoredDrawing: any
    ): void {
        if (!activeStoredDrawing) return;
        const policy = this.resolveCurrentWorkingDrawingWritePolicy();
        const reconciledJson =
            this._reconcilePendingRemoteDrawingFieldsBeforeDragSave(
                currentDrawingData,
                activeStoredDrawing
            );
        if (
            policy.reconcileFromStored.guides &&
            (reconciledJson !== null ||
                typeof activeStoredDrawing.toJSON === 'function')
        ) {
            const storedJson =
                reconciledJson ??
                (activeStoredDrawing.toJSON() as Babelfont.Layer);
            currentDrawingData.guides = Array.isArray(storedJson?.guides)
                ? cloneJsonValue(storedJson.guides)
                : [];
        }
    }
    async saveDrawingData(
        changeSource: string = 'unknown',
        fallbackDrawingId?: string | null,
        options?: { suppressCompile?: boolean; skipDirtyIndicator?: boolean }
    ): Promise<Babelfont.Layer | null> {
        // Persist the active working drawing back to FontManager / RustDocStore.
        if (!this.drawingData) return null;
        // Don't save interpolated data - it's not editable and has no drawing ID
        if (this.drawingData.isInterpolated) {
            console.warn(
                'Cannot save interpolated drawing data - not on an exact drawing location'
            );
            return null;
        }
        const resolvedSelectedDrawingId =
            this.selectedDrawingId ?? fallbackDrawingId ?? null;
        if (!resolvedSelectedDrawingId) {
            console.warn('No drawing selected - cannot save');
            return null;
        }
        try {
            const parsed = this.parseGlyphStack();
            const rawRootGlyphName =
                parsed.length > 0
                    ? parsed[0].glyphName
                    : this.glyphCanvas.getCurrentGlyphName();
            const rootGlyphName = this.getAuthoringGlyphName(rawRootGlyphName);
            if (!rootGlyphName) return null;
            const isNestedEditing = this.isEditingComponent();
            const activeDrawingId =
                this.getCurrentDrawingId() || resolvedSelectedDrawingId;
            if (!activeDrawingId) {
                console.warn('No active drawing resolved - cannot save');
                return null;
            }
            const rawActiveGlyphName = isNestedEditing
                ? parsed[parsed.length - 1]?.glyphName
                : rootGlyphName;
            const activeGlyphName =
                this.getAuthoringGlyphName(rawActiveGlyphName);
            if (!activeGlyphName) return null;
            const activeStoredDrawing = activeDrawingId
                ? fontManager.currentFont?.fontModel
                      ?.findGlyph(activeGlyphName)
                      ?.findDrawingById(activeDrawingId)
                : null;
            if (
                activeDrawingId?.startsWith('background-') &&
                !activeStoredDrawing
            )
                return null;
            const currentDrawingData = isNestedEditing
                ? this.getCurrentDrawingDataFromStack()
                : this.getCurrentDrawingDataFromStack() || this.drawingData;
            let savedDrawing: Babelfont.Layer | null = null;
            if (currentDrawingData) {
                this._reconcileDrawingBeforeDragSave(
                    currentDrawingData,
                    activeStoredDrawing
                );
                const targetGlyphName = isNestedEditing
                    ? parsed[parsed.length - 1].glyphName
                    : rootGlyphName;
                const targetDrawingId = isNestedEditing
                    ? currentDrawingData.id || this.getCurrentDrawingId()
                    : activeDrawingId;
                if (!targetDrawingId) {
                    console.warn(
                        '[SaveDrawingData] No current drawing ID for nested editing'
                    );
                    return null;
                }
                console.log(
                    isNestedEditing
                        ? `[SaveDrawingData] Saving nested edited glyph "${targetGlyphName}" with drawing: ${targetDrawingId}`
                        : `[SaveDrawingData] Saving ROOT glyph "${targetGlyphName}" with stack: ${this.glyphStack}`
                );
                savedDrawing =
                    options !== undefined
                        ? await fontManager!.saveDrawingData(
                              targetGlyphName,
                              targetDrawingId,
                              currentDrawingData,
                              changeSource,
                              options
                          )
                        : await fontManager!.saveDrawingData(
                              targetGlyphName,
                              targetDrawingId,
                              currentDrawingData,
                              changeSource
                          );
            }
            console.log('Drawing data saved successfully');
            return savedDrawing;
        } catch (error) {
            console.error('Error saving drawing data:', error);
            throw error;
        }
    }
    updateDrawingSelection(): void {
        // Update the visual selection highlight for drawing items without rebuilding
        if (!this.glyphCanvas.propertiesSection) return;
        // Find all station/drawing items and update their selected class
        // Items now have data-station-id, and optionally data-drawing-id if a drawing exists
        const stationItems =
            this.glyphCanvas.propertiesSection.querySelectorAll(
                '[data-station-id]'
            );
        const selectedDrawingId = this.isEditingBackgroundDrawing()
            ? this.getPairedDrawingModel()?.id || this.selectedDrawingId
            : this.selectedDrawingId;
        stationItems.forEach((item: any) => {
            const drawingId = item.getAttribute('data-drawing-id');
            if (drawingId === selectedDrawingId) item.classList.add('selected');
            else item.classList.remove('selected');
        });
        const addDrawingButton =
            this.glyphCanvas.propertiesSection.querySelector<HTMLButtonElement>(
                '.editor-drawing-add-button'
            );
        if (addDrawingButton) {
            const glyphName =
                this.getDrawingLinkGlyphName() ||
                this.glyphCanvas.getCurrentGlyphName();
            addDrawingButton.disabled =
                !glyphName || !!this.findMatchingDrawing(glyphName);
        }
    }
    async enterComponentEditing(
        componentIndex: number,
        skipUIUpdate: boolean = false,
        mouseEvent: MouseEvent | null = null
    ): Promise<void> {
        // Enter editing mode for a component
        // With glyph_stack approach: we DON'T swap drawingData, we just update the stack
        // drawingData ALWAYS remains the root glyph's data
        // skipUIUpdate: if true, skip UI updates (useful when rebuilding component stack)
        const flushPromise = this.flushPendingEditsBeforeModeChange();
        if (flushPromise && !(await flushPromise)) return;
        // Get the component shape from current position in stack
        const currentDrawingData =
            this.getCurrentDrawingDataFromStack() || this.drawingData;
        if (
            !currentDrawingData ||
            !currentDrawingData.shapes ||
            !currentDrawingData.shapes[componentIndex]
        )
            return;
        const componentShape = currentDrawingData.shapes[componentIndex];
        if (!('reference' in componentShape) || !componentShape.reference) {
            console.log('Component has no reference');
            return;
        }
        console.log(
            `[EnterComponent] Entering component: ${componentShape.reference}, index: ${componentIndex}`
        );
        this.saveCurrentDrawingSelectionState();
        const parsed = this.parseGlyphStack();
        const currentGlyphName =
            parsed.length > 0
                ? parsed[parsed.length - 1].glyphName
                : this.glyphCanvas.getCurrentGlyphName();
        const editingGlyphName = componentShape.reference;
        if (
            editingGlyphName &&
            (window.fontManager?.usesLocalSparseHydration?.() ??
                window.fontManager?.isLocalSparseFont?.()) &&
            (!window.currentFontModel?.findGlyph?.(editingGlyphName) ||
                (window.patchSyncEngine?.listSparseWriteBlockers?.([
                    editingGlyphName
                ])?.length ?? 0) > 0)
        ) {
            await window.fontManager?.ensureLocalGlyphsHydrated?.([
                editingGlyphName
            ]);
        }
        // Clear selections when entering component
        this.clearAllSelections();
        console.log(
            `Entering component. New depth: ${this.getComponentDepth() + 1}, current glyph: ${currentGlyphName}`
        );
        // Update glyph_stack by adding this component to the navigation path
        const componentPath = parsed
            .map((entry) => entry.componentIndex)
            .filter((idx): idx is number => idx !== undefined);
        componentPath.push(componentIndex);
        const rootDrawingToken = this.getRootDrawingStackToken();
        const rootGlyphName =
            parsed[0]?.glyphName ?? this.glyphCanvas.getCurrentGlyphName();
        this.buildGlyphStack(rootGlyphName, rootDrawingToken, componentPath);
        // Update currentGlyphName for interpolation to target the component we're entering
        this.currentGlyphName = editingGlyphName;
        this.selectedDrawingId = this.getCurrentDrawingId();
        if (this.selectedDrawingId) await this.fetchDrawingData(true);
        // DON'T set drawingData to component data - keep it as root!
        // The renderer will use getCurrentDrawingDataFromStack() to get the right data
        this.restoreCurrentDrawingSelectionState(editingGlyphName);
        console.log(
            `[EnterComponent] Entered component: ${editingGlyphName}, stack depth: ${this.getComponentDepth()}`
        );
        console.log(`[EnterComponent] Updated glyph_stack: ${this.glyphStack}`);
        if (!skipUIUpdate) this.refreshComponentStackUI(mouseEvent);
    }
    private saveCurrentDrawingSelectionState(): void {
        const drawing = this.getCurrentDrawingModel();
        if (drawing) {
            this.storeSelectionStateForDrawing(
                drawing,
                this.getCurrentSelectionState(),
                this.getActiveSelectionScopeGlyphName()
            );
        }
    }
    private restoreCurrentDrawingSelectionState(glyphName?: string): void {
        const drawing = this.getCurrentDrawingModel();
        if (!drawing) return;
        const scopeGlyphName =
            glyphName ?? this.getActiveSelectionScopeGlyphName();
        this.applySelectionStateForDrawing(
            this.getStoredSelectionStateForDrawing(drawing, scopeGlyphName),
            drawing,
            scopeGlyphName
        );
    }
    private refreshComponentStackUI(mouseEvent?: MouseEvent | null): void {
        this.glyphCanvas.updateComponentBreadcrumb();
        this.glyphCanvas.updatePropertiesUI();
        this.glyphCanvas.render();
        if (mouseEvent) {
            this.performHitDetection(mouseEvent);
            this.glyphCanvas.render();
        }
    }
    async exitComponentEditing(
        skipUIUpdate: boolean = false
    ): Promise<boolean> {
        // Exit current component editing level
        // With glyph_stack: we DON'T restore drawingData, we just update the stack
        // drawingData ALWAYS remains the root glyph's data
        // skipUIUpdate: if true, skip UI updates (useful when exiting multiple levels)
        console.log(
            '[EXIT] exitComponentEditing called, current stack depth:',
            this.getComponentDepth()
        );
        if (!this.isEditingComponent()) {
            return false; // Not in component mode
        }
        if (
            !(await this.settleActiveDragBeforeAction(() =>
                this.isEditingComponent()
            ))
        )
            return false;
        if ((this._keyboardPreviewCommitState?.kind ?? 'idle') !== 'idle') {
            await this.flushPendingKeyboardPreviewCommit();
            if (!this.isEditingComponent()) return false;
        }
        this.saveCurrentDrawingSelectionState();
        // Update glyph_stack by removing the last component
        const parsed = this.parseGlyphStack();
        const componentPath = parsed
            .slice(0, -1)
            .map((entry) => entry.componentIndex)
            .filter((idx): idx is number => idx !== undefined);
        const rootGlyphName =
            parsed[0]?.glyphName ?? this.glyphCanvas.getCurrentGlyphName();
        this.buildGlyphStack(
            rootGlyphName,
            this.getRootDrawingStackToken(),
            componentPath
        );
        this.selectedDrawingId = this.getCurrentDrawingId();
        // Clear selections when exiting (selection tracking will be added separately)
        this.clearAllSelections();
        // Update currentGlyphName based on new stack position
        const newParsed = this.parseGlyphStack();
        this.currentGlyphName =
            newParsed.length > 1
                ? newParsed[newParsed.length - 1].glyphName
                : this.glyphCanvas.getCurrentGlyphName();
        this.restoreCurrentDrawingSelectionState();
        console.log(
            `[EXIT] Exited component editing, stack depth: ${this.getComponentDepth()}`
        );
        console.log(`[EXIT] Updated glyph_stack: ${this.glyphStack}`);
        if (!skipUIUpdate) this.refreshComponentStackUI();
        return true;
    }
    async exitAllComponentEditing(): Promise<void> {
        // If we're in nested component mode, exit all levels first
        // Skip UI updates during batch exit to avoid duplicate drawing interfaces
        while (this.isEditingComponent()) {
            await this.exitComponentEditing(true); // Skip UI updates
        }
    }
    updateEditorTitleBar(): void {
        // Update the editor title bar with glyph name and breadcrumb
        const editorView = document.getElementById('view-editor');
        if (!editorView) return;
        const titleBar = editorView.querySelector('.view-title-bar');
        if (!titleBar) return;
        const titleLeft = titleBar.querySelector('.view-title-left');
        if (!titleLeft) return;
        // Find or create the glyph name element
        let glyphNameElement = titleBar.querySelector(
            '.editor-glyph-name'
        ) as HTMLSpanElement;
        if (!glyphNameElement) {
            glyphNameElement = document.createElement('span');
            glyphNameElement.className = 'editor-glyph-name';
            titleLeft.appendChild(glyphNameElement);
        }
        // Clear existing content
        glyphNameElement.innerHTML = '';
        // If not in edit mode, hide the glyph name
        if (
            !this.active ||
            this.glyphCanvas.textRunEditor!.selectedGlyphIndex < 0 ||
            this.glyphCanvas.textRunEditor!.selectedGlyphIndex >=
                this.glyphCanvas.textRunEditor!.shapedGlyphs.length
        ) {
            glyphNameElement.style.display = 'none';
            return;
        }
        glyphNameElement.style.display = 'flex';
        const parsedStack = this.parseGlyphStack();
        if (parsedStack.length > 0) {
            parsedStack.forEach((stackItem, index) => {
                if (index > 0) {
                    const arrow = document.createElement('span');
                    arrow.className =
                        'material-symbols-outlined editor-glyph-chip-separator';
                    arrow.textContent = 'chevron_right';
                    glyphNameElement.appendChild(arrow);
                }
                const item = document.createElement('span');
                item.classList.add('editor-glyph-chip');
                const name = document.createElement('span');
                name.textContent = stackItem.glyphName;
                item.appendChild(name);
                if (this.isBackgroundDrawingStackId(stackItem.layerId))
                    item.appendChild(this.createBackgroundDrawingBadge());
                else if (
                    index > 0 &&
                    parsedStack
                        .slice(0, index)
                        .some((ancestor) =>
                            this.isBackgroundDrawingStackId(ancestor.layerId)
                        )
                ) {
                    item.appendChild(
                        this.createBackgroundNestedComponentWarningBadge()
                    );
                }
                if (index === parsedStack.length - 1)
                    item.classList.add('active');
                else item.classList.add('inactive');
                item.addEventListener('click', () => {
                    void (async () => {
                        const levelsToExit = parsedStack.length - 1 - index;
                        for (let i = 0; i < levelsToExit; i++)
                            await this.exitComponentEditing(true);
                        if (levelsToExit > 0) this.glyphCanvas.doUIUpdate();
                    })();
                });
                glyphNameElement.appendChild(item);
            });
            return;
        }
        const mainGlyphName = this.glyphCanvas.getCurrentGlyphName();
        const mainNameSpan = document.createElement('span');
        mainNameSpan.className = 'editor-glyph-name-single';
        const name = document.createElement('span');
        name.textContent = mainGlyphName;
        mainNameSpan.appendChild(name);
        if (this.isEditingBackgroundDrawing())
            mainNameSpan.appendChild(this.createBackgroundDrawingBadge());
        glyphNameElement.appendChild(mainNameSpan);
    }
    private createBackgroundDrawingBadge(): HTMLSpanElement {
        const badge = document.createElement('span');
        badge.className = 'editor-glyph-bg-badge';
        badge.textContent = 'BG';
        badge.title = 'Background drawing';
        return badge;
    }
    private createBackgroundNestedComponentWarningBadge(): HTMLSpanElement {
        const badge = document.createElement('span');
        badge.className =
            'material-symbols-outlined editor-glyph-live-ref-warning';
        badge.textContent = 'warning';
        badge.title =
            'This is a live reference. Editing it will alter the referenced main glyph.';
        return badge;
    }
    private isBackgroundDrawingStackId(
        drawingId: string | null | undefined
    ): boolean {
        if (!drawingId || this.isMissingInterpolationDrawingId(drawingId))
            return false;
        if (drawingId.startsWith('background-') || drawingId.endsWith('.bg'))
            return true;
        const owning = this.resolveOwningGlyphForDrawing(drawingId);
        return !!owning?.glyph?.findDrawingById?.(drawingId)?.is_background;
    }
    transformMouseToComponentSpace(): { glyphX: number; glyphY: number } {
        const { glyphX, glyphY } = this.glyphCanvas.toGlyphLocal(
            this.glyphCanvas.mouseX,
            this.glyphCanvas.mouseY
        );
        const local = this.rootToEditedSpace(glyphX, glyphY);
        return { glyphX: local.x, glyphY: local.y };
    }
    calculateGlyphBoundingBox(): {
        minX: number;
        minY: number;
        maxX: number;
        maxY: number;
        width: number;
        height: number;
    } | null {
        // Calculate bounding box for the currently edited glyph
        // When editing a component, this returns the bbox of the component, not the root glyph
        // Returns {minX, minY, maxX, maxY, width, height} in glyph-local coordinates
        // Returns null if no glyph is selected or no drawing data is available
        if (!this.active || !this.drawingData) return null;
        // Get the drawing data for the current editing position
        // If editing a component, this navigates to the component's drawing data
        const currentDrawingData = this.getCurrentDrawingDataFromStack();
        if (!currentDrawingData) return null;
        console.log(
            '[OutlineEditor]',
            'calculateGlyphBoundingBox: currentDrawingData.shapes=',
            currentDrawingData.shapes,
            'currentDrawingData.width=',
            currentDrawingData.width,
            'isEditingComponent=',
            this.isEditingComponent()
        );
        // Use the Drawing.calculateBoundingBox static method with includeAnchors=true
        // to match the old behavior of including anchors
        const bbox = Drawing.calculateBoundingBox(currentDrawingData, true);
        if (bbox) {
            console.log(
                '[OutlineEditor]',
                'calculateGlyphBoundingBox: bbox=',
                bbox
            );
        } else {
            console.log(
                '[OutlineEditor]',
                'calculateGlyphBoundingBox: No bbox calculated'
            );
        }
        return bbox;
    }
    async restoreTargetDrawingDataAfterAnimating(): Promise<void> {
        if (this.targetDrawingData) {
            console.log(
                'Before restore - drawingData.isInterpolated:',
                this.drawingData?.isInterpolated
            );
            console.log(
                'Before restore - targetDrawingData.isInterpolated:',
                this.targetDrawingData?.isInterpolated
            );
            this.drawingData = this.targetDrawingData;
            this.targetDrawingData = null;
            // Clear interpolated flag to restore editing mode
            if (this.drawingData) {
                this.drawingData.isInterpolated = false;
                stripInterpolatorRequestId(this.drawingData);
                // Also clear on shapes
                if (this.drawingData.shapes) {
                    this.drawingData.shapes.forEach((shape: any) => {
                        if (shape.isInterpolated !== undefined)
                            shape.isInterpolated = false;
                    });
                }
            }
            console.log(
                'After restore - drawingData.isInterpolated:',
                this.drawingData?.isInterpolated
            );
            console.log(
                'Drawing switch animation complete, restored target drawing for editing'
            );
            // Only re-match if we don't already have an explicitly selected drawing.
            // When the user clicked a drawing (including free drawings), selectedDrawingId
            // is already set correctly by selectDrawing() — don't override it.
            if (!this.selectedDrawingId) await this.autoSelectMatchingDrawing();
            const currentDrawing = this.getCurrentDrawingModel();
            if (currentDrawing) {
                this.applySelectionStateForDrawing(
                    this.getStoredSelectionStateForDrawing(currentDrawing),
                    currentDrawing
                );
            }
            this.updateDrawingSelection();
            this.syncAddDrawingButtonForExplicitSelection();
            if (this.active) {
                this.glyphCanvas.updatePropertyPanel();
                this.reapplyInterpolationBboxCenterAnchor();
                this.glyphCanvas.render();
            }
        }
        this.clearInterpolationBboxCenterAnchor();
        this.suppressAutoDrawingMatching = false;
    }
}

function recoverRefusedEdit(
    editor: OutlineEditor,
    error: unknown,
    options?: {
        rethrowInTransaction?: boolean;
        hitDetect?: boolean;
        reportBeforeSync?: boolean;
    }
): void {
    OutlineEditor.prototype['recoverFromRefusedEdit'].call(
        editor,
        error,
        options
    );
}
