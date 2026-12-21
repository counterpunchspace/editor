/**
 * Unit tests for pure contour/Bezier/smooth-handle geometry helpers extracted
 * from OutlineEditor into `contour-handle-geometry.ts` (PM-331).
 */

const {
    alignHandleAlongDirection,
    canOnCurvePointBeSmooth,
    canSlideSmoothOnCurveFromContour,
    computeBalancedPenCurveHandles,
    constrainOffsetToAxis,
    createAffineScaleAboutPoint,
    createContourLookup,
    findNearestCurveExtremum,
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
    snapOffCurveHandleToAnchorAxis,
    snapSmoothHandlePairToAxis,
    snapSmoothHandleTripletToAxis,
    splitPreviewSegment,
    TOGGLE_SMOOTH_AXIS_SNAP_MAX_ANGLE_RADIANS
} = require('../js/glyph-canvas/contour-handle-geometry');

describe('contour-handle-geometry (PM-331)', () => {
    test('getPathShapeData and getEditableContour unwrap Path/Contour/plain shapes', () => {
        const nodes = [
            { x: 0, y: 0, nodetype: 'Line' },
            { x: 100, y: 0, nodetype: 'Line' }
        ];
        expect(getPathShapeData({ Path: { nodes, closed: true } })).toEqual({
            nodes,
            closed: true
        });
        expect(getPathShapeData({ Contour: { nodes, closed: false } })).toEqual(
            { nodes, closed: false }
        );
        expect(getEditableContour({ Path: { nodes, closed: true } })).toEqual({
            nodes,
            closed: true
        });
        expect(getEditableContour({ reference: 'a' })).toBeNull();
    });

    test('splitPreviewSegment splits line and cubic segments cleanly', () => {
        const [leftLine, rightLine] = splitPreviewSegment(
            [
                { x: 0, y: 0 },
                { x: 100, y: 50 }
            ],
            0.5
        );
        expect(leftLine).toEqual([
            { x: 0, y: 0 },
            { x: 50, y: 25 }
        ]);
        expect(rightLine).toEqual([
            { x: 50, y: 25 },
            { x: 100, y: 50 }
        ]);

        const [leftCubic, rightCubic] = splitPreviewSegment(
            [
                { x: 0, y: 0 },
                { x: 0, y: 100 },
                { x: 100, y: 100 },
                { x: 100, y: 0 }
            ],
            0.5
        );
        expect(leftCubic).toHaveLength(4);
        expect(rightCubic).toHaveLength(4);
        expect(leftCubic[3].x).toBeCloseTo(50, 5);
        expect(rightCubic[0].x).toBeCloseTo(50, 5);
    });

    test('projectPointOntoLine clamps t to [0, 1] and handles degenerate zero-length segment', () => {
        const mid = projectPointOntoLine(
            { x: 50, y: 20 },
            { x: 0, y: 0 },
            { x: 100, y: 0 }
        );
        expect(mid).toEqual({ x: 50, y: 0, t: 0.5, distance: 20 });

        const clamped = projectPointOntoLine(
            { x: 150, y: 0 },
            { x: 0, y: 0 },
            { x: 100, y: 0 }
        );
        expect(clamped).toEqual({ x: 100, y: 0, t: 1, distance: 50 });

        const deg = projectPointOntoLine(
            { x: 3, y: 4 },
            { x: 0, y: 0 },
            { x: 0, y: 0 }
        );
        expect(deg).toEqual({ x: 0, y: 0, t: 0, distance: 5 });
    });

    test('getNeighborNodeIndex & getAdjacentNodeIndices wrap on closed contours and clamp on open contours', () => {
        expect(getNeighborNodeIndex(0, -1, 4, true)).toBe(3);
        expect(getNeighborNodeIndex(3, 1, 4, true)).toBe(0);
        expect(getNeighborNodeIndex(0, -1, 4, false)).toBeNull();
        expect(getNeighborNodeIndex(3, 1, 4, false)).toBeNull();
        expect(
            getAdjacentNodeIndices({ nodes: [{}, {}, {}], closed: true }, 0)
        ).toEqual({ prevIndex: 2, nextIndex: 1 });
    });

    test('smooth anchor predicates and handle alignment helpers preserve handle lengths', () => {
        const contour = {
            closed: true,
            nodes: [
                { x: 0, y: 0, nodetype: 'OffCurve' },
                { x: 50, y: 0, nodetype: 'OffCurve' },
                { x: 100, y: 0, nodetype: 'Curve', smooth: true },
                { x: 150, y: 30, nodetype: 'OffCurve' },
                { x: 200, y: 30, nodetype: 'OffCurve' },
                { x: 200, y: 100, nodetype: 'Curve' }
            ]
        };

        expect(canSlideSmoothOnCurveFromContour(contour, 2)).toBe(true);
        expect(canOnCurvePointBeSmooth(contour, 2)).toBe(true);
        expect(getSmoothAnchorConstraintDirection(contour, 2)).toEqual({
            directionX: 100,
            directionY: 30
        });

        const lenBefore = Math.hypot(
            contour.nodes[3].x - contour.nodes[2].x,
            contour.nodes[3].y - contour.nodes[2].y
        );
        expect(realignSmoothHandles(contour, 2)).toBe(true);
        const lenAfter = Math.hypot(
            contour.nodes[3].x - contour.nodes[2].x,
            contour.nodes[3].y - contour.nodes[2].y
        );
        expect(lenAfter).toBeCloseTo(lenBefore, 6);
    });

    test('realignSmoothHandlesForToggle snaps opposite handle to axis-aligned partner', () => {
        const contour = {
            closed: true,
            nodes: [
                { x: 50, y: 0, nodetype: 'OffCurve' },
                { x: 100, y: 0, nodetype: 'Curve', smooth: true },
                { x: 140, y: 30, nodetype: 'OffCurve' },
                { x: 200, y: 100, nodetype: 'Curve' }
            ]
        };
        expect(
            getAxisAlignedHandleDirection(contour.nodes[1], contour.nodes[0])
        ).toEqual({ directionX: -1, directionY: 0 });
        expect(realignSmoothHandlesForToggle(contour, 1)).toBe(true);
        expect(contour.nodes[2].x).toBeCloseTo(150, 6);
        expect(contour.nodes[2].y).toBeCloseTo(0, 6);
    });

    test('realignOppositeSmoothHandle and snapSmoothHandleTripletToAxis align smooth triplets', () => {
        const contour = {
            closed: true,
            nodes: [
                { x: 60, y: 0, nodetype: 'OffCurve' },
                { x: 100, y: 0, nodetype: 'Curve', smooth: true },
                { x: 140, y: 20, nodetype: 'OffCurve' },
                { x: 200, y: 100, nodetype: 'Curve' }
            ]
        };
        expect(findSmoothHandleTriplet(contour, 0, () => true)).not.toBeNull();
        expect(realignOppositeSmoothHandle(contour, 0)).toBe(true);
        expect(contour.nodes[2].y).toBeCloseTo(0, 6);

        expect(snapSmoothHandleTripletToAxis(contour, 0, 102, 50)).toBe(true);
        expect(contour.nodes[0]).toMatchObject({ x: 100, y: 50 });
        expect(contour.nodes[2].x).toBeCloseTo(100, 6);
        expect(contour.nodes[2].y).toBeLessThan(0);
    });

    test('projection, axis snapping, scale matrix, and contour lookup helpers', () => {
        expect(constrainOffsetToAxis(12.4, 3)).toEqual({ x: 12, y: 0 });
        expect(constrainOffsetToAxis(2, -19.6)).toEqual({ x: 0, y: -20 });
        expect(projectDeltaOntoDirection(10, 10, 1, 0)).toEqual({
            deltaX: 10,
            deltaY: 0
        });
        expect(createAffineScaleAboutPoint(100, 50, 2, 2, 5, -5)).toEqual([
            2, 0, 0, 2, -95, -55
        ]);
        expect(getAngleBetweenVectors(1, 0, 0, 1)).toBeCloseTo(Math.PI / 2, 6);
        expect(
            getNearestAxisDirectionWithinThreshold(
                100,
                5,
                TOGGLE_SMOOTH_AXIS_SNAP_MAX_ANGLE_RADIANS
            )
        ).toEqual({ directionX: 1, directionY: 0 });

        const node = { x: 10, y: 10, nodetype: 'Line' };
        moveNodeByDelta(node, 5, -3);
        expect(node).toMatchObject({ x: 15, y: 7 });

        const projected = projectAltDragDelta(
            node,
            25,
            27,
            15,
            7,
            1,
            0,
            true,
            false,
            undefined,
            undefined,
            { deltaX: 0, deltaY: 0 }
        );
        expect(projected).toEqual({ deltaX: 10, deltaY: 0 });

        const lookup = createContourLookup([
            { Path: { nodes: [node], closed: true } }
        ]);
        expect(lookup(0)).toBe(lookup(0));
        expect(lookup(1)).toBeNull();

        const sharpContour = {
            closed: true,
            nodes: [
                { x: 0, y: 0, nodetype: 'Curve', smooth: false },
                { x: 40, y: 0, nodetype: 'OffCurve' },
                { x: 80, y: 40, nodetype: 'OffCurve' },
                { x: 80, y: 80, nodetype: 'Curve', smooth: false }
            ]
        };
        expect(getOffCurveDragConstraintReference(sharpContour, 1)).toEqual({
            anchorX: 0,
            anchorY: 0,
            directionX: 40,
            directionY: 0,
            anchorIsSmooth: false
        });
        expect(getAltAnchorMoveDelta(sharpContour, 0, 12, 34)).toEqual({
            deltaX: 12,
            deltaY: 34
        });
        alignHandleAlongDirection(
            { x: 0, y: 0, nodetype: 'Curve' },
            node,
            0,
            1
        );
        expect(node.x).toBeCloseTo(0, 6);
    });

    test('getOffCurveDragConstraintReference supports smooth anchors and zero-length smooth handles', () => {
        const smoothContour = {
            closed: true,
            nodes: [
                { x: 60, y: 40, nodetype: 'OffCurve' },
                { x: 100, y: 60, nodetype: 'Curve', smooth: true },
                { x: 140, y: 80, nodetype: 'OffCurve' },
                { x: 180, y: 100, nodetype: 'OffCurve' },
                { x: 200, y: 100, nodetype: 'Curve' }
            ]
        };
        expect(getOffCurveDragConstraintReference(smoothContour, 2)).toEqual({
            anchorX: 100,
            anchorY: 60,
            directionX: 40,
            directionY: 20,
            anchorIsSmooth: true
        });

        // Collapsed (zero-length) handle on a smooth anchor recovers direction
        // from the opposite handle across the smooth anchor.
        smoothContour.nodes[2].x = 100;
        smoothContour.nodes[2].y = 60;
        expect(getOffCurveDragConstraintReference(smoothContour, 2)).toEqual({
            anchorX: 100,
            anchorY: 60,
            directionX: 40,
            directionY: 20,
            anchorIsSmooth: true
        });
    });

    test('projectAltDragDelta clamps to anchor when clampNonNegative is true', () => {
        const handle = { x: 140, y: 60, nodetype: 'OffCurve' };
        const clamped = projectAltDragDelta(
            handle,
            50,
            90,
            100,
            60,
            40,
            0,
            true,
            false,
            undefined,
            undefined,
            { deltaX: 0, deltaY: 0 },
            true
        );
        expect(handle.x + clamped.deltaX).toBeCloseTo(100, 6);
        expect(handle.y + clamped.deltaY).toBeCloseTo(60, 6);
    });

    test('snapOffCurveHandleToAnchorAxis snaps smooth triplets and corner handles, skips straight-line smooth', () => {
        const cornerContour = {
            closed: false,
            nodes: [
                { x: 100, y: 100, nodetype: 'Move', smooth: false },
                { x: 130, y: 120, nodetype: 'OffCurve' },
                { x: 180, y: 120, nodetype: 'OffCurve' },
                { x: 200, y: 100, nodetype: 'Curve', smooth: false }
            ]
        };
        expect(snapOffCurveHandleToAnchorAxis(cornerContour, 1, 160, 115)).toBe(
            true
        );
        expect(cornerContour.nodes[1]).toMatchObject({ x: 160, y: 100 });
        expect(snapOffCurveHandleToAnchorAxis(cornerContour, 1, 110, 170)).toBe(
            true
        );
        expect(cornerContour.nodes[1]).toMatchObject({ x: 100, y: 170 });

        const lineSmoothContour = {
            closed: false,
            nodes: [
                { x: 0, y: 0, nodetype: 'Move', smooth: false },
                { x: 60, y: 60, nodetype: 'Line', smooth: true },
                { x: 90, y: 90, nodetype: 'OffCurve' },
                { x: 120, y: 90, nodetype: 'OffCurve' },
                { x: 150, y: 60, nodetype: 'Curve', smooth: false }
            ]
        };
        expect(
            snapOffCurveHandleToAnchorAxis(lineSmoothContour, 2, 120, 60)
        ).toBe(false);
        expect(lineSmoothContour.nodes[2]).toMatchObject({ x: 90, y: 90 });
    });

    test('computeBalancedPenCurveHandles balances quarter-turns, clamps over-pulls, and degree-elevates diagonals', () => {
        // Vertical outgoing handle (60% of 100u leg) to horizontal extremum
        const q = computeBalancedPenCurveHandles(
            { x: 0, y: 0 },
            { x: 0, y: 60 },
            { x: 100, y: 100 }
        );
        expect(q.handle1).toEqual({ x: 0, y: 60 });
        expect(q.handle2).toEqual({ x: 40, y: 100 });

        // Beginner over-pull (200u past 100u corner) clamps to 0.78 tension on both legs
        const over = computeBalancedPenCurveHandles(
            { x: 0, y: 0 },
            { x: 0, y: 200 },
            { x: 100, y: 100 }
        );
        expect(over.handle1).toEqual({ x: 0, y: 78 });
        expect(over.handle2).toEqual({ x: 22, y: 100 });

        // Diagonal handle degree-elevates at 2/3 along each leg
        const diag = computeBalancedPenCurveHandles(
            { x: 0, y: 0 },
            { x: 60, y: 90 },
            { x: 180, y: 30 }
        );
        expect(diag.handle1).toEqual({ x: 40, y: 60 });
        expect(diag.handle2).toEqual({ x: 100, y: 70 });
    });

    test('findNearestCurveExtremum finds closest interior extremum and returns null when none exist', () => {
        // Symmetric arch from (0,0) to (100,0) with top y-extremum at t = 0.5, (50, 75)
        const arch = [
            { x: 0, y: 0 },
            { x: 0, y: 100 },
            { x: 100, y: 100 },
            { x: 100, y: 0 }
        ];
        const ext = findNearestCurveExtremum(arch, 0.2);
        expect(ext).not.toBeNull();
        expect(ext.t).toBeCloseTo(0.5, 4);
        expect(ext.x).toBeCloseTo(50, 4);
        expect(ext.y).toBeCloseTo(75, 4);

        // Monotonic quarter-turn from (0,0) to (100,100) has no interior extrema
        const monotonic = [
            { x: 0, y: 0 },
            { x: 0, y: 60 },
            { x: 40, y: 100 },
            { x: 100, y: 100 }
        ];
        expect(findNearestCurveExtremum(monotonic, 0.5)).toBeNull();
    });
});
