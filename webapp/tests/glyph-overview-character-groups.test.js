const {
    buildLinesModeGroupSeparators,
    buildLinesModeGroupShapes,
    characterBaseName,
    computeCharacterGroupRuns,
    computeCharacterGroupTileInset,
    computeLinesModeTileEdges,
    computeLinesModeTileInsets,
    drawCharacterGroupSeparators,
    drawCharacterGroupShape,
    findCharacterGroupRunAtIndex,
    findCharacterGroupRunsInRange
} = require('../js/glyph-overview-character-groups');
const { isScreenshotMode } = require('../js/type-guards');

describe('glyph-overview-character-groups', () => {
    test('extracts base character names and keeps dot-prefixed glyphs intact', () => {
        expect(characterBaseName('reh-ar')).toBe('reh-ar');
        expect(characterBaseName('reh-ar.fina')).toBe('reh-ar');
        expect(characterBaseName('behDotless-ar.medi.high')).toBe(
            'behDotless-ar'
        );
        expect(characterBaseName('a.ss01')).toBe('a');
        expect(characterBaseName('.notdef')).toBe('.notdef');
        expect(characterBaseName('.null')).toBe('.null');
    });

    test('groups contiguous runs of 2+ glyphs with the same base character', () => {
        const glyphs = [
            '.notdef',
            '.null',
            'hamza-ar',
            'dal-ar',
            'dal-ar.fina',
            'reh-ar',
            'reh-ar.fina',
            'seen-ar',
            'seen-ar.fina',
            'seen-ar.medi',
            'seen-ar.init',
            'kaf-ar.medi',
            'kaf-ar.init',
            'space'
        ];
        expect(computeCharacterGroupRuns(glyphs)).toEqual([
            { baseName: 'dal-ar', startIndex: 3, endIndex: 4, groupIndex: 0 },
            { baseName: 'reh-ar', startIndex: 5, endIndex: 6, groupIndex: 1 },
            { baseName: 'seen-ar', startIndex: 7, endIndex: 10, groupIndex: 2 },
            { baseName: 'kaf-ar', startIndex: 11, endIndex: 12, groupIndex: 3 }
        ]);
    });

    test('binary-searches intersecting runs and single-index membership', () => {
        const runs = [
            { baseName: 'alef-ar', startIndex: 1, endIndex: 4 },
            { baseName: 'reh-ar', startIndex: 8, endIndex: 9 },
            { baseName: 'seen-ar', startIndex: 12, endIndex: 15 }
        ];
        expect(findCharacterGroupRunsInRange(runs, 3, 10)).toEqual([
            runs[0],
            runs[1]
        ]);
        expect(findCharacterGroupRunsInRange(runs, 5, 7)).toEqual([]);
        expect(findCharacterGroupRunAtIndex(runs, 0)).toBeNull();
        expect(findCharacterGroupRunAtIndex(runs, 8)).toEqual(runs[1]);
        expect(findCharacterGroupRunAtIndex(runs, 9)).toEqual(runs[1]);
        expect(findCharacterGroupRunAtIndex(runs, 10)).toBeNull();
    });

    const baseMetrics = {
        columns: 6,
        filledWidth: 50,
        tileHeight: 70,
        gap: 2,
        padding: 2,
        baseTop: 2,
        scrollTop: 0
    };

    test('builds one single rectangle polygon for a single-row run', () => {
        const shapes = buildLinesModeGroupShapes(
            { baseName: 'reh-ar', startIndex: 2, endIndex: 3 },
            baseMetrics
        );
        expect(shapes).toHaveLength(1);
        expect(shapes[0].kind).toBe('polygon');
        expect(shapes[0].points).toEqual([
            { x: 106.5, y: 2.5 },
            { x: 207.5, y: 2.5 },
            { x: 207.5, y: 71.5 },
            { x: 106.5, y: 71.5 }
        ]);
    });

    test('builds one unified orthogonal polygon when a wrapped run overlaps horizontally', () => {
        // 6-column grid: indices 2..9 -> row 0 cols 2..5, row 1 cols 0..3 (overlap cols 2..3)
        const shapes = buildLinesModeGroupShapes(
            { baseName: 'behDotless-ar', startIndex: 2, endIndex: 9 },
            baseMetrics
        );
        expect(shapes).toHaveLength(1);
        expect(shapes[0].kind).toBe('polygon');
        // 8 vertices forming a single connected stepped polygon
        expect(shapes[0].points).toHaveLength(8);
    });

    test('builds open-right and open-left continuation ribbons when a 2-row wrap has no horizontal overlap', () => {
        // 6-column grid: indices 4..7 -> row 0 cols 4..5, row 1 cols 0..1 (no overlap)
        const shapes = buildLinesModeGroupShapes(
            { baseName: 'seen-ar', startIndex: 4, endIndex: 7 },
            baseMetrics
        );
        expect(shapes).toHaveLength(2);
        expect(shapes[0]).toMatchObject({
            kind: 'ribbon',
            openLeft: false,
            openRight: true
        });
        expect(shapes[1]).toMatchObject({
            kind: 'ribbon',
            openLeft: true,
            openRight: false
        });
    });

    test('draws polygon and ribbon shapes onto a 2D canvas context', () => {
        const calls = [];
        const ctx = {
            beginPath: () => calls.push('beginPath'),
            moveTo: () => calls.push('moveTo'),
            lineTo: () => calls.push('lineTo'),
            arcTo: () => calls.push('arcTo'),
            closePath: () => calls.push('closePath'),
            fill: () => calls.push('fill'),
            stroke: () => calls.push('stroke'),
            fillStyle: '',
            strokeStyle: '',
            lineWidth: 0
        };
        const colors = {
            fill: 'rgba(84, 163, 220, 0.1)',
            border: 'rgba(84, 163, 220, 0.55)'
        };

        const polyShapes = buildLinesModeGroupShapes(
            { baseName: 'reh-ar', startIndex: 0, endIndex: 1 },
            baseMetrics
        );
        drawCharacterGroupShape(ctx, polyShapes[0], colors);
        expect(calls).toContain('fill');
        expect(calls).toContain('stroke');
        expect(ctx.fillStyle).toBe(colors.fill);
        expect(ctx.strokeStyle).toBe(colors.border);
        expect(ctx.lineWidth).toBe(1);

        calls.length = 0;
        const ribbonShapes = buildLinesModeGroupShapes(
            { baseName: 'seen-ar', startIndex: 4, endIndex: 7 },
            baseMetrics
        );
        drawCharacterGroupShape(ctx, ribbonShapes[0], colors);
        drawCharacterGroupShape(ctx, ribbonShapes[1], colors);
        expect(calls.filter((c) => c === 'fill')).toHaveLength(2);
        expect(calls.filter((c) => c === 'stroke')).toHaveLength(2);
    });

    test('computes inset proportional to tile size', () => {
        expect(computeCharacterGroupTileInset(25, 42)).toBe(1);
        expect(computeCharacterGroupTileInset(40, 60)).toBe(2);
        expect(computeCharacterGroupTileInset(60, 84)).toBe(3);
    });

    test('applies outer-only insets so inner gaps stay equal to standalone tile gaps', () => {
        // 4-tile single-row cluster (e.g. seen-ar + .fina + .medi + .init)
        const fourRun = { baseName: 'seen-ar', startIndex: 2, endIndex: 5 };
        expect(computeLinesModeTileInsets(fourRun, 2, 8, 3)).toEqual({
            top: 3,
            right: 0,
            bottom: 3,
            left: 3
        });
        expect(computeLinesModeTileInsets(fourRun, 3, 8, 3)).toEqual({
            top: 3,
            right: 0,
            bottom: 3,
            left: 0
        });
        expect(computeLinesModeTileInsets(fourRun, 4, 8, 3)).toEqual({
            top: 3,
            right: 0,
            bottom: 3,
            left: 0
        });
        expect(computeLinesModeTileInsets(fourRun, 5, 8, 3)).toEqual({
            top: 3,
            right: 3,
            bottom: 3,
            left: 0
        });

        // 2-row non-overlapping ribbon wrap (cols 4..5 on row 0, cols 0..1 on row 1)
        const ribbonRun = { baseName: 'beh-ar', startIndex: 4, endIndex: 7 };
        expect(computeLinesModeTileEdges(ribbonRun, 5, 6)).toEqual({
            top: true,
            right: false, // open ribbon right edge
            bottom: true,
            left: false
        });
        expect(computeLinesModeTileEdges(ribbonRun, 6, 6)).toEqual({
            top: true,
            right: false,
            bottom: true,
            left: false // open ribbon left edge
        });

        // 2-row overlapping polygon (cols 2..5 on row 0, cols 0..3 on row 1)
        const overlapRun = { baseName: 'beh-ar', startIndex: 2, endIndex: 9 };
        // Index 2 (row 0 col 2) has index 8 (row 1 col 2) directly below it -> bottom is inner
        expect(computeLinesModeTileEdges(overlapRun, 2, 6)).toEqual({
            top: true,
            right: false,
            bottom: false,
            left: true
        });
        // Index 8 (row 1 col 2) has index 2 directly above it -> top is inner
        expect(computeLinesModeTileEdges(overlapRun, 8, 6)).toEqual({
            top: false,
            right: false,
            bottom: true,
            left: false
        });
    });

    test('builds single-line separators between adjacent cluster glyphs', () => {
        // 3-tile single-row cluster -> 2 vertical separators
        const singleRowLines = buildLinesModeGroupSeparators(
            { baseName: 'seen-ar', startIndex: 1, endIndex: 3 },
            baseMetrics
        );
        expect(singleRowLines).toHaveLength(2);
        expect(singleRowLines[0].x1).toBe(singleRowLines[0].x2);
        expect(singleRowLines[1].x1).toBe(singleRowLines[1].x2);

        // 2-row overlapping cluster (cols 2..5 on row 0, cols 0..3 on row 1)
        // -> 3 vertical on row 0, 3 vertical on row 1, plus 2 horizontal between cols 2..3
        const overlapLines = buildLinesModeGroupSeparators(
            { baseName: 'beh-ar', startIndex: 2, endIndex: 9 },
            baseMetrics
        );
        const vertical = overlapLines.filter((l) => l.x1 === l.x2);
        const horizontal = overlapLines.filter((l) => l.y1 === l.y2);
        expect(vertical).toHaveLength(6);
        expect(horizontal).toHaveLength(2);

        let stroked = 0;
        const ctx = {
            beginPath: () => {},
            moveTo: () => {},
            lineTo: () => {},
            stroke: () => {
                stroked += 1;
            },
            strokeStyle: '',
            lineWidth: 0
        };
        drawCharacterGroupSeparators(
            ctx,
            singleRowLines,
            'rgba(45, 130, 195, 0.28)'
        );
        expect(stroked).toBe(1);
        expect(ctx.lineWidth).toBe(1);
    });

    test('recognizes ?screenshot=1 URL flag for clean screenshots', () => {
        const originalHref = window.location.href;
        window.history.replaceState(
            {},
            '',
            '/index.html?file=memory://Fustat.glyphs'
        );
        expect(isScreenshotMode()).toBe(false);
        window.history.replaceState(
            {},
            '',
            '/index.html?file=memory://Fustat.glyphs&screenshot=1'
        );
        expect(isScreenshotMode()).toBe(true);
        window.history.replaceState({}, '', '/index.html?screenshot=0');
        expect(isScreenshotMode()).toBe(false);
        window.history.replaceState({}, '', originalHref);
    });
});
