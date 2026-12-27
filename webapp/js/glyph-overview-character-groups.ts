// Character-group highlights for the Glyph Overview.
// Groups contiguous glyphs that share the same base character (e.g. reh-ar and
// reh-ar.fina) and draws one unified highlight around them, including across
// line wraps in Normal mode and across occupied spans in Matrix mode.

export interface CharacterGroupRun {
    baseName: string;
    startIndex: number;
    endIndex: number;
    groupIndex: number;
}

export interface CharacterGroupRowSpan {
    left: number;
    right: number;
    top: number;
    bottom: number;
}

export interface CharacterGroupPoint {
    x: number;
    y: number;
}

export type CharacterGroupShape =
    | {
          kind: 'polygon';
          points: CharacterGroupPoint[];
      }
    | {
          kind: 'ribbon';
          rect: CharacterGroupRowSpan;
          openLeft: boolean;
          openRight: boolean;
      };

export interface CharacterGroupColors {
    fill: string;
    border: string;
    separator?: string;
}

export interface CharacterGroupSeparatorLine {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
}

export interface LinesModeGridMetrics {
    columns: number;
    filledWidth: number;
    tileHeight: number;
    gap: number;
    padding: number;
    baseTop: number;
    scrollTop: number;
}

export interface CharacterGroupTileInsets {
    top: number;
    right: number;
    bottom: number;
    left: number;
}

export interface CharacterGroupTileEdges {
    top: boolean;
    right: boolean;
    bottom: boolean;
    left: boolean;
}

/**
 * Return the pixel inset applied to outer perimeter edges of tiles inside a
 * character-group cluster (leaving a 2px breathing gap from the 1px perimeter
 * at normal tile sizes, matching the 2px gap between standalone tiles).
 */
export function computeCharacterGroupTileInset(
    tileWidth: number,
    tileHeight: number
): number {
    const minSide = Math.min(tileWidth, tileHeight);
    if (minSide < 30) return 1;
    if (minSide < 46) return 2;
    return 3;
}

/**
 * Determine which sides of a tile at `index` sit on a closed outer perimeter
 * edge of its Normal-mode character-group run (inner sides keep the standard
 * 2px grid gap with 0px extra inset).
 */
export function computeLinesModeTileEdges(
    run: CharacterGroupRun,
    index: number,
    columns: number
): CharacterGroupTileEdges {
    const safeColumns = Math.max(1, columns);
    const startRow = Math.floor(run.startIndex / safeColumns);
    const endRow = Math.floor(run.endIndex / safeColumns);
    const row = Math.floor(index / safeColumns);
    const col = index - row * safeColumns;
    const isTwoRowNonOverlapping =
        endRow === startRow + 1 &&
        run.startIndex % safeColumns > run.endIndex % safeColumns;

    const hasTopNeighbor = index - safeColumns >= run.startIndex;
    const hasBottomNeighbor = index + safeColumns <= run.endIndex;

    const isOpenRightRibbonEdge =
        isTwoRowNonOverlapping && row === startRow && col === safeColumns - 1;
    const isOpenLeftRibbonEdge =
        isTwoRowNonOverlapping && row === endRow && col === 0;

    const hasLeftNeighbor = col > 0 && index - 1 >= run.startIndex;
    const hasRightNeighbor = col < safeColumns - 1 && index + 1 <= run.endIndex;

    return {
        top: !hasTopNeighbor,
        bottom: !hasBottomNeighbor,
        left: !hasLeftNeighbor && !isOpenLeftRibbonEdge,
        right: !hasRightNeighbor && !isOpenRightRibbonEdge
    };
}

export function computeLinesModeTileInsets(
    run: CharacterGroupRun,
    index: number,
    columns: number,
    inset: number
): CharacterGroupTileInsets {
    const edges = computeLinesModeTileEdges(run, index, columns);
    return {
        top: edges.top ? inset : 0,
        right: edges.right ? inset : 0,
        bottom: edges.bottom ? inset : 0,
        left: edges.left ? inset : 0
    };
}

/**
 * Return the base character name of a glyph (the part before the first dot).
 * Dot-prefixed special glyphs such as `.notdef` keep their full name.
 */
export function characterBaseName(glyphName: string): string {
    if (glyphName.startsWith('.')) return glyphName;
    const dotIndex = glyphName.indexOf('.');
    return dotIndex <= 0 ? glyphName : glyphName.slice(0, dotIndex);
}

/**
 * Find all contiguous runs of 2+ glyphs sharing the same base character name.
 */
export function computeCharacterGroupRuns(
    glyphNames: ReadonlyArray<string>
): CharacterGroupRun[] {
    const runs: CharacterGroupRun[] = [];
    const total = glyphNames.length;
    let runStart = 0;
    while (runStart < total) {
        const baseName = characterBaseName(glyphNames[runStart]);
        let runEnd = runStart;
        while (
            runEnd + 1 < total &&
            characterBaseName(glyphNames[runEnd + 1]) === baseName
        ) {
            runEnd += 1;
        }
        if (runEnd > runStart) {
            runs.push({
                baseName,
                startIndex: runStart,
                endIndex: runEnd,
                groupIndex: runs.length
            });
        }
        runStart = runEnd + 1;
    }
    return runs;
}

/**
 * Binary-search the subset of precomputed runs intersecting `[minIndex, maxIndex]`.
 */
export function findCharacterGroupRunsInRange(
    runs: ReadonlyArray<CharacterGroupRun>,
    minIndex: number,
    maxIndex: number
): CharacterGroupRun[] {
    if (runs.length === 0 || maxIndex < minIndex) return [];
    let lo = 0;
    let hi = runs.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (runs[mid].endIndex < minIndex) lo = mid + 1;
        else hi = mid;
    }
    const result: CharacterGroupRun[] = [];
    for (let i = lo; i < runs.length; i++) {
        const run = runs[i];
        if (run.startIndex > maxIndex) break;
        result.push(run);
    }
    return result;
}

/**
 * Find the character-group run containing `glyphIndex`, or null if standalone.
 */
export function findCharacterGroupRunAtIndex(
    runs: ReadonlyArray<CharacterGroupRun>,
    glyphIndex: number
): CharacterGroupRun | null {
    let lo = 0;
    let hi = runs.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const run = runs[mid];
        if (glyphIndex < run.startIndex) hi = mid - 1;
        else if (glyphIndex > run.endIndex) lo = mid + 1;
        else return run;
    }
    return null;
}

/**
 * Build the clockwise orthogonal perimeter of one or more horizontally
 * overlapping consecutive row spans.
 */
export function buildConnectedRowSpansPolygon(
    spans: ReadonlyArray<CharacterGroupRowSpan>
): CharacterGroupPoint[] {
    const raw: CharacterGroupPoint[] = [];
    const first = spans[0];
    const last = spans[spans.length - 1];

    // Top edge and right boundary going down
    raw.push({ x: first.left, y: first.top });
    raw.push({ x: first.right, y: first.top });
    for (let i = 0; i < spans.length - 1; i++) {
        const curr = spans[i];
        const next = spans[i + 1];
        if (curr.right !== next.right) {
            const seamY = curr.right > next.right ? curr.bottom : next.top;
            raw.push({ x: curr.right, y: seamY });
            raw.push({ x: next.right, y: seamY });
        }
    }
    raw.push({ x: last.right, y: last.bottom });

    // Bottom edge and left boundary going up
    raw.push({ x: last.left, y: last.bottom });
    for (let i = spans.length - 1; i > 0; i--) {
        const curr = spans[i];
        const prev = spans[i - 1];
        if (curr.left !== prev.left) {
            const seamY = curr.left < prev.left ? curr.top : prev.bottom;
            raw.push({ x: curr.left, y: seamY });
            raw.push({ x: prev.left, y: seamY });
        }
    }

    // Deduplicate consecutive identical or collinear vertices
    const cleaned: CharacterGroupPoint[] = [];
    for (const pt of raw) {
        const prev = cleaned[cleaned.length - 1];
        if (prev && prev.x === pt.x && prev.y === pt.y) continue;
        cleaned.push(pt);
    }
    if (
        cleaned.length > 1 &&
        cleaned[0].x === cleaned[cleaned.length - 1].x &&
        cleaned[0].y === cleaned[cleaned.length - 1].y
    ) {
        cleaned.pop();
    }
    return cleaned;
}

/**
 * Convert a Normal-mode character-group run into one unified polygon (when
 * single-row or horizontally overlapping across rows) or two continuation
 * ribbons (when a 2-row wrap has no horizontal overlap).
 */
export function buildLinesModeGroupShapes(
    run: CharacterGroupRun,
    metrics: LinesModeGridMetrics,
    inset: number = 0.5
): CharacterGroupShape[] {
    const {
        columns,
        filledWidth,
        tileHeight,
        gap,
        padding,
        baseTop,
        scrollTop
    } = metrics;
    const safeColumns = Math.max(1, columns);
    const colStep = filledWidth + gap;
    const rowHeight = tileHeight + gap;
    const startRow = Math.floor(run.startIndex / safeColumns);
    const endRow = Math.floor(run.endIndex / safeColumns);

    const spans: CharacterGroupRowSpan[] = [];
    for (let row = startRow; row <= endRow; row++) {
        const cStart = row === startRow ? run.startIndex % safeColumns : 0;
        const cEnd =
            row === endRow ? run.endIndex % safeColumns : safeColumns - 1;
        const left = padding + cStart * colStep + inset;
        const right = padding + cEnd * colStep + filledWidth - inset;
        const top = baseTop + row * rowHeight - scrollTop + inset;
        const bottom = top + tileHeight - inset * 2;
        if (right <= left || bottom <= top) continue;
        spans.push({ left, right, top, bottom });
    }
    if (spans.length === 0) return [];

    // Two-row wrap without horizontal overlap: render as open-right / open-left
    // continuation ribbons so they visually read as one wrapped highlight.
    if (
        spans.length === 2 &&
        (spans[0].left >= spans[1].right || spans[1].left >= spans[0].right)
    ) {
        return [
            {
                kind: 'ribbon',
                rect: spans[0],
                openLeft: false,
                openRight: true
            },
            {
                kind: 'ribbon',
                rect: spans[1],
                openLeft: true,
                openRight: false
            }
        ];
    }

    return [
        {
            kind: 'polygon',
            points: buildConnectedRowSpansPolygon(spans)
        }
    ];
}

function traceRoundedPolygonPath(
    ctx: CanvasRenderingContext2D,
    points: ReadonlyArray<CharacterGroupPoint>,
    radius: number
): void {
    const n = points.length;
    if (n < 3) return;
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
        const prev = points[(i - 1 + n) % n];
        const curr = points[i];
        const next = points[(i + 1) % n];
        const lenPrev = Math.hypot(curr.x - prev.x, curr.y - prev.y);
        const lenNext = Math.hypot(next.x - curr.x, next.y - curr.y);
        const r = Math.min(radius, lenPrev / 2, lenNext / 2);
        const startX = curr.x - ((curr.x - prev.x) / (lenPrev || 1)) * r;
        const startY = curr.y - ((curr.y - prev.y) / (lenPrev || 1)) * r;
        if (i === 0) ctx.moveTo(startX, startY);
        else ctx.lineTo(startX, startY);
        ctx.arcTo(curr.x, curr.y, next.x, next.y, r);
    }
    ctx.closePath();
}

function drawContinuationRibbon(
    ctx: CanvasRenderingContext2D,
    rect: CharacterGroupRowSpan,
    openLeft: boolean,
    openRight: boolean,
    radius: number,
    colors: CharacterGroupColors
): void {
    const r = Math.min(
        radius,
        (rect.right - rect.left) / 2,
        (rect.bottom - rect.top) / 2
    );
    const tl = openLeft ? 0 : r;
    const bl = openLeft ? 0 : r;
    const tr = openRight ? 0 : r;
    const br = openRight ? 0 : r;

    // Fill the entire ribbon rect with rounded closed corners
    if (colors.fill) {
        ctx.beginPath();
        ctx.moveTo(rect.left + tl, rect.top);
        ctx.lineTo(rect.right - tr, rect.top);
        if (tr > 0)
            ctx.arcTo(rect.right, rect.top, rect.right, rect.top + tr, tr);
        ctx.lineTo(rect.right, rect.bottom - br);
        if (br > 0)
            ctx.arcTo(
                rect.right,
                rect.bottom,
                rect.right - br,
                rect.bottom,
                br
            );
        ctx.lineTo(rect.left + bl, rect.bottom);
        if (bl > 0)
            ctx.arcTo(rect.left, rect.bottom, rect.left, rect.bottom - bl, bl);
        ctx.lineTo(rect.left, rect.top + tl);
        if (tl > 0)
            ctx.arcTo(rect.left, rect.top, rect.left + tl, rect.top, tl);
        ctx.closePath();
        ctx.fillStyle = colors.fill;
        ctx.fill();
    }

    // Stroke only the closed sides (leaving the wrapped continuation edge open)
    if (colors.border) {
        ctx.beginPath();
        if (openRight && !openLeft) {
            ctx.moveTo(rect.right, rect.top);
            ctx.lineTo(rect.left + tl, rect.top);
            if (tl > 0)
                ctx.arcTo(rect.left, rect.top, rect.left, rect.top + tl, tl);
            ctx.lineTo(rect.left, rect.bottom - bl);
            if (bl > 0)
                ctx.arcTo(
                    rect.left,
                    rect.bottom,
                    rect.left + bl,
                    rect.bottom,
                    bl
                );
            ctx.lineTo(rect.right, rect.bottom);
        } else if (openLeft && !openRight) {
            ctx.moveTo(rect.left, rect.top);
            ctx.lineTo(rect.right - tr, rect.top);
            if (tr > 0)
                ctx.arcTo(rect.right, rect.top, rect.right, rect.top + tr, tr);
            ctx.lineTo(rect.right, rect.bottom - br);
            if (br > 0)
                ctx.arcTo(
                    rect.right,
                    rect.bottom,
                    rect.right - br,
                    rect.bottom,
                    br
                );
            ctx.lineTo(rect.left, rect.bottom);
        } else {
            ctx.moveTo(rect.left, rect.top);
            ctx.lineTo(rect.right, rect.top);
            ctx.moveTo(rect.right, rect.bottom);
            ctx.lineTo(rect.left, rect.bottom);
        }
        ctx.strokeStyle = colors.border;
        ctx.lineWidth = 1;
        ctx.stroke();
    }
}

/**
 * Draw a character-group highlight shape onto the viewport canvas in CSS pixels
 * (caller has set `ctx.setTransform(dpr, 0, 0, dpr, 0, 0)`).
 */
export function drawCharacterGroupShape(
    ctx: CanvasRenderingContext2D,
    shape: CharacterGroupShape,
    colors: CharacterGroupColors,
    cornerRadius: number = 3
): void {
    if (shape.kind === 'ribbon') {
        drawContinuationRibbon(
            ctx,
            shape.rect,
            shape.openLeft,
            shape.openRight,
            cornerRadius,
            colors
        );
        return;
    }
    traceRoundedPolygonPath(ctx, shape.points, cornerRadius);
    if (colors.fill) {
        ctx.fillStyle = colors.fill;
        ctx.fill();
    }
    if (colors.border) {
        ctx.strokeStyle = colors.border;
        ctx.lineWidth = 1;
        ctx.stroke();
    }
}

/**
 * Build single-line separators between adjacent glyphs inside a Normal-mode
 * character-group run (one 1px vertical line in the gap between horizontal
 * siblings, and one 1px horizontal line between vertically adjacent rows).
 */
export function buildLinesModeGroupSeparators(
    run: CharacterGroupRun,
    metrics: LinesModeGridMetrics
): CharacterGroupSeparatorLine[] {
    const {
        columns,
        filledWidth,
        tileHeight,
        gap,
        padding,
        baseTop,
        scrollTop
    } = metrics;
    const safeColumns = Math.max(1, columns);
    const colStep = filledWidth + gap;
    const rowHeight = tileHeight + gap;
    const lines: CharacterGroupSeparatorLine[] = [];

    for (let index = run.startIndex; index < run.endIndex; index++) {
        const row = Math.floor(index / safeColumns);
        const col = index - row * safeColumns;
        if (col >= safeColumns - 1) continue;
        const sepX =
            Math.round(padding + col * colStep + filledWidth + gap / 2) - 0.5;
        const rowTop = baseTop + row * rowHeight - scrollTop;
        const hasTop =
            index - safeColumns >= run.startIndex ||
            index + 1 - safeColumns >= run.startIndex;
        const hasBottom =
            index + safeColumns <= run.endIndex ||
            index + 1 + safeColumns <= run.endIndex;
        const y1 = hasTop ? rowTop : rowTop + 1;
        const y2 = hasBottom
            ? rowTop + tileHeight + gap
            : rowTop + tileHeight - 1;
        if (y2 > y1) {
            lines.push({ x1: sepX, y1, x2: sepX, y2 });
        }
    }

    for (
        let index = run.startIndex;
        index + safeColumns <= run.endIndex;
        index++
    ) {
        const row = Math.floor(index / safeColumns);
        const col = index - row * safeColumns;
        const sepY =
            Math.round(
                baseTop + row * rowHeight - scrollTop + tileHeight + gap / 2
            ) - 0.5;
        const cellLeft = padding + col * colStep;
        const hasLeft = col > 0 && index - 1 >= run.startIndex;
        const hasRight = col < safeColumns - 1 && index + 1 <= run.endIndex;
        const x1 = hasLeft ? cellLeft : cellLeft + 1;
        const x2 = hasRight
            ? cellLeft + filledWidth + gap
            : cellLeft + filledWidth - 1;
        if (x2 > x1) {
            lines.push({ x1, y1: sepY, x2, y2: sepY });
        }
    }

    return lines;
}

/**
 * Draw single-line separators inside a character-group cluster.
 */
export function drawCharacterGroupSeparators(
    ctx: CanvasRenderingContext2D,
    lines: ReadonlyArray<CharacterGroupSeparatorLine>,
    color: string
): void {
    if (lines.length === 0 || !color) return;
    ctx.beginPath();
    for (const line of lines) {
        ctx.moveTo(line.x1, line.y1);
        ctx.lineTo(line.x2, line.y2);
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.stroke();
}

/**
 * Draw a single rounded highlight around a rectangular bounding box (used in
 * Matrix mode for rows with 2+ glyphs).
 */
export function drawCharacterGroupRect(
    ctx: CanvasRenderingContext2D,
    rect: CharacterGroupRowSpan,
    colors: CharacterGroupColors,
    cornerRadius: number = 3
): void {
    if (rect.right <= rect.left || rect.bottom <= rect.top) return;
    drawCharacterGroupShape(
        ctx,
        {
            kind: 'polygon',
            points: [
                { x: rect.left, y: rect.top },
                { x: rect.right, y: rect.top },
                { x: rect.right, y: rect.bottom },
                { x: rect.left, y: rect.bottom }
            ]
        },
        colors,
        cornerRadius
    );
}
