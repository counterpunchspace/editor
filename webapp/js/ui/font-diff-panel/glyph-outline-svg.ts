import { isPlainObject } from '../../yjs-prelim';

interface SimpleNode {
    x: number;
    y: number;
    nodetype: string;
}

function extractPathNodes(shape: unknown): {
    nodes: SimpleNode[];
    closed: boolean;
} | null {
    if (!isPlainObject(shape)) return null;
    const rawNodes = shape.nodes;
    if (!Array.isArray(rawNodes) || rawNodes.length === 0) return null;
    const nodes: SimpleNode[] = [];
    for (const n of rawNodes) {
        if (!isPlainObject(n)) continue;
        const x = typeof n.x === 'number' ? n.x : Number(n.x);
        const y = typeof n.y === 'number' ? n.y : Number(n.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        const nodetype = typeof n.nodetype === 'string' ? n.nodetype : 'Line';
        nodes.push({ x, y, nodetype });
    }
    if (nodes.length === 0) return null;
    const closed = shape.closed !== false;
    return { nodes, closed };
}

function fmt(n: number): string {
    return Number(n.toFixed(2)).toString();
}

/**
 * Convert Babelfont `shapes` array into an SVG path `d` string (font Y-up
 * coordinates are flipped to SVG Y-down by negating `y`) plus bounding box.
 */
export function shapesToSvgPathData(shapes: readonly unknown[]): {
    d: string;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    hasPaths: boolean;
} {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const cmds: string[] = [];

    const track = (x: number, y: number) => {
        const sy = -y;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (sy < minY) minY = sy;
        if (sy > maxY) maxY = sy;
    };

    for (const shape of shapes) {
        const parsed = extractPathNodes(shape);
        if (!parsed) continue;
        const { nodes, closed } = parsed;
        const n = nodes.length;
        if (n === 0) continue;

        let startIdx = nodes.findIndex((nd) => nd.nodetype !== 'OffCurve');
        if (startIdx < 0) startIdx = 0;

        const ordered: SimpleNode[] = [];
        for (let i = 0; i < n; i += 1) {
            ordered.push(nodes[(startIdx + i) % n]!);
        }

        const first = ordered[0]!;
        track(first.x, first.y);
        cmds.push(`M${fmt(first.x)} ${fmt(-first.y)}`);

        const off: SimpleNode[] = [];
        const limit = closed ? ordered.length + 1 : ordered.length;
        for (let i = 1; i < limit; i += 1) {
            const pt = ordered[i % ordered.length]!;
            track(pt.x, pt.y);
            if (pt.nodetype === 'OffCurve') {
                off.push(pt);
                continue;
            }
            if (off.length === 0) {
                cmds.push(`L${fmt(pt.x)} ${fmt(-pt.y)}`);
            } else if (off.length === 1) {
                const c = off[0]!;
                cmds.push(
                    `Q${fmt(c.x)} ${fmt(-c.y)} ${fmt(pt.x)} ${fmt(-pt.y)}`
                );
                off.length = 0;
            } else if (off.length === 2) {
                const c1 = off[0]!;
                const c2 = off[1]!;
                cmds.push(
                    `C${fmt(c1.x)} ${fmt(-c1.y)} ${fmt(c2.x)} ${fmt(-c2.y)} ${fmt(pt.x)} ${fmt(-pt.y)}`
                );
                off.length = 0;
            } else {
                // TrueType quadratic spline with implied midpoints
                for (let k = 0; k < off.length - 1; k += 1) {
                    const c = off[k]!;
                    const next = off[k + 1]!;
                    const mx = (c.x + next.x) / 2;
                    const my = (c.y + next.y) / 2;
                    cmds.push(
                        `Q${fmt(c.x)} ${fmt(-c.y)} ${fmt(mx)} ${fmt(-my)}`
                    );
                }
                const lastOff = off[off.length - 1]!;
                cmds.push(
                    `Q${fmt(lastOff.x)} ${fmt(-lastOff.y)} ${fmt(pt.x)} ${fmt(-pt.y)}`
                );
                off.length = 0;
            }
        }
        if (closed) {
            cmds.push('Z');
        }
    }

    const hasPaths = cmds.length > 0 && Number.isFinite(minX);
    return {
        d: cmds.join(' '),
        minX: hasPaths ? minX : 0,
        minY: hasPaths ? minY : -700,
        maxX: hasPaths ? maxX : 500,
        maxY: hasPaths ? maxY : 200,
        hasPaths
    };
}

export type GlyphDiffRenderMode = 'overlay' | 'after' | 'before';

export function renderGlyphDiffSvg(options: {
    beforeShapes: readonly unknown[];
    afterShapes: readonly unknown[];
    beforeWidth: number | null;
    afterWidth: number | null;
    mode?: GlyphDiffRenderMode;
    compact?: boolean;
}): string {
    const mode = options.mode ?? 'overlay';
    const before = shapesToSvgPathData(options.beforeShapes);
    const after = shapesToSvgPathData(options.afterShapes);

    const xs: number[] = [0];
    const ys: number[] = [0, -700];
    if (options.beforeWidth != null) xs.push(options.beforeWidth);
    if (options.afterWidth != null) xs.push(options.afterWidth);
    if (before.hasPaths) {
        xs.push(before.minX, before.maxX);
        ys.push(before.minY, before.maxY);
    }
    if (after.hasPaths) {
        xs.push(after.minX, after.maxX);
        ys.push(after.minY, after.maxY);
    }

    const rawMinX = Math.min(...xs);
    const rawMaxX = Math.max(...xs, rawMinX + 200);
    const rawMinY = Math.min(...ys);
    const rawMaxY = Math.max(...ys, rawMinY + 200);
    const padX = Math.max(80, (rawMaxX - rawMinX) * 0.14);
    const padY = Math.max(80, (rawMaxY - rawMinY) * 0.14);
    const vbX = rawMinX - padX;
    const vbY = rawMinY - padY;
    const vbW = rawMaxX - rawMinX + padX * 2;
    const vbH = rawMaxY - rawMinY + padY * 2;

    const showBefore = mode === 'overlay' || mode === 'before';
    const showAfter = mode === 'overlay' || mode === 'after';

    const guides: string[] = [];
    if (!options.compact) {
        // Baseline (y = 0)
        guides.push(
            `<line class="font-diff-guide-baseline" x1="${fmt(vbX)}" y1="0" x2="${fmt(vbX + vbW)}" y2="0" />`
        );
        // Origin (x = 0)
        guides.push(
            `<line class="font-diff-guide-origin" x1="0" y1="${fmt(vbY)}" x2="0" y2="${fmt(vbY + vbH)}" />`
        );
        if (showBefore && options.beforeWidth != null) {
            guides.push(
                `<line class="font-diff-guide-width-before" x1="${fmt(options.beforeWidth)}" y1="${fmt(vbY)}" x2="${fmt(options.beforeWidth)}" y2="${fmt(vbY + vbH)}" />`
            );
        }
        if (showAfter && options.afterWidth != null) {
            guides.push(
                `<line class="font-diff-guide-width-after" x1="${fmt(options.afterWidth)}" y1="${fmt(vbY)}" x2="${fmt(options.afterWidth)}" y2="${fmt(vbY + vbH)}" />`
            );
        }
    }

    const beforePath =
        showBefore && before.hasPaths
            ? `<path class="font-diff-outline-before" d="${before.d}" />`
            : '';
    const afterPath =
        showAfter && after.hasPaths
            ? `<path class="font-diff-outline-after" d="${after.d}" />`
            : '';

    const cls = options.compact
        ? 'font-diff-glyph-svg font-diff-glyph-svg-compact'
        : 'font-diff-glyph-svg';

    return `<svg class="${cls}" viewBox="${fmt(vbX)} ${fmt(vbY)} ${fmt(vbW)} ${fmt(vbH)}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Glyph outline diff">${guides.join('')}${beforePath}${afterPath}</svg>`;
}
