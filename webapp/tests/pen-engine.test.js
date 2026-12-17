const {
    PEN_DATA_KEY,
    GLYPHS_ATTR_KEY,
    toPlistSafePathPenData,
    readPathPenData,
    writePathPenDataToFormatSpecific,
    inferDefaultPenWidth,
    seedPenPointsForSkeleton,
    findNearestSkeletonPoint,
    computeOuterHandleDrag,
    computeCenterTripletShift,
    computePenThicknessAdjust,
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
                t: 0.75,
                leftWidth: 30,
                rightWidth: 30,
                angleDeg: 10,
                lastPos: [0, 375]
            }
        ];
        const splitNodes = [
            { x: 0, y: 0, nodetype: 'Move' },
            { x: 0, y: 250, nodetype: 'Line' },
            { x: 0, y: 500, nodetype: 'Line' }
        ];
        const remapped = remapPenPointsToSkeleton(oldPts, splitNodes, false);
        expect(remapped[0].segmentIndex).toBe(1);
        expect(remapped[0].t).toBeCloseTo(0.5, 3);
    });

    test('findNearestSkeletonPoint snaps softly to bare skeleton nodes', () => {
        const nodes = [
            { x: 0, y: 0, nodetype: 'Move' },
            { x: 0, y: 500, nodetype: 'Line' }
        ];
        const hit = findNearestSkeletonPoint(nodes, false, 3, 497, 10);
        expect(hit.segmentIndex).toBe(0);
        expect(hit.t).toBe(1);
        expect(hit.snappedNodeIndex).toBe(1);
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
    });
});
