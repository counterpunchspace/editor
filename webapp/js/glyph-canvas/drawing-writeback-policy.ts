export type WorkingDrawingDragType =
    | 'point'
    | 'component'
    | 'anchor'
    | 'transient-anchor'
    | 'sidebearing'
    | 'guide'
    | 'slide-point'
    | 'transform'
    | null;

export interface WorkingDrawingWritePolicyInput {
    dragType: WorkingDrawingDragType;
    isPenDragOrCommit?: boolean;
    isDraggingPoint?: boolean;
    isDraggingComponent?: boolean;
    selectedPointCount: number;
    selectedComponentCount: number;
    selectedAnchorCount: number;
    selectedSidebearingSide?: 'left' | 'right' | null;
    authoritativeOptionalFields?: readonly string[];
    pendingRemoteRefreshAfterDrag?: boolean;
}

export interface WorkingDrawingReconcileFields {
    width: boolean;
    shapes: boolean;
    anchors: boolean;
    guides: boolean;
    metadata: boolean;
    formatSpecific: boolean;
}

export interface WorkingDrawingWritePolicy {
    /** Effective drag kind (treats active/committing Pen drags as 'point'). */
    effectiveDragType: WorkingDrawingDragType;
    /** Whether metrics (width/height/vertWidth) should be written from working copy. */
    writeMetrics: boolean;
    /** Whether shapes should be written from working copy. */
    writeShapes: boolean;
    /** Whether anchors should be written from working copy (subject to presence check). */
    writeAnchors: boolean;
    /** Whether guides should be written from working copy (subject to presence check). */
    writeGuides: boolean;
    /** Whether format_specific should be written from working copy (when non-empty). */
    writeFormatSpecific: boolean;
    /**
     * Fields that should be reconciled from authoritative `storedJson` back onto
     * `currentDrawingData` before writeback so untouched concurrent edits (remote
     * collaborators or direct model edits) are never clobbered.
     */
    reconcileFromStored: WorkingDrawingReconcileFields;
}

/**
 * Single source of truth for `OutlineEditor` working-copy writeback and
 * concurrent-edit field reconciliation (PM-275).
 *
 * Unifies:
 * - `applyMetricsKeysToCurrentEditedDrawing`
 * - `syncWorkingDrawingDataToModel`
 * - `syncCurrentDrawingDataToModelForDrag`
 * - `_reconcilePendingRemoteDrawingFieldsBeforeDragSave` / `_reconcileDrawingBeforeDragSave`
 */
export function resolveWorkingDrawingWritePolicy(
    input: WorkingDrawingWritePolicyInput
): WorkingDrawingWritePolicy {
    const effectiveDragType: WorkingDrawingDragType =
        input.dragType ?? (input.isPenDragOrCommit ? 'point' : null);
    const authFields = input.authoritativeOptionalFields;
    const hasAuth = (field: string): boolean =>
        Array.isArray(authFields) && authFields.includes(field);

    const hasSelectedAnchors = input.selectedAnchorCount > 0;
    const hasSelectedGeometry =
        input.selectedPointCount > 0 || input.selectedComponentCount > 0;
    const pendingRemote = Boolean(
        input.pendingRemoteRefreshAfterDrag && effectiveDragType !== null
    );

    const isPointOnlyDrag =
        effectiveDragType === 'point' &&
        Boolean(input.isDraggingPoint) &&
        !input.isDraggingComponent &&
        !hasSelectedAnchors;

    const writeGuides = effectiveDragType === 'guide' || hasAuth('guides');

    let writeAnchors: boolean;
    if (hasAuth('anchors')) {
        writeAnchors = true;
    } else if (effectiveDragType === null) {
        writeAnchors = hasSelectedAnchors;
    } else if (isPointOnlyDrag) {
        writeAnchors = false;
    } else {
        // Non-point-only drags ('anchor', 'transient-anchor', 'sidebearing',
        // 'guide', 'slide-point', 'component', 'transform'): untouched remote
        // anchors are first reconciled from storedJson onto currentDrawingData
        // via reconcileFromStored.anchors, then included in syncFromEditorDrawingData
        // (preserving PM-396 / PM-402 / PM-411 semantics).
        writeAnchors = true;
    }

    const isNonDragMetricsPreserve =
        effectiveDragType === null &&
        !input.selectedSidebearingSide &&
        !hasAuth('width');
    const writeMetrics = !isPointOnlyDrag && !isNonDragMetricsPreserve;
    const writeShapes = true;
    const writeFormatSpecific = !isPointOnlyDrag || hasAuth('format_specific');

    const reconcileAnchorsOnPendingRemote =
        pendingRemote &&
        !hasAuth('anchors') &&
        (((effectiveDragType === 'point' ||
            effectiveDragType === 'component') &&
            !hasSelectedAnchors) ||
            effectiveDragType === 'slide-point' ||
            (effectiveDragType === 'sidebearing' &&
                input.selectedSidebearingSide !== 'left') ||
            effectiveDragType === 'guide' ||
            (effectiveDragType === 'transform' && !hasSelectedAnchors));

    const reconcileShapesOnPendingRemote =
        pendingRemote &&
        ((effectiveDragType === 'anchor' && !hasSelectedGeometry) ||
            effectiveDragType === 'transient-anchor' ||
            (effectiveDragType === 'sidebearing' &&
                input.selectedSidebearingSide === 'right') ||
            effectiveDragType === 'guide' ||
            (effectiveDragType === 'transform' && !hasSelectedGeometry));

    const reconcileFromStored: WorkingDrawingReconcileFields = {
        width:
            (pendingRemote && effectiveDragType !== 'sidebearing') ||
            (effectiveDragType === null && !writeMetrics),
        shapes: reconcileShapesOnPendingRemote,
        anchors:
            reconcileAnchorsOnPendingRemote ||
            (effectiveDragType === null && !writeAnchors),
        guides: !writeGuides,
        metadata: pendingRemote,
        formatSpecific:
            pendingRemote &&
            input.dragType !== 'sidebearing' &&
            !hasAuth('format_specific')
    };

    return {
        effectiveDragType,
        writeMetrics,
        writeShapes,
        writeAnchors,
        writeGuides,
        writeFormatSpecific,
        reconcileFromStored
    };
}
