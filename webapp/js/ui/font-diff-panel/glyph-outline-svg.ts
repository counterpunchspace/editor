import APP_SETTINGS from '../../settings';
import { isPlainObject } from '../../yjs-prelim';

type DiffFillKind = 'path' | 'auto' | 'manual';

interface SimpleNode {
    x: number;
    y: number;
    nodetype: string;
}

function readFillKind(shape: unknown): DiffFillKind {
    if (!isPlainObject(shape)) return 'path';
    const raw = shape.__diffFillKind;
    if (raw === 'auto' || raw === 'manual') return raw;
    return 'path';
}

function isDarkThemeActive(): boolean {
    if (typeof document === 'undefined') return true;
    return document.documentElement.getAttribute('data-theme') !== 'light';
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

/** Tile size of diff glyph tiles; matches `--tile-width/height` in font-diff-panel.css. */
export const FONT_DIFF_TILE_WIDTH = 56;
export const FONT_DIFF_TILE_HEIGHT = 72;

/**
 * One glyph tile drawn exactly like a Glyph Overview tile
 * (`computeTileVerticalLayout` in glyph-tile-renderer-fast.ts): the scale
 * comes from the font’s vertical metrics, not the glyph’s bounds, so every
 * tile shows its glyph at the same size. Horizontally centered on the ink.
 */
export function renderGlyphTileSvg(options: {
    shapes: readonly unknown[];
    width: number | null;
    metrics: { upm: number; ascender: number; descender: number } | null;
    tileWidth?: number;
    tileHeight?: number;
}): string {
    const w = options.tileWidth ?? FONT_DIFF_TILE_WIDTH;
    const h = options.tileHeight ?? FONT_DIFF_TILE_HEIGHT;
    const upm = options.metrics?.upm || 1000;
    const ascender = options.metrics?.ascender ?? upm * 0.75;
    const descender = options.metrics?.descender ?? -(upm * 0.25);
    const metricsHeight = ascender - descender || upm;
    const labelHeight = Math.max(8, h * 0.16);
    const padding = 2;
    const scale = ((h - labelHeight - padding * 2) / metricsHeight) * 0.7;
    const offsetY = padding + ascender * scale + h * 0.2;

    const isDark = isDarkThemeActive();
    const outlineEditor = APP_SETTINGS.OUTLINE_EDITOR;
    const canvasColors = isDark
        ? outlineEditor.COLORS_DARK
        : outlineEditor.COLORS_LIGHT;
    const pathColor = isDark
        ? outlineEditor.GLYPH_OVERVIEW_COLORS_DARK.PATH
        : outlineEditor.GLYPH_OVERVIEW_COLORS_LIGHT.PATH;

    const all = shapesToSvgPathData(options.shapes);
    const centerX = all.hasPaths
        ? (all.minX + all.maxX) / 2
        : (options.width ?? upm * 0.5) / 2;
    const offsetX = w / 2 - centerX * scale;

    const byKind: Record<DiffFillKind, unknown[]> = {
        path: [],
        manual: [],
        auto: []
    };
    for (const s of options.shapes) byKind[readFillKind(s)].push(s);
    const paths: string[] = [];
    for (const kind of ['path', 'manual', 'auto'] as DiffFillKind[]) {
        if (byKind[kind].length === 0) continue;
        const pd = shapesToSvgPathData(byKind[kind]);
        if (!pd.hasPaths) continue;
        const fill =
            kind === 'auto'
                ? canvasColors.COMPONENT_FILL_AUTO_NORMAL
                : kind === 'manual'
                  ? canvasColors.COMPONENT_FILL_NORMAL
                  : pathColor;
        paths.push(
            `<path class="font-diff-overview-path font-diff-kind-${kind}" d="${pd.d}" fill="${fill}" />`
        );
    }
    return `<svg class="font-diff-tile-svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><g transform="translate(${fmt(offsetX)} ${fmt(offsetY)}) scale(${fmt(scale)})">${paths.join('')}</g></svg>`;
}

export function renderGlyphDiffSvg(options: {
    beforeShapes: readonly unknown[];
    afterShapes: readonly unknown[];
    beforeWidth: number | null;
    afterWidth: number | null;
    beforeAnchors?: readonly unknown[];
    afterAnchors?: readonly unknown[];
    mode?: GlyphDiffRenderMode;
    compact?: boolean;
}): string {
    const mode = options.mode ?? 'overlay';
    const before = shapesToSvgPathData(options.beforeShapes);
    const after = shapesToSvgPathData(options.afterShapes);

    const parseAnchors = (
        list: readonly unknown[] | undefined
    ): Array<{ name: string; x: number; y: number }> => {
        if (!Array.isArray(list)) return [];
        const out: Array<{ name: string; x: number; y: number }> = [];
        for (const a of list) {
            if (!isPlainObject(a)) continue;
            const ax = typeof a.x === 'number' ? a.x : Number(a.x);
            const ay = typeof a.y === 'number' ? a.y : Number(a.y);
            if (!Number.isFinite(ax) || !Number.isFinite(ay)) continue;
            const name = typeof a.name === 'string' ? a.name : '';
            out.push({ name, x: ax, y: ay });
        }
        return out;
    };

    const beforeAnchors = parseAnchors(options.beforeAnchors);
    const afterAnchors = parseAnchors(options.afterAnchors);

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
    for (const a of beforeAnchors) {
        xs.push(a.x);
        ys.push(-a.y);
    }
    for (const a of afterAnchors) {
        xs.push(a.x);
        ys.push(-a.y);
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
        if (
            showBefore &&
            options.beforeWidth != null &&
            (mode === 'before' || options.beforeWidth !== options.afterWidth)
        ) {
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

    const isDark = isDarkThemeActive();
    const outlineEditor = APP_SETTINGS.OUTLINE_EDITOR;
    const canvasColors = isDark
        ? outlineEditor.COLORS_DARK
        : outlineEditor.COLORS_LIGHT;
    const overviewPathColor = isDark
        ? outlineEditor.GLYPH_OVERVIEW_COLORS_DARK.PATH
        : outlineEditor.GLYPH_OVERVIEW_COLORS_LIGHT.PATH;
    const activePathStroke = isDark
        ? `rgba(255, 255, 255, ${outlineEditor.OUTLINE_OPACITY})`
        : `rgba(0, 0, 0, ${outlineEditor.OUTLINE_OPACITY})`;

    const renderGroupedPaths = (
        shapes: readonly unknown[],
        layerRole: 'overview' | 'canvas-active' | 'canvas-ghost'
    ): string => {
        if (shapes.length === 0) return '';
        if (layerRole === 'canvas-ghost') {
            const all = shapesToSvgPathData(shapes);
            if (!all.hasPaths) return '';
            return `<path class="font-diff-outline-before" d="${all.d}" fill="${canvasColors.GLYPH_INACTIVE_IN_EDITOR}" stroke="none" />`;
        }
        const byKind: Record<DiffFillKind, unknown[]> = {
            path: [],
            manual: [],
            auto: []
        };
        for (const s of shapes) {
            byKind[readFillKind(s)].push(s);
        }
        const out: string[] = [];
        for (const kind of ['path', 'manual', 'auto'] as DiffFillKind[]) {
            if (byKind[kind].length === 0) continue;
            const pd = shapesToSvgPathData(byKind[kind]);
            if (!pd.hasPaths) continue;
            if (layerRole === 'overview') {
                const fill =
                    kind === 'auto'
                        ? canvasColors.COMPONENT_FILL_AUTO_NORMAL
                        : kind === 'manual'
                          ? canvasColors.COMPONENT_FILL_NORMAL
                          : overviewPathColor;
                out.push(
                    `<path class="font-diff-overview-path font-diff-kind-${kind}" d="${pd.d}" fill="${fill}" stroke="none" />`
                );
            } else if (kind === 'path') {
                out.push(
                    `<path class="font-diff-outline-after font-diff-kind-path" d="${pd.d}" fill="${canvasColors.GLYPH_BACKGROUND_IN_EDITOR}" stroke="${activePathStroke}" stroke-width="${outlineEditor.OUTLINE_STROKE_WIDTH}" vector-effect="non-scaling-stroke" />`
                );
            } else {
                const fill =
                    kind === 'auto'
                        ? canvasColors.COMPONENT_FILL_AUTO_NORMAL
                        : canvasColors.COMPONENT_FILL_NORMAL;
                out.push(
                    `<path class="font-diff-outline-after font-diff-kind-${kind}" d="${pd.d}" fill="${fill}" stroke="${fill}" stroke-width="${outlineEditor.COMPONENT_STROKE_WIDTH}" vector-effect="non-scaling-stroke" />`
                );
            }
        }
        return out.join('');
    };

    const beforePath = options.compact
        ? ''
        : showBefore
          ? renderGroupedPaths(
                options.beforeShapes,
                mode === 'before' ? 'canvas-active' : 'canvas-ghost'
            )
          : '';
    const afterPath = options.compact
        ? renderGroupedPaths(
              options.afterShapes.length > 0
                  ? options.afterShapes
                  : options.beforeShapes,
              'overview'
          )
        : showAfter
          ? renderGroupedPaths(options.afterShapes, 'canvas-active')
          : '';

    const anchorEls: string[] = [];
    if (!options.compact) {
        const anchorRadius = 11;
        if (mode === 'overlay') {
            const beforeByName = new Map(
                beforeAnchors.filter((a) => a.name).map((a) => [a.name, a])
            );
            for (const afterA of afterAnchors) {
                const beforeA = afterA.name
                    ? beforeByName.get(afterA.name)
                    : undefined;
                if (
                    beforeA &&
                    (beforeA.x !== afterA.x || beforeA.y !== afterA.y)
                ) {
                    anchorEls.push(
                        `<line class="font-diff-anchor-delta" x1="${fmt(beforeA.x)}" y1="${fmt(-beforeA.y)}" x2="${fmt(afterA.x)}" y2="${fmt(-afterA.y)}" stroke="${canvasColors.ANCHOR_STROKE}" stroke-dasharray="3 2" stroke-opacity="0.65" stroke-width="1" vector-effect="non-scaling-stroke" />`
                    );
                }
            }
        }
        if (showBefore) {
            for (const a of beforeAnchors) {
                const isGhost = mode === 'overlay';
                anchorEls.push(
                    `<rect class="font-diff-anchor-before" x="${fmt(a.x - anchorRadius)}" y="${fmt(-a.y - anchorRadius)}" width="${fmt(anchorRadius * 2)}" height="${fmt(anchorRadius * 2)}" fill="${isGhost ? 'none' : canvasColors.ANCHOR_NORMAL}" stroke="${canvasColors.ANCHOR_STROKE}" stroke-opacity="${isGhost ? '0.4' : '1'}" stroke-width="${outlineEditor.NODE_CHROME_STROKE_WIDTH}" vector-effect="non-scaling-stroke" />`
                );
            }
        }
        if (showAfter) {
            for (const a of afterAnchors) {
                anchorEls.push(
                    `<rect class="font-diff-anchor-after" x="${fmt(a.x - anchorRadius)}" y="${fmt(-a.y - anchorRadius)}" width="${fmt(anchorRadius * 2)}" height="${fmt(anchorRadius * 2)}" fill="${canvasColors.ANCHOR_NORMAL}" stroke="${canvasColors.ANCHOR_STROKE}" stroke-width="${outlineEditor.NODE_CHROME_STROKE_WIDTH}" vector-effect="non-scaling-stroke" />`
                );
            }
        }
    }

    const cls = options.compact
        ? 'font-diff-glyph-svg font-diff-glyph-svg-compact'
        : 'font-diff-glyph-svg';

    return `<svg class="${cls}" data-render-mode="${mode}" viewBox="${fmt(vbX)} ${fmt(vbY)} ${fmt(vbW)} ${fmt(vbH)}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Glyph outline diff">${guides.join('')}${beforePath}${afterPath}${anchorEls.join('')}</svg>`;
}
