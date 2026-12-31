/**
 * Pure contour, Bezier, and smooth-handle geometry helpers extracted from
 * OutlineEditor (PM-331) so handle alignment, axis snapping, projection, and
 * contour lookup can be unit-tested directly without DOM or editor state.
 */

import { Bezier } from 'bezier-js';
import type { Babelfont } from '../babelfont';
import { cloneJsonValue } from '../model-helpers';
import {
    clampUnitInterval,
    isCurveNode,
    isOffCurveNode,
    isOnCurveNode,
    lerpPoint,
    ONE_SIDED_SMOOTH_MAX_ANGLE_ERROR_RADIANS
} from '../glyph-path-geometry';
import {
    applyInterpolatedNudgeSegment,
    captureAdjacentCurveNudgeSegment,
    type PenNudgeSegmentSnapshot
} from '../pen-engine';
import type { Transform } from './viewport';

export type EditableContour = {
    nodes: Babelfont.Node[];
    closed: boolean;
};

export const getPathShapeData = (shape: any): any => {
    if (
        shape &&
        typeof shape === 'object' &&
        typeof shape.isPath === 'function' &&
        typeof shape.asPath === 'function' &&
        shape.isPath()
    )
        return shape.asPath().toJSON();
    if (shape && typeof shape === 'object' && 'Path' in shape)
        return shape.Path;
    if (shape && typeof shape === 'object' && 'Contour' in shape)
        return shape.Contour;
    return shape;
};

export function getEditableContour(
    shape: Babelfont.Shape | undefined
): EditableContour | null {
    const pathData = getPathShapeData(shape);
    if (!pathData || typeof pathData !== 'object' || !('nodes' in pathData))
        return null;
    if (!Array.isArray(pathData.nodes)) return null;
    return {
        nodes: pathData.nodes as Babelfont.Node[],
        closed: Boolean(pathData.closed)
    };
}

export function splitPreviewSegment(
    points: Array<{ x: number; y: number }>,
    t: number
): [Array<{ x: number; y: number }>, Array<{ x: number; y: number }>] {
    const normalizedT = clampUnitInterval(t);
    if (points.length === 2) {
        const splitPoint = lerpPoint(points[0], points[1], normalizedT);
        return [
            [points[0], splitPoint],
            [splitPoint, points[1]]
        ];
    }
    const split = new Bezier(points).split(normalizedT);
    return [
        split.left.points.map(({ x, y }: { x: number; y: number }) => ({
            x,
            y
        })),
        split.right.points.map(({ x, y }: { x: number; y: number }) => ({
            x,
            y
        }))
    ];
}

/**
 * Find the interior horizontal or vertical extremum (`0 < t < 1`) on a cubic
 * or quadratic Bézier segment closest to `pointerT`. Returns `null` if the
 * segment is a line or has no interior extrema.
 */
export function findNearestCurveExtremum(
    points: Array<{ x: number; y: number }>,
    pointerT: number
): { t: number; x: number; y: number } | null {
    if (points.length < 3) return null;
    const curve = new Bezier(points);
    const extremaValues = curve
        .extrema()
        .values.filter((value) => value > 0.001 && value < 0.999);
    if (!extremaValues.length) return null;
    let bestT = extremaValues[0];
    let bestDiff = Math.abs(bestT - pointerT);
    for (let i = 1; i < extremaValues.length; i++) {
        const diff = Math.abs(extremaValues[i] - pointerT);
        if (diff < bestDiff) {
            bestDiff = diff;
            bestT = extremaValues[i];
        }
    }
    const pt = curve.get(bestT);
    return { t: bestT, x: pt.x, y: pt.y };
}

export function projectPointOntoLine(
    point: { x: number; y: number },
    start: { x: number; y: number },
    end: { x: number; y: number }
): { x: number; y: number; t: number; distance: number } {
    const deltaX = end.x - start.x;
    const deltaY = end.y - start.y;
    const lengthSquared = deltaX * deltaX + deltaY * deltaY;
    if (!lengthSquared) {
        return {
            x: start.x,
            y: start.y,
            t: 0,
            distance: Math.hypot(point.x - start.x, point.y - start.y)
        };
    }
    const unclampedT =
        ((point.x - start.x) * deltaX + (point.y - start.y) * deltaY) /
        lengthSquared;
    const t = clampUnitInterval(unclampedT);
    const projectedPoint = lerpPoint(start, end, t);
    return {
        x: projectedPoint.x,
        y: projectedPoint.y,
        t,
        distance: Math.hypot(
            point.x - projectedPoint.x,
            point.y - projectedPoint.y
        )
    };
}

export function getNeighborNodeIndex(
    nodeIndex: number,
    offset: number,
    numNodes: number,
    closed: boolean
): number | null {
    const targetIndex = nodeIndex + offset;
    if (closed) return ((targetIndex % numNodes) + numNodes) % numNodes;
    if (targetIndex < 0 || targetIndex >= numNodes) return null;
    return targetIndex;
}

export function canSlideSmoothOnCurveFromContour(
    contour: EditableContour | null,
    nodeIndex: number
): boolean {
    const node = contour?.nodes[nodeIndex];
    if (
        !contour ||
        !node ||
        !node.smooth ||
        isOffCurveNode(node) ||
        node.nodetype === 'Move'
    )
        return false;
    const leftHandle = getNeighborNodeIndex(
        nodeIndex,
        -1,
        contour.nodes.length,
        contour.closed
    );
    const leftFarHandle = getNeighborNodeIndex(
        nodeIndex,
        -2,
        contour.nodes.length,
        contour.closed
    );
    const rightHandle = getNeighborNodeIndex(
        nodeIndex,
        1,
        contour.nodes.length,
        contour.closed
    );
    const rightFarHandle = getNeighborNodeIndex(
        nodeIndex,
        2,
        contour.nodes.length,
        contour.closed
    );
    return (
        leftHandle !== null &&
        leftFarHandle !== null &&
        rightHandle !== null &&
        rightFarHandle !== null &&
        isOffCurveNode(contour.nodes[leftHandle]) &&
        isOffCurveNode(contour.nodes[leftFarHandle]) &&
        isOffCurveNode(contour.nodes[rightHandle]) &&
        isOffCurveNode(contour.nodes[rightFarHandle])
    );
}

export function moveNodeByDelta(
    node: Babelfont.Node | null | undefined,
    deltaX: number,
    deltaY: number
): void {
    if (!node) return;
    node.x += deltaX;
    node.y += deltaY;
}

export function alignHandleAlongDirection(
    anchor: Babelfont.Node,
    handle: Babelfont.Node,
    directionX: number,
    directionY: number
): void {
    const handleLength = Math.hypot(handle.x - anchor.x, handle.y - anchor.y);
    const directionLength = Math.hypot(directionX, directionY);
    if (!handleLength || !directionLength) return;
    handle.x = anchor.x + (directionX / directionLength) * handleLength;
    handle.y = anchor.y + (directionY / directionLength) * handleLength;
}

export function projectDeltaOntoDirection(
    deltaX: number,
    deltaY: number,
    directionX: number,
    directionY: number
): { deltaX: number; deltaY: number } {
    const directionLengthSquared =
        directionX * directionX + directionY * directionY;
    if (!directionLengthSquared) return { deltaX: 0, deltaY: 0 };
    const scale =
        (deltaX * directionX + deltaY * directionY) / directionLengthSquared;
    return {
        deltaX: directionX * scale,
        deltaY: directionY * scale
    };
}

export function getAdjacentNodeIndices(
    contour: Pick<EditableContour, 'nodes' | 'closed'>,
    nodeIndex: number
): { prevIndex: number | null; nextIndex: number | null } {
    const length = contour.nodes.length;
    return {
        prevIndex: getNeighborNodeIndex(nodeIndex, -1, length, contour.closed),
        nextIndex: getNeighborNodeIndex(nodeIndex, 1, length, contour.closed)
    };
}

export function getSmoothAnchorConstraintDirection(
    contour: EditableContour,
    nodeIndex: number
): { directionX: number; directionY: number } | null {
    const node = contour.nodes[nodeIndex];
    if (!node || !isOnCurveNode(node) || !node.smooth) return null;
    const { prevIndex, nextIndex } = getAdjacentNodeIndices(contour, nodeIndex);
    if (prevIndex === null || nextIndex === null) return null;
    const prevNode = contour.nodes[prevIndex];
    const nextNode = contour.nodes[nextIndex];
    if (isOffCurveNode(prevNode) || isOffCurveNode(nextNode)) {
        return {
            directionX: nextNode.x - prevNode.x,
            directionY: nextNode.y - prevNode.y
        };
    }
    return null;
}

export function canOnCurvePointBeSmooth(
    contour: EditableContour,
    nodeIndex: number
): boolean {
    const node = contour.nodes[nodeIndex];
    if (!node || !isOnCurveNode(node) || node.nodetype === 'Move') return false;
    const { prevIndex, nextIndex } = getAdjacentNodeIndices(contour, nodeIndex);
    if (prevIndex === null || nextIndex === null) return false;
    if (!contour.closed) {
        const lastIndex = contour.nodes.length - 1;
        if (nodeIndex === 0 || nodeIndex === lastIndex) return false;
    }
    const prevNode = contour.nodes[prevIndex];
    const nextNode = contour.nodes[nextIndex];
    const prevIsHandle = isOffCurveNode(prevNode);
    const nextIsHandle = isOffCurveNode(nextNode);
    return (
        (prevIsHandle && nextIsHandle) ||
        (prevIsHandle && isOnCurveNode(nextNode)) ||
        (nextIsHandle && isOnCurveNode(prevNode))
    );
}

export function getAltAnchorMoveDelta(
    contour: EditableContour,
    nodeIndex: number,
    deltaX: number,
    deltaY: number
): { deltaX: number; deltaY: number } {
    const constraintDirection = getSmoothAnchorConstraintDirection(
        contour,
        nodeIndex
    );
    if (!constraintDirection) return { deltaX, deltaY };
    return projectDeltaOntoDirection(
        deltaX,
        deltaY,
        constraintDirection.directionX,
        constraintDirection.directionY
    );
}

export function getContourTipIndex(
    contour: EditableContour | null | undefined,
    edge: 'start' | 'end'
): number {
    if (!contour?.nodes.length) return -1;
    return edge === 'start' ? 0 : contour.nodes.length - 1;
}

export function cloneBabelfontNode(node: Babelfont.Node): Babelfont.Node {
    return {
        ...(node.id ? { id: node.id } : {}),
        x: node.x,
        y: node.y,
        nodetype: node.nodetype,
        smooth: Boolean(node.smooth),
        ...(node.format_specific
            ? // Read by position from the live document, so copy all of it.
              { format_specific: cloneJsonValue(node.format_specific) }
            : {})
    };
}

/**
 * Resolve the single adjacent on-curve anchor for an off-curve handle.
 * Returns null if neither or both neighbors are on-curve.
 */
export function getOffCurveAdjacentAnchor(
    contour: EditableContour,
    offcurveIndex: number
): {
    anchor: Babelfont.Node;
    anchorIndex: number;
    stepToOpposite: -1 | 1;
} | null {
    const prevIndex = getNeighborNodeIndex(
        offcurveIndex,
        -1,
        contour.nodes.length,
        contour.closed
    );
    const nextIndex = getNeighborNodeIndex(
        offcurveIndex,
        1,
        contour.nodes.length,
        contour.closed
    );
    const prevNode = prevIndex !== null ? contour.nodes[prevIndex] : null;
    const nextNode = nextIndex !== null ? contour.nodes[nextIndex] : null;
    const prevIsOnCurve = isOnCurveNode(prevNode);
    const nextIsOnCurve = isOnCurveNode(nextNode);
    if (prevIsOnCurve === nextIsOnCurve) return null;
    const anchor = prevIsOnCurve ? prevNode : nextNode;
    const anchorIndex = prevIsOnCurve ? prevIndex : nextIndex;
    if (!anchor || anchorIndex === null) return null;
    return {
        anchor,
        anchorIndex,
        stepToOpposite: prevIsOnCurve ? -1 : 1
    };
}

export function getOffCurveDragConstraintReference(
    contour: EditableContour,
    offcurveIndex: number
): {
    anchorX: number;
    anchorY: number;
    directionX: number;
    directionY: number;
    anchorIsSmooth: boolean;
} | null {
    const offcurve = contour.nodes[offcurveIndex];
    if (!isOffCurveNode(offcurve)) return null;
    const adjacent = getOffCurveAdjacentAnchor(contour, offcurveIndex);
    if (!adjacent) return null;
    const { anchor, anchorIndex, stepToOpposite } = adjacent;
    const anchorIsSmooth = Boolean(anchor.smooth);
    let directionX = offcurve.x - anchor.x;
    let directionY = offcurve.y - anchor.y;
    // If a smooth handle starts collapsed on its anchor, recover its ray from
    // the opposite neighbor across the smooth anchor.
    if (directionX === 0 && directionY === 0) {
        if (!anchorIsSmooth) return null;
        const oppositeIndex = getNeighborNodeIndex(
            anchorIndex,
            stepToOpposite,
            contour.nodes.length,
            contour.closed
        );
        const oppositeNode =
            oppositeIndex !== null ? contour.nodes[oppositeIndex] : null;
        if (!oppositeNode) return null;
        directionX = anchor.x - oppositeNode.x;
        directionY = anchor.y - oppositeNode.y;
        if (directionX === 0 && directionY === 0) return null;
    }
    return {
        anchorX: anchor.x,
        anchorY: anchor.y,
        directionX,
        directionY,
        anchorIsSmooth
    };
}

export function resolveSmoothAnchorHandles(
    contour: EditableContour,
    anchorIndex: number
): {
    anchor: EditableContour['nodes'][number];
    prevIndex: number | null;
    nextIndex: number | null;
    prevHandleIndex: number | null;
    nextHandleIndex: number | null;
} | null {
    const anchor = contour.nodes[anchorIndex];
    if (!anchor || !isOnCurveNode(anchor) || !anchor.smooth) return null;
    const prevIndex = getNeighborNodeIndex(
        anchorIndex,
        -1,
        contour.nodes.length,
        contour.closed
    );
    const nextIndex = getNeighborNodeIndex(
        anchorIndex,
        1,
        contour.nodes.length,
        contour.closed
    );
    const prevHandleIndex =
        prevIndex !== null && isOffCurveNode(contour.nodes[prevIndex])
            ? prevIndex
            : null;
    const nextHandleIndex =
        nextIndex !== null && isOffCurveNode(contour.nodes[nextIndex])
            ? nextIndex
            : null;
    return { anchor, prevIndex, nextIndex, prevHandleIndex, nextHandleIndex };
}

export function realignSmoothHandles(
    contour: EditableContour,
    anchorIndex: number
): boolean {
    const resolved = resolveSmoothAnchorHandles(contour, anchorIndex);
    if (!resolved) return false;
    const { anchor, prevIndex, nextIndex, prevHandleIndex, nextHandleIndex } =
        resolved;
    if (prevHandleIndex === null && nextHandleIndex === null) return false;
    if (prevHandleIndex !== null && nextHandleIndex !== null) {
        const prevHandle = contour.nodes[prevHandleIndex];
        const nextHandle = contour.nodes[nextHandleIndex];
        const handleVectorInX = anchor.x - prevHandle.x;
        const handleVectorInY = anchor.y - prevHandle.y;
        const handleVectorOutX = anchor.x - nextHandle.x;
        const handleVectorOutY = anchor.y - nextHandle.y;
        alignHandleAlongDirection(
            anchor,
            prevHandle,
            handleVectorOutX - handleVectorInX,
            handleVectorOutY - handleVectorInY
        );
        alignHandleAlongDirection(
            anchor,
            nextHandle,
            handleVectorInX - handleVectorOutX,
            handleVectorInY - handleVectorOutY
        );
        return true;
    }
    if (prevHandleIndex !== null && nextIndex !== null) {
        const prevHandle = contour.nodes[prevHandleIndex];
        const nextReference = contour.nodes[nextIndex];
        alignHandleAlongDirection(
            anchor,
            prevHandle,
            anchor.x - nextReference.x,
            anchor.y - nextReference.y
        );
        return true;
    }
    if (nextHandleIndex !== null && prevIndex !== null) {
        const nextHandle = contour.nodes[nextHandleIndex];
        const prevReference = contour.nodes[prevIndex];
        alignHandleAlongDirection(
            anchor,
            nextHandle,
            anchor.x - prevReference.x,
            anchor.y - prevReference.y
        );
        return true;
    }
    return false;
}

export function createAffineScaleAboutPoint(
    anchorX: number,
    anchorY: number,
    scaleX: number,
    scaleY: number,
    translateX: number = 0,
    translateY: number = 0
): Transform {
    return [
        scaleX,
        0,
        0,
        scaleY,
        anchorX - scaleX * anchorX + translateX,
        anchorY - scaleY * anchorY + translateY
    ];
}

export function getAxisAlignedHandleDirection(
    anchor: Babelfont.Node,
    handle: Babelfont.Node
): { directionX: number; directionY: number } | null {
    const deltaX = handle.x - anchor.x;
    const deltaY = handle.y - anchor.y;
    if (deltaX !== 0 && deltaY === 0)
        return { directionX: deltaX < 0 ? -1 : 1, directionY: 0 };
    if (deltaY !== 0 && deltaX === 0)
        return { directionX: 0, directionY: deltaY < 0 ? -1 : 1 };
    return null;
}

export const TOGGLE_SMOOTH_AXIS_SNAP_MAX_ANGLE_RADIANS = (10 * Math.PI) / 180;

export function getAngleBetweenVectors(
    leftX: number,
    leftY: number,
    rightX: number,
    rightY: number
): number | null {
    const leftLength = Math.hypot(leftX, leftY);
    const rightLength = Math.hypot(rightX, rightY);
    if (!leftLength || !rightLength) return null;
    const cosine = Math.max(
        -1,
        Math.min(
            1,
            (leftX * rightX + leftY * rightY) / (leftLength * rightLength)
        )
    );
    return Math.acos(cosine);
}

export function getNearestAxisDirectionWithinThreshold(
    directionX: number,
    directionY: number,
    thresholdRadians: number
): { directionX: number; directionY: number } | null {
    const length = Math.hypot(directionX, directionY);
    if (!length) return null;
    const absoluteX = Math.abs(directionX);
    const absoluteY = Math.abs(directionY);
    const angleToHorizontal = Math.atan2(absoluteY, absoluteX || 0);
    const angleToVertical = Math.atan2(absoluteX, absoluteY || 0);
    if (
        angleToHorizontal <= thresholdRadians &&
        angleToHorizontal <= angleToVertical
    ) {
        return {
            directionX: directionX < 0 ? -1 : 1,
            directionY: 0
        };
    }
    if (angleToVertical <= thresholdRadians) {
        return {
            directionX: 0,
            directionY: directionY < 0 ? -1 : 1
        };
    }
    return null;
}

export function snapToggleSmoothedTripletToAxisWhenEligible(
    anchor: Babelfont.Node,
    prevHandle: Babelfont.Node,
    nextHandle: Babelfont.Node,
    originalIncomingX: number,
    originalIncomingY: number,
    originalOutgoingX: number,
    originalOutgoingY: number
): boolean {
    const originalDirectionMismatch = getAngleBetweenVectors(
        originalIncomingX,
        originalIncomingY,
        originalOutgoingX,
        originalOutgoingY
    );
    if (
        originalDirectionMismatch === null ||
        originalDirectionMismatch <= TOGGLE_SMOOTH_AXIS_SNAP_MAX_ANGLE_RADIANS
    )
        return false;
    const snappedAxisDirection = getNearestAxisDirectionWithinThreshold(
        nextHandle.x - anchor.x,
        nextHandle.y - anchor.y,
        TOGGLE_SMOOTH_AXIS_SNAP_MAX_ANGLE_RADIANS
    );
    if (!snappedAxisDirection) return false;
    alignHandleAlongDirection(
        anchor,
        prevHandle,
        -snappedAxisDirection.directionX,
        -snappedAxisDirection.directionY
    );
    alignHandleAlongDirection(
        anchor,
        nextHandle,
        snappedAxisDirection.directionX,
        snappedAxisDirection.directionY
    );
    return true;
}

export function realignSmoothHandlesForToggle(
    contour: EditableContour,
    anchorIndex: number
): boolean {
    const resolved = resolveSmoothAnchorHandles(contour, anchorIndex);
    if (!resolved) return false;
    const { anchor, prevHandleIndex, nextHandleIndex } = resolved;
    if (prevHandleIndex !== null && nextHandleIndex !== null) {
        const prevHandle = contour.nodes[prevHandleIndex];
        const nextHandle = contour.nodes[nextHandleIndex];
        const originalIncomingX = anchor.x - prevHandle.x;
        const originalIncomingY = anchor.y - prevHandle.y;
        const originalOutgoingX = nextHandle.x - anchor.x;
        const originalOutgoingY = nextHandle.y - anchor.y;
        const prevAxisDirection = getAxisAlignedHandleDirection(
            anchor,
            prevHandle
        );
        if (prevAxisDirection) {
            alignHandleAlongDirection(
                anchor,
                nextHandle,
                -prevAxisDirection.directionX,
                -prevAxisDirection.directionY
            );
            return true;
        }
        const nextAxisDirection = getAxisAlignedHandleDirection(
            anchor,
            nextHandle
        );
        if (nextAxisDirection) {
            alignHandleAlongDirection(
                anchor,
                prevHandle,
                -nextAxisDirection.directionX,
                -nextAxisDirection.directionY
            );
            return true;
        }
        const changed = realignSmoothHandles(contour, anchorIndex);
        if (!changed) return false;
        snapToggleSmoothedTripletToAxisWhenEligible(
            anchor,
            prevHandle,
            nextHandle,
            originalIncomingX,
            originalIncomingY,
            originalOutgoingX,
            originalOutgoingY
        );
        return true;
    }
    return realignSmoothHandles(contour, anchorIndex);
}

export function findSmoothHandleTriplet(
    contour: EditableContour,
    offcurveIndex: number,
    isAnchorMatch: (node: Babelfont.Node) => boolean
): {
    offcurve: Babelfont.Node;
    neighborIndex: number;
    neighborNode: Babelfont.Node;
    oppositeIndex: number;
    oppositeNode: Babelfont.Node;
} | null {
    const offcurve = contour.nodes[offcurveIndex];
    if (!isOffCurveNode(offcurve)) return null;
    for (const step of [1, -1] as const) {
        const neighborIndex = getNeighborNodeIndex(
            offcurveIndex,
            step,
            contour.nodes.length,
            contour.closed
        );
        if (neighborIndex === null) continue;
        const neighborNode = contour.nodes[neighborIndex];
        if (!isAnchorMatch(neighborNode) || !neighborNode.smooth) continue;
        const oppositeIndex = getNeighborNodeIndex(
            neighborIndex,
            step,
            contour.nodes.length,
            contour.closed
        );
        if (oppositeIndex === null || oppositeIndex === offcurveIndex) continue;
        return {
            offcurve,
            neighborIndex,
            neighborNode,
            oppositeIndex,
            oppositeNode: contour.nodes[oppositeIndex]
        };
    }
    return null;
}

export function realignOppositeSmoothHandle(
    contour: EditableContour,
    offcurveIndex: number
): boolean {
    const triplet = findSmoothHandleTriplet(
        contour,
        offcurveIndex,
        isOnCurveNode
    );
    if (!triplet) return false;
    const { offcurve, neighborNode, oppositeNode } = triplet;
    if (isOffCurveNode(oppositeNode)) {
        alignHandleAlongDirection(
            neighborNode,
            oppositeNode,
            neighborNode.x - offcurve.x,
            neighborNode.y - offcurve.y
        );
        return true;
    }
    alignHandleAlongDirection(
        neighborNode,
        offcurve,
        neighborNode.x - oppositeNode.x,
        neighborNode.y - oppositeNode.y
    );
    return true;
}

/** Lock a translation to horizontal or vertical, whichever is longer. */
export function constrainOffsetToAxis(
    deltaX: number,
    deltaY: number
): { x: number; y: number } {
    if (Math.abs(deltaX) >= Math.abs(deltaY))
        return { x: Math.round(deltaX), y: 0 };
    return { x: 0, y: Math.round(deltaY) };
}

export function snapSmoothHandlePairToAxis(
    anchor: Babelfont.Node,
    draggedHandle: Babelfont.Node,
    oppositeHandle: Babelfont.Node,
    pointerX: number,
    pointerY: number
): boolean {
    const deltaX = pointerX - anchor.x;
    const deltaY = pointerY - anchor.y;
    if (deltaX === 0 && deltaY === 0) return false;
    const constrained = constrainOffsetToAxis(deltaX, deltaY);
    draggedHandle.x = anchor.x + constrained.x;
    draggedHandle.y = anchor.y + constrained.y;
    alignHandleAlongDirection(
        anchor,
        oppositeHandle,
        -constrained.x,
        -constrained.y
    );
    return true;
}

export function snapSmoothHandleTripletToAxis(
    contour: EditableContour,
    offcurveIndex: number,
    pointerX: number,
    pointerY: number
): boolean {
    const triplet = findSmoothHandleTriplet(
        contour,
        offcurveIndex,
        isOnCurveNode
    );
    if (!triplet || !isOffCurveNode(triplet.oppositeNode)) return false;
    return snapSmoothHandlePairToAxis(
        triplet.neighborNode,
        triplet.offcurve,
        triplet.oppositeNode,
        pointerX,
        pointerY
    );
}

/**
 * Snap a dragged off-curve handle to horizontal or vertical relative to its
 * adjacent on-curve anchor. On a smooth curve–curve triplet, also aligns the
 * opposite handle to the same axis. On a smooth node adjacent to a straight
 * line, leaves the handle bound to the straight line.
 */
export function snapOffCurveHandleToAnchorAxis(
    contour: EditableContour,
    offcurveIndex: number,
    pointerX: number,
    pointerY: number
): boolean {
    const offcurve = contour.nodes[offcurveIndex];
    if (!isOffCurveNode(offcurve)) return false;
    const smoothTriplet = findSmoothHandleTriplet(
        contour,
        offcurveIndex,
        isOnCurveNode
    );
    if (smoothTriplet) {
        if (!isOffCurveNode(smoothTriplet.oppositeNode)) return false;
        return snapSmoothHandlePairToAxis(
            smoothTriplet.neighborNode,
            smoothTriplet.offcurve,
            smoothTriplet.oppositeNode,
            pointerX,
            pointerY
        );
    }
    const adjacent = getOffCurveAdjacentAnchor(contour, offcurveIndex);
    if (!adjacent) return false;
    const { anchor } = adjacent;
    const deltaX = pointerX - anchor.x;
    const deltaY = pointerY - anchor.y;
    if (deltaX === 0 && deltaY === 0) return false;
    const constrained = constrainOffsetToAxis(deltaX, deltaY);
    offcurve.x = anchor.x + constrained.x;
    offcurve.y = anchor.y + constrained.y;
    return true;
}

export function createContourLookup(
    shapes: Babelfont.Shape[] | undefined
): (contourIndex: number) => EditableContour | null {
    const contourCache = new Map<number, EditableContour | null>();
    return (contourIndex: number): EditableContour | null => {
        if (!contourCache.has(contourIndex)) {
            contourCache.set(
                contourIndex,
                getEditableContour(shapes?.[contourIndex])
            );
        }
        return contourCache.get(contourIndex) || null;
    };
}

export function projectAltDragDelta(
    node: Babelfont.Node,
    targetX: number,
    targetY: number,
    originX: number,
    originY: number,
    directionX: number,
    directionY: number,
    constrainWithAltModifier: boolean,
    allowPointerFallback: boolean,
    pointerX: number | undefined,
    pointerY: number | undefined,
    currentDelta: { deltaX: number; deltaY: number },
    clampNonNegative: boolean = false
): { deltaX: number; deltaY: number } {
    if (constrainWithAltModifier) {
        const directionLengthSquared =
            directionX * directionX + directionY * directionY;
        if (!directionLengthSquared) return { deltaX: 0, deltaY: 0 };
        let scale =
            ((targetX - originX) * directionX +
                (targetY - originY) * directionY) /
            directionLengthSquared;
        if (clampNonNegative && scale < 0) scale = 0;
        return {
            deltaX: originX + directionX * scale - node.x,
            deltaY: originY + directionY * scale - node.y
        };
    }
    if (
        allowPointerFallback &&
        pointerX !== undefined &&
        pointerY !== undefined &&
        currentDelta.deltaX === 0 &&
        currentDelta.deltaY === 0
    )
        return { deltaX: pointerX - node.x, deltaY: pointerY - node.y };
    return currentDelta;
}

/**
 * Compute balanced cubic Bézier handles `(handle1, handle2)` for a curve drawn
 * from `start` with an active `outgoingHandle` to a target endpoint `end`
 * (used both for live implied single-click preview and plain-click commit).
 *
 * - For axis-aligned outgoing handles aiming into a quarter-turn box, finds
 *   the orthogonal corner `Q` and places both handles at the same clamped
 *   tension ratio `k ∈ [0.48, 0.78]` so over-pulled handles self-balance.
 * - For general diagonal directions, applies exact quadratic-to-cubic degree
 *   elevation (`2/3` along each leg) with extreme over-pulls clamped.
 */
export function computeBalancedPenCurveHandles(
    start: { x: number; y: number },
    outgoingHandle: { x: number; y: number },
    end: { x: number; y: number }
): {
    handle1: { x: number; y: number };
    handle2: { x: number; y: number };
} {
    const outDx = outgoingHandle.x - start.x;
    const outDy = outgoingHandle.y - start.y;
    const outLen = Math.hypot(outDx, outDy);
    const chordDx = end.x - start.x;
    const chordDy = end.y - start.y;
    const chordLen = Math.hypot(chordDx, chordDy);

    if (outLen < 1e-4 || chordLen < 1e-4) {
        return {
            handle1: {
                x: Math.round(lerpPoint(start, end, 1 / 3).x),
                y: Math.round(lerpPoint(start, end, 1 / 3).y)
            },
            handle2: {
                x: Math.round(lerpPoint(start, end, 2 / 3).x),
                y: Math.round(lerpPoint(start, end, 2 / 3).y)
            }
        };
    }

    const forwardDot = chordDx * outDx + chordDy * outDy;
    const isNearlyHorizontal = Math.abs(outDy) <= Math.abs(outDx) * 0.08;
    const isNearlyVertical = Math.abs(outDx) <= Math.abs(outDy) * 0.08;

    if (
        forwardDot > 1e-4 &&
        ((isNearlyHorizontal && Math.abs(chordDy) > 1) ||
            (isNearlyVertical && Math.abs(chordDx) > 1))
    ) {
        const corner = isNearlyHorizontal
            ? { x: end.x, y: start.y }
            : { x: start.x, y: end.y };
        const leg1Len = Math.hypot(corner.x - start.x, corner.y - start.y);
        if (leg1Len > 1e-4) {
            const k = Math.max(0.48, Math.min(0.78, outLen / leg1Len));
            const h1 = lerpPoint(start, corner, k);
            const h2 = lerpPoint(end, corner, k);
            return {
                handle1: { x: Math.round(h1.x), y: Math.round(h1.y) },
                handle2: { x: Math.round(h2.x), y: Math.round(h2.y) }
            };
        }
    }

    // General diagonal / non-orthogonal case: clamp extreme beginner over-pulls
    // and degree-elevate the quadratic (start, Q, end) into a balanced cubic.
    const maxOutLen = Math.max(chordLen * 1.25, 1);
    const clampedScale = outLen > maxOutLen ? maxOutLen / outLen : 1;
    const quadControl = {
        x: start.x + outDx * clampedScale,
        y: start.y + outDy * clampedScale
    };
    const h1 = lerpPoint(start, quadControl, 2 / 3);
    const h2 = lerpPoint(end, quadControl, 2 / 3);
    return {
        handle1: { x: Math.round(h1.x), y: Math.round(h1.y) },
        handle2: { x: Math.round(h2.x), y: Math.round(h2.y) }
    };
}

/**
 * Resolve the handle-to-handle tangent line for a smooth on-curve point so
 * Alt/Option+drag can freeze its off-curve handles and slide only the anchor.
 */
export function resolveSmoothOnCurveAltLine(
    contour: EditableContour,
    nodeIndex: number
): {
    linePointX: number;
    linePointY: number;
    directionX: number;
    directionY: number;
} | null {
    const node = contour.nodes[nodeIndex];
    if (!node || !isOnCurveNode(node) || !node.smooth) return null;
    const { prevIndex, nextIndex } = getAdjacentNodeIndices(contour, nodeIndex);
    if (prevIndex === null || nextIndex === null) return null;
    const prevNode = contour.nodes[prevIndex];
    const nextNode = contour.nodes[nextIndex];
    if (!prevNode || !nextNode) return null;
    if (!isOffCurveNode(prevNode) && !isOffCurveNode(nextNode)) return null;
    const directionX = nextNode.x - prevNode.x;
    const directionY = nextNode.y - prevNode.y;
    if (directionX === 0 && directionY === 0) return null;
    return {
        linePointX: prevNode.x,
        linePointY: prevNode.y,
        directionX,
        directionY
    };
}

export interface AdjustedPrevCurvePreview {
    tipIndex: number;
    handle2Index: number;
    prevStart: { x: number; y: number };
    prevHandle1: { x: number; y: number };
    adjustedHandle2: { x: number; y: number };
}

/**
 * Compute how the incoming curve's second handle at an open contour's drawing
 * tip should smoothly align to a previewed straight continuation line.
 */
export function computePreviewAdjustedPrevCurveForLine(
    contour: EditableContour | null | undefined,
    edge: 'start' | 'end',
    tip: { x: number; y: number },
    nextPoint: { x: number; y: number },
    breakSmoothAtTip: boolean,
    maxCollinearAngleRad: number = ONE_SIDED_SMOOTH_MAX_ANGLE_ERROR_RADIANS
): AdjustedPrevCurvePreview | null {
    if (!contour || contour.closed || contour.nodes.length < 4) return null;
    const step = edge === 'start' ? 1 : -1;
    const tipIndex = getContourTipIndex(contour, edge);
    const h2Idx = tipIndex + step;
    const h1Idx = tipIndex + step * 2;
    const prevStartIdx = tipIndex + step * 3;
    const h2 = contour.nodes[h2Idx];
    const h1 = contour.nodes[h1Idx];
    const prevStart = contour.nodes[prevStartIdx];
    if (
        !h2 ||
        !h1 ||
        !prevStart ||
        !isOffCurveNode(h2) ||
        !isOffCurveNode(h1) ||
        !isOnCurveNode(prevStart)
    )
        return null;
    const hx = h2.x - tip.x;
    const hy = h2.y - tip.y;
    const handleLen = Math.hypot(hx, hy);
    const dirX = tip.x - nextPoint.x;
    const dirY = tip.y - nextPoint.y;
    const dirLen = Math.hypot(dirX, dirY);
    if (handleLen < 1e-4 || dirLen < 1e-4) return null;
    if (breakSmoothAtTip) {
        const cos = Math.max(
            -1,
            Math.min(1, (hx * dirX + hy * dirY) / (handleLen * dirLen))
        );
        if (Math.acos(cos) > maxCollinearAngleRad) return null;
    }
    return {
        tipIndex,
        handle2Index: h2Idx,
        prevStart: { x: prevStart.x, y: prevStart.y },
        prevHandle1: { x: h1.x, y: h1.y },
        adjustedHandle2: {
            x: Math.round(tip.x + (dirX / dirLen) * handleLen),
            y: Math.round(tip.y + (dirY / dirLen) * handleLen)
        }
    };
}

/**
 * Resolve balanced, smooth closing-curve handles when closing or connecting an
 * open contour onto `targetContour[targetNodeIndex]`.
 */
export function computeClosingCurveHandles(
    contour: EditableContour | null | undefined,
    edge: 'start' | 'end',
    segmentCount: number,
    outgoingHandle: { x: number; y: number } | null,
    targetContour: EditableContour | null | undefined,
    targetNodeIndex: number,
    targetEdge: 'start' | 'end'
): {
    handle1: { x: number; y: number };
    handle2: { x: number; y: number };
    end: { x: number; y: number };
} | null {
    if (!contour?.nodes.length || !targetContour?.nodes.length) return null;
    const tipIndex = getContourTipIndex(contour, edge);
    const tipNode = contour.nodes[tipIndex];
    const targetNode = targetContour.nodes[targetNodeIndex];
    if (!tipNode || !targetNode) return null;

    const targetNeighborIdx =
        targetEdge === 'start' ? targetNodeIndex + 1 : targetNodeIndex - 1;
    const targetNeighbor = targetContour.nodes[targetNeighborIdx] ?? null;
    const targetHasOutgoingCurve = Boolean(
        targetNeighbor && isOffCurveNode(targetNeighbor)
    );

    let effectiveOutgoing = outgoingHandle;
    if (!effectiveOutgoing) {
        const tipIncomingIdx = edge === 'start' ? tipIndex + 1 : tipIndex - 1;
        const tipIncoming = contour.nodes[tipIncomingIdx] ?? null;
        const tipHasIncomingCurve = Boolean(
            tipIncoming && isOffCurveNode(tipIncoming)
        );
        if (
            tipHasIncomingCurve &&
            tipIncoming &&
            (targetHasOutgoingCurve || segmentCount === 1)
        ) {
            effectiveOutgoing = {
                x: 2 * tipNode.x - tipIncoming.x,
                y: 2 * tipNode.y - tipIncoming.y
            };
        }
    }
    if (!effectiveOutgoing) return null;

    const { handle1, handle2 } = computeBalancedPenCurveHandles(
        { x: tipNode.x, y: tipNode.y },
        effectiveOutgoing,
        { x: targetNode.x, y: targetNode.y }
    );
    if (targetNeighbor) {
        const h2Len = Math.hypot(
            handle2.x - targetNode.x,
            handle2.y - targetNode.y
        );
        const dirX = targetNode.x - targetNeighbor.x;
        const dirY = targetNode.y - targetNeighbor.y;
        const dirLen = Math.hypot(dirX, dirY);
        if (h2Len > 1e-4 && dirLen > 1e-4) {
            handle2.x = Math.round(targetNode.x + (dirX / dirLen) * h2Len);
            handle2.y = Math.round(targetNode.y + (dirY / dirLen) * h2Len);
        }
    }
    return {
        handle1,
        handle2,
        end: { x: targetNode.x, y: targetNode.y }
    };
}

export interface ProportionalNudgeDragEntry {
    contourIndex: number;
    nodeIndex: number;
    startPos: { x: number; y: number; smooth: boolean };
    prevSeg: PenNudgeSegmentSnapshot | null;
    nextSeg: PenNudgeSegmentSnapshot | null;
    rigidHandles: Array<{ nodeIndex: number; x: number; y: number }>;
}

export interface ProportionalNudgeDragPlan {
    totalDeltaX: number;
    totalDeltaY: number;
    entries: ProportionalNudgeDragEntry[];
}

/**
 * Snapshot curve segments adjacent to selected on-curve points so
 * Cmd/Ctrl+Alt/Option+drag can nudge them proportionally without distortion.
 */
export function captureProportionalNudgePlan(
    shapes: Babelfont.Shape[] | undefined,
    points: ReadonlyArray<{ contourIndex: number; nodeIndex: number }>
): ProportionalNudgeDragPlan | null {
    if (!shapes?.length || !points.length) return null;
    const getContourData = createContourLookup(shapes);
    const selectedOnCurveKeys = new Set<string>();
    const onCurvePoints: Array<{ contourIndex: number; nodeIndex: number }> =
        [];
    for (const pt of points) {
        const contour = getContourData(pt.contourIndex);
        const node = contour?.nodes?.[pt.nodeIndex];
        if (!contour || !node || !isOnCurveNode(node)) continue;
        const key = `${pt.contourIndex}:${pt.nodeIndex}`;
        if (selectedOnCurveKeys.has(key)) continue;
        selectedOnCurveKeys.add(key);
        onCurvePoints.push({ ...pt });
    }
    if (onCurvePoints.length === 0) return null;
    let hasAnyCurveSegment = false;
    const entries: ProportionalNudgeDragEntry[] = [];
    for (const pt of onCurvePoints) {
        const contour = getContourData(pt.contourIndex)!;
        const node = contour.nodes[pt.nodeIndex];
        const rigidHandles: Array<{ nodeIndex: number; x: number; y: number }> =
            [];
        const classifySide = (
            direction: -1 | 1
        ): PenNudgeSegmentSnapshot | null => {
            const raw = captureAdjacentCurveNudgeSegment(
                contour.nodes,
                contour.closed,
                pt.nodeIndex,
                direction
            );
            if (!raw) return null;
            if (
                selectedOnCurveKeys.has(`${pt.contourIndex}:${raw.anchorIndex}`)
            ) {
                rigidHandles.push({
                    nodeIndex: raw.nearIndex,
                    x: raw.nearStart.x,
                    y: raw.nearStart.y
                });
                return null;
            }
            hasAnyCurveSegment = true;
            return raw;
        };
        entries.push({
            contourIndex: pt.contourIndex,
            nodeIndex: pt.nodeIndex,
            startPos: {
                x: node.x,
                y: node.y,
                smooth: Boolean(node.smooth)
            },
            prevSeg: classifySide(-1),
            nextSeg: classifySide(1),
            rigidHandles
        });
    }
    if (!hasAnyCurveSegment) return null;
    return { totalDeltaX: 0, totalDeltaY: 0, entries };
}

/**
 * Apply an incremental proportional curve nudge delta to the contour nodes.
 */
export function applyProportionalNudgePlan(
    shapes: Babelfont.Shape[] | undefined,
    plan: ProportionalNudgeDragPlan,
    deltaX: number,
    deltaY: number
): void {
    if (!shapes?.length || (deltaX === 0 && deltaY === 0)) return;
    plan.totalDeltaX += deltaX;
    plan.totalDeltaY += deltaY;
    const getContourData = createContourLookup(shapes);
    for (const entry of plan.entries) {
        const contour = getContourData(entry.contourIndex);
        if (!contour) continue;
        const node = contour.nodes[entry.nodeIndex];
        if (node) {
            node.x = entry.startPos.x + plan.totalDeltaX;
            node.y = entry.startPos.y + plan.totalDeltaY;
        }
        applyInterpolatedNudgeSegment(
            contour.nodes,
            entry.prevSeg,
            entry.startPos,
            plan.totalDeltaX,
            plan.totalDeltaY
        );
        applyInterpolatedNudgeSegment(
            contour.nodes,
            entry.nextSeg,
            entry.startPos,
            plan.totalDeltaX,
            plan.totalDeltaY
        );
        for (const rigid of entry.rigidHandles) {
            const handle = contour.nodes[rigid.nodeIndex];
            if (handle) {
                handle.x = rigid.x + plan.totalDeltaX;
                handle.y = rigid.y + plan.totalDeltaY;
            }
        }
    }
}
