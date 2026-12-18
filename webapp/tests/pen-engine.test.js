const {
    PEN_DATA_KEY,
    GLYPHS_ATTR_KEY,
    MAX_PEN_ANGLE_DEG,
    snapPenTension,
    estimateLocalInnerFoldLimit,
    toPlistSafePathPenData,
    readPathPenData,
    writePathPenDataToFormatSpecific,
    inferDefaultPenWidth,
    seedPenPointsForSkeleton,
    findNearestSkeletonNode,
    computeOuterHandleDrag,
    computeCenterTripletShift,
    computePenThicknessAdjust,
    computeInterpolatedNudgeHandles,
    remapPenPointsToSkeleton
} = require('../js/pen-engine');

describe('pen-engine (compile-filter architecture)', () => {
    test('inferDefaultPenWidth maps wght and scales with UPM', () => {
        const font1000 = {
            upm: 1000,
            axes: [{ id: 'a1', tag: 'wght', default: 400 }],
            stations: [
                { id: 'm-thin', location: { a1: 100 } },
                { id: 'm-reg', location: { a1: 400 } },
                { id: 'm-bold', location: { a1: 700 } }
            ]
        };
        expect(
            inferDefaultPenWidth(font1000, {
                master: { DefaultForMaster: 'm-thin' }
            })
        ).toBe(25);
        expect(
            inferDefaultPenWidth(font1000, {
                master: { DefaultForMaster: 'm-reg' }
            })
        ).toBe(85);
        expect(
            inferDefaultPenWidth(font1000, {
                master: { DefaultForMaster: 'm-bold' }
            })
        ).toBe(155);

        const font2000 = { ...font1000, upm: 2000 };
        expect(
            inferDefaultPenWidth(font2000, {
                master: { DefaultForMaster: 'm-reg' }
            })
        ).toBe(170);

        expect(inferDefaultPenWidth({ upm: 1000, axes: [] }, null)).toBe(85);
    });

    test('seedPenPointsForSkeleton creates pen points on every skeleton node', () => {
        const openNodes = [
            { x: 0, y: 0, nodetype: 'Move' },
            { x: 0, y: 500, nodetype: 'Line' },
            { x: 300, y: 500, nodetype: 'Line' }
        ];
        const openPts = seedPenPointsForSkeleton(openNodes, false, 80);
        expect(openPts).toHaveLength(3);
        expect(openPts[0]).toMatchObject({
            segmentIndex: 0,
            t: 0,
            leftWidth: 40,
            rightWidth: 40,
            angleDeg: 0
        });
        expect(openPts[1]).toMatchObject({
            segmentIndex: 1,
            t: 0,
            leftWidth: 40,
            rightWidth: 40,
            angleDeg: 0
        });
        expect(openPts[2]).toMatchObject({
            segmentIndex: 1,
            t: 1,
            leftWidth: 40,
            rightWidth: 40,
            angleDeg: 0
        });

        const closedNodes = [
            { x: 0, y: 0, nodetype: 'Line' },
            { x: 0, y: 500, nodetype: 'Line' },
            { x: 300, y: 500, nodetype: 'Line' }
        ];
        const closedPts = seedPenPointsForSkeleton(closedNodes, true, 80);
        expect(closedPts).toHaveLength(3);
        expect(closedPts.map((p) => [p.segmentIndex, p.t])).toEqual([
            [0, 0],
            [1, 0],
            [2, 0]
        ]);
    });

    test('computeOuterHandleDrag pins opposite handle and moves skeleton center linearly', () => {
        const startHandle = {
            id: 'pp1',
            segmentIndex: 0,
            t: 0,
            cx: 100,
            cy: 200,
            lx: 60,
            ly: 200,
            rx: 140,
            ry: 200,
            leftWidth: 40,
            rightWidth: 40,
            angleDeg: 0,
            nx: -1,
            ny: 0,
            tx: 0,
            ty: 1
        };
        const resLocked = computeOuterHandleDrag(startHandle, 'left', 20, 200, {
            lockAngle: true,
            movesSkeletonCenter: true
        });
        expect(resLocked.angleDeg).toBeCloseTo(0, 4);
        expect(resLocked.leftWidth).toBeCloseTo(60, 4);
        expect(resLocked.rightWidth).toBeCloseTo(60, 4);
        expect(resLocked.centerDeltaX).toBeCloseTo(-20, 4);
        expect(
            startHandle.cx + resLocked.centerDeltaX + resLocked.rightWidth
        ).toBeCloseTo(140, 4);

        const shift = computeCenterTripletShift(startHandle, 90, 200);
        expect(shift.centerDeltaX).toBeCloseTo(-10, 4);
        expect(shift.leftWidth).toBeCloseTo(30, 4);
        expect(shift.rightWidth).toBeCloseTo(50, 4);
    });

    test('writePathPenDataToFormatSpecific round-trips through Glyphs path attr (plist-safe)', () => {
        const penData = {
            version: 1,
            defaultWidth: 85,
            segmentCount: 2,
            penPoints: [
                {
                    id: 'pp1',
                    segmentIndex: 0,
                    t: 0,
                    leftWidth: 42.5,
                    rightWidth: 42.5,
                    angleDeg: 0,
                    lastPos: [0, 0]
                }
            ]
        };
        const fs = writePathPenDataToFormatSpecific({}, penData);
        expect(fs[PEN_DATA_KEY]).toBeTruthy();
        expect(fs[GLYPHS_ATTR_KEY][PEN_DATA_KEY]).toEqual(
            toPlistSafePathPenData(penData)
        );

        // Simulate reload from .glyphs where ONLY com.schriftgestalt.Glyphs.attr survives
        const glyphsOnlyFs = { [GLYPHS_ATTR_KEY]: fs[GLYPHS_ATTR_KEY] };
        const loaded = readPathPenData(glyphsOnlyFs);
        expect(loaded).toEqual(penData);

        // Clearing removes both
        const cleared = writePathPenDataToFormatSpecific(fs, null);
        expect(readPathPenData(cleared)).toBeNull();
    });

    test('remapPenPointsToSkeleton preserves pen point positions after structural split', () => {
        const oldPts = [
            {
                id: 'p0',
                segmentIndex: 0,
                t: 1,
                leftWidth: 30,
                rightWidth: 30,
                angleDeg: 10,
                lastPos: [0, 500]
            }
        ];
        const splitNodes = [
            { x: 0, y: 0, nodetype: 'Move' },
            { x: 0, y: 250, nodetype: 'Line' },
            { x: 0, y: 500, nodetype: 'Line' }
        ];
        const remapped = remapPenPointsToSkeleton(oldPts, splitNodes, false);
        expect(remapped[0].segmentIndex).toBe(1);
        expect(remapped[0].t).toBe(1);
    });

    test('findNearestSkeletonNode matches only skeleton nodes and readPathPenData drops mid-segment points', () => {
        const nodes = [
            { x: 0, y: 0, nodetype: 'Move' },
            { x: 0, y: 500, nodetype: 'Line' }
        ];
        const hit = findNearestSkeletonNode(nodes, false, 3, 497, 10);
        expect(hit.segmentIndex).toBe(0);
        expect(hit.t).toBe(1);
        expect(hit.snappedNodeIndex).toBe(1);

        // Mid-segment cursor beyond node radius returns null (no free pen points)
        expect(findNearestSkeletonNode(nodes, false, 0, 250, 10)).toBeNull();

        // readPathPenData strips stray mid-segment points from legacy files
        const parsed = readPathPenData({
            [PEN_DATA_KEY]: {
                version: 1,
                defaultWidth: 80,
                penPoints: [
                    {
                        id: 'n0',
                        segmentIndex: 0,
                        t: 0,
                        leftWidth: 40,
                        rightWidth: 40,
                        angleDeg: 0
                    },
                    {
                        id: 'free',
                        segmentIndex: 0,
                        t: 0.4,
                        leftWidth: 50,
                        rightWidth: 50,
                        angleDeg: 10
                    },
                    {
                        id: 'n1',
                        segmentIndex: 0,
                        t: 1,
                        leftWidth: 40,
                        rightWidth: 40,
                        angleDeg: 0
                    }
                ]
            }
        });
        expect(parsed.penPoints.map((p) => p.id)).toEqual(['n0', 'n1']);
    });

    test('computePenThicknessAdjust adjusts X/Y width and angle around center', () => {
        // Vertical stem: horizontal pen normal (-1, 0), total width 80 (40+40)
        const vStem = {
            id: 'v',
            segmentIndex: 0,
            t: 0.5,
            cx: 100,
            cy: 200,
            lx: 60,
            ly: 200,
            rx: 140,
            ry: 200,
            leftWidth: 40,
            rightWidth: 40,
            angleDeg: 0,
            nx: -1,
            ny: 0,
            tx: 0,
            ty: 1
        };
        const vRight = computePenThicknessAdjust(vStem, 20, 50);
        expect(vRight.leftWidth + vRight.rightWidth).toBeCloseTo(100, 4);
        expect(vRight.leftWidth).toBeCloseTo(50, 4);
        expect(vRight.angleDeg).toBeCloseTo(0, 4);

        const vLeft = computePenThicknessAdjust(vStem, -30, 0);
        expect(vLeft.leftWidth + vLeft.rightWidth).toBeCloseTo(50, 4);

        // Horizontal bar: vertical pen normal (0, 1), asymmetric 30+50 = 80
        const hBar = {
            ...vStem,
            id: 'h',
            nx: 0,
            ny: 1,
            tx: 1,
            ty: 0,
            leftWidth: 30,
            rightWidth: 50
        };
        const hUp = computePenThicknessAdjust(hBar, 50, 20);
        expect(hUp.leftWidth + hUp.rightWidth).toBeCloseTo(100, 4);
        expect(hUp.leftWidth).toBeCloseTo(37.5, 4);
        expect(hUp.rightWidth).toBeCloseTo(62.5, 4);
        expect(hUp.angleDeg).toBeCloseTo(0, 4);

        // 45° diagonal handle: normal (0.7071, 0.7071), total width 100
        const invSqrt2 = Math.SQRT1_2;
        const diag = {
            ...vStem,
            id: 'd',
            nx: invSqrt2,
            ny: invSqrt2,
            tx: invSqrt2,
            ty: -invSqrt2,
            leftWidth: 50,
            rightWidth: 50
        };
        // Equal X and Y drag preserves angle and adds exact delta
        const diagUniform = computePenThicknessAdjust(diag, 20, 20);
        expect(diagUniform.leftWidth + diagUniform.rightWidth).toBeCloseTo(
            120,
            4
        );
        expect(diagUniform.angleDeg).toBeCloseTo(0, 4);

        // Pure X drag widens X component and rotates toward horizontal
        const diagX = computePenThicknessAdjust(diag, 40, 0);
        expect(diagX.leftWidth + diagX.rightWidth).toBeCloseTo(
            Math.hypot(140 * invSqrt2, 100 * invSqrt2),
            4
        );
        expect(diagX.angleDeg).toBeLessThan(-5);

        // Pure Y drag thickens Y component and rotates toward vertical
        const diagY = computePenThicknessAdjust(diag, 0, 40);
        expect(diagY.angleDeg).toBeGreaterThan(5);

        // Terminal lockAngle preserves angleDeg while still adjusting thickness
        const diagLocked = computePenThicknessAdjust(diag, 40, 0, {
            lockAngle: true
        });
        expect(diagLocked.leftWidth + diagLocked.rightWidth).toBeCloseTo(
            Math.hypot(140 * invSqrt2, 100 * invSqrt2),
            4
        );
        expect(diagLocked.angleDeg).toBe(diag.angleDeg);
    });

    test('fences and detents: 60° angle cap, tension 1.00 snap, 50/50 center detent, and inner fold radius', () => {
        expect(MAX_PEN_ANGLE_DEG).toBe(60);

        expect(snapPenTension(1.02)).toEqual({
            value: 1.0,
            snappedToDefault: true
        });
        expect(snapPenTension(1.35)).toEqual({
            value: 1.35,
            snappedToDefault: false
        });
        expect(snapPenTension(9.0)).toEqual({
            value: 2.5,
            snappedToDefault: false
        });

        const handle = {
            id: 'c',
            segmentIndex: 0,
            t: 0,
            cx: 100,
            cy: 100,
            lx: 50,
            ly: 100,
            rx: 150,
            ry: 100,
            leftWidth: 50,
            rightWidth: 50,
            angleDeg: 0,
            tensionIn: 1,
            tensionOut: 1,
            nx: -1,
            ny: 0,
            tx: 0,
            ty: 1
        };
        const nearCenter = computeCenterTripletShift(handle, 101.5, 100);
        expect(nearCenter.snappedCenter).toBe(true);
        expect(nearCenter.leftWidth).toBeCloseTo(50, 4);
        expect(nearCenter.rightWidth).toBeCloseTo(50, 4);

        const offCenter = computeCenterTripletShift(handle, 120, 100);
        expect(offCenter.snappedCenter).toBe(false);
        expect(offCenter.leftWidth).toBeCloseTo(70, 4);
        expect(offCenter.rightWidth).toBeCloseTo(30, 4);

        // Quarter circle of radius ~100 curving left (CCW)
        const k = 55.228;
        const arc = [
            { x: 100, y: 0, nodetype: 'Line' },
            { x: 100, y: k, nodetype: 'OffCurve' },
            { x: k, y: 100, nodetype: 'OffCurve' },
            { x: 0, y: 100, nodetype: 'Curve' }
        ];
        const fold = estimateLocalInnerFoldLimit(arc, false, 0, 0.5);
        expect(fold).not.toBeNull();
        expect(fold.side).toBe('left');
        expect(fold.radius).toBeGreaterThan(95);
        expect(fold.radius).toBeLessThan(105);
    });

    test('computeInterpolatedNudgeHandles scales adjacent handles proportionally while preserving axis and G1', () => {
        const seg = {
            anchor: { x: 100, y: 0, smooth: true },
            nearIndex: 2,
            nearStart: { x: 145, y: 100 },
            farIndex: 1,
            farStart: { x: 100, y: 55 }
        };
        const movingStart = { x: 200, y: 100, smooth: true };

        // Vertical move +20 scales vertical far handle 55 -> 66 and keeps near handle strictly horizontal
        const vMove = computeInterpolatedNudgeHandles(seg, movingStart, 0, 20);
        expect(vMove.near.x).toBeCloseTo(145, 4);
        expect(vMove.near.y).toBeCloseTo(120, 4);
        expect(vMove.far.x).toBeCloseTo(100, 4);
        expect(vMove.far.y).toBeCloseTo(66, 4);

        // Horizontal move +20 scales horizontal near handle 55 -> 66 (x = 220 - 66 = 154) and keeps far vertical
        const hMove = computeInterpolatedNudgeHandles(seg, movingStart, 20, 0);
        expect(hMove.near.x).toBeCloseTo(154, 4);
        expect(hMove.near.y).toBeCloseTo(100, 4);
        expect(hMove.far.x).toBeCloseTo(100, 4);
        expect(hMove.far.y).toBeCloseTo(55, 4);

        // Zero displacement returns exact original coordinates
        const zero = computeInterpolatedNudgeHandles(seg, movingStart, 0, 0);
        expect(zero.near).toEqual({ x: 145, y: 100 });
        expect(zero.far).toEqual({ x: 100, y: 55 });
    });
});
