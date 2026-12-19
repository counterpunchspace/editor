export const FIP001_BOOLEAN_KEY = 'fip001-boolean';
export const FIP001_BOOLEAN_SUBTRACTION = 'subtraction';
export const GLYPHS_ATTR_KEY = 'com.schriftgestalt.Glyphs.attr';
type FormatSpecific = Record<string, unknown> | null | undefined;
export function glyphsAttrFromFormatSpecific(
    fs: FormatSpecific
): Record<string, unknown> | null {
    const attr = fs?.[GLYPHS_ATTR_KEY];
    return attr && typeof attr === 'object' && !Array.isArray(attr)
        ? (attr as Record<string, unknown>)
        : null;
}
export function pathHasSubtractionFlag(fs: FormatSpecific): boolean {
    return (
        fs?.[FIP001_BOOLEAN_KEY] === FIP001_BOOLEAN_SUBTRACTION ||
        glyphsAttrFromFormatSpecific(fs)?.[FIP001_BOOLEAN_KEY] ===
            FIP001_BOOLEAN_SUBTRACTION
    );
}
import {
    multiplyAffineTransforms,
    normalizeAffineTransform,
    transformPointWithAffine
} from './glyph-path-geometry';
import { expandStrokedPathContours } from './path-stroke';
import { expandPenPathContours } from './pen-engine';
import { applyInktrapsToContours, getInktrapConfig } from './inktrap-engine';
import { placeholderContoursForReference } from './skills/placeholder-outlines';

export type PunchFillContour = {
    nodes: Array<{ x: number; y: number }>;
    subtract: boolean;
    fillStyle: string;
};

export type CollectPunchFillContoursOptions = {
    componentFillFor?: (component: any, shapeIndex: number) => string;
    defaultClosed?: boolean;
};

function isIdentityAffine(affine: readonly number[]): boolean {
    return (
        affine[0] === 1 &&
        affine[1] === 0 &&
        affine[2] === 0 &&
        affine[3] === 1 &&
        affine[4] === 0 &&
        affine[5] === 0
    );
}

export function transformOutlineNodes<T extends { x: number; y: number }>(
    nodes: T[],
    affine: number[]
): T[] {
    if (isIdentityAffine(affine)) {
        return nodes;
    }
    return nodes.map((node) => {
        const point = transformPointWithAffine(affine, node.x, node.y);
        return { ...node, x: point.x, y: point.y };
    });
}

/**
 * Flatten paths and nested components in shape order for punch-out fill.
 */
export function collectPunchFillContours(
    shapes: readonly any[] | undefined,
    affine: number[],
    fillStyle: string,
    options?: CollectPunchFillContoursOptions
): PunchFillContour[] {
    const contours: PunchFillContour[] = [];
    if (!Array.isArray(shapes)) {
        return contours;
    }
    const defaultClosed = options?.defaultClosed ?? false;
    const componentFillFor = options?.componentFillFor;
    for (let index = 0; index < shapes.length; index++) {
        const shape = shapes[index];
        if (!shape || typeof shape !== 'object') {
            continue;
        }
        if ('reference' in shape || 'Component' in shape) {
            const inner =
                shape.Component && typeof shape.Component === 'object'
                    ? shape.Component
                    : shape;
            const childAffine = multiplyAffineTransforms(
                affine,
                normalizeAffineTransform(inner.transform)
            );
            const childFill = componentFillFor
                ? componentFillFor(inner, index)
                : fillStyle;
            const nested = collectPunchFillContours(
                inner.layerData?.shapes,
                childAffine,
                childFill,
                { defaultClosed }
            );
            if (nested.length) {
                contours.push(...nested);
                continue;
            }
            const reference =
                typeof inner.reference === 'string' ? inner.reference : '';
            for (const leaf of placeholderContoursForReference(reference)) {
                if (!leaf.closed || !leaf.nodes.length) {
                    continue;
                }
                contours.push({
                    nodes: transformOutlineNodes(leaf.nodes, childAffine),
                    subtract: false,
                    fillStyle: childFill
                });
            }
            continue;
        }
        const data =
            shape.Path && typeof shape.Path === 'object'
                ? shape.Path
                : shape.Contour && typeof shape.Contour === 'object'
                  ? shape.Contour
                  : shape;
        const closed =
            data && 'closed' in data
                ? Boolean(data.closed)
                : 'closed' in shape
                  ? Boolean(shape.closed)
                  : defaultClosed;
        const nodes =
            Array.isArray(shape.nodes) && shape.nodes.length > 0
                ? shape.nodes
                : data?.nodes;
        if (!Array.isArray(nodes) || !nodes.length) {
            continue;
        }
        const fs =
            (data?.format_specific as Record<string, unknown> | undefined) ||
            (shape?.format_specific as Record<string, unknown> | undefined);
        const subtract =
            pathHasSubtractionFlag(data?.format_specific) ||
            pathHasSubtractionFlag(shape?.format_specific);
        const stroked =
            expandPenPathContours(nodes as any, closed, fs) ??
            expandStrokedPathContours(nodes, closed, fs);
        if (stroked !== null) {
            for (const expanded of stroked) {
                if (!expanded.nodes.length) continue;
                contours.push({
                    nodes: transformOutlineNodes(expanded.nodes, affine),
                    subtract,
                    fillStyle
                });
            }
            continue;
        }
        if (!closed) {
            continue;
        }
        contours.push({
            nodes: transformOutlineNodes(nodes, affine),
            subtract,
            fillStyle
        });
    }
    if (contours.length > 0 && getInktrapConfig().enabled) {
        const activeStationId =
            typeof window !== 'undefined'
                ? ((
                      window as {
                          glyphCanvas?: {
                              outlineEditor?: {
                                  activeDrawing?: { master?: string | null };
                              };
                          };
                      }
                  ).glyphCanvas?.outlineEditor?.activeDrawing?.master ?? null)
                : null;
        const trapped = applyInktrapsToContours(
            contours.map((c) => ({
                nodes: c.nodes.map((n) => {
                    const nd = n as {
                        x: number;
                        y: number;
                        nodetype?: string;
                        smooth?: boolean;
                    };
                    return {
                        x: nd.x,
                        y: nd.y,
                        nodetype: nd.nodetype ?? 'Line',
                        smooth: Boolean(nd.smooth)
                    };
                }),
                closed: true
            })),
            undefined,
            activeStationId
        );
        if (trapped.length === contours.length) {
            for (let i = 0; i < contours.length; i++) {
                contours[i].nodes = trapped[i]
                    .nodes as PunchFillContour['nodes'];
            }
        }
    }
    return contours;
}

export type PunchFillPathBuilder = (
    ctx: CanvasRenderingContext2D,
    nodes: PunchFillContour['nodes']
) => void;

function addClosedContours(
    ctx: CanvasRenderingContext2D,
    contours: PunchFillContour[],
    buildClosedPath: PunchFillPathBuilder
): void {
    ctx.beginPath();
    for (const contour of contours) {
        buildClosedPath(ctx, contour.nodes);
    }
}

function paintContourFills(
    ctx: CanvasRenderingContext2D,
    contours: PunchFillContour[],
    buildClosedPath: PunchFillPathBuilder
): void {
    for (const contour of contours) {
        ctx.beginPath();
        buildClosedPath(ctx, contour.nodes);
        ctx.fillStyle = contour.fillStyle;
        ctx.fill('nonzero');
    }
}

function punchCoverage(
    ctx: CanvasRenderingContext2D,
    nodes: PunchFillContour['nodes'],
    buildClosedPath: PunchFillPathBuilder
): void {
    ctx.beginPath();
    buildClosedPath(ctx, nodes);
    ctx.save();
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = 'rgba(0, 0, 0, 1)';
    ctx.fill('nonzero');
    ctx.restore();
}

/**
 * Paint additive contours as one NonZero compound (direction punches
 * counters, including across path/component fill colors), then apply
 * subtraction cutters in shape order.
 */
export function fillPunchFillContoursOnContext(
    ctx: CanvasRenderingContext2D,
    contours: PunchFillContour[],
    buildClosedPath: PunchFillPathBuilder,
    subtractionFillStyle?: string | null
): void {
    if (!contours.length) {
        return;
    }

    const additives = contours.filter((contour) => !contour.subtract);
    paintContourFills(ctx, additives, buildClosedPath);
    if (additives.length) {
        ctx.save();
        ctx.globalCompositeOperation = 'destination-in';
        addClosedContours(ctx, additives, buildClosedPath);
        ctx.fillStyle = 'rgba(0, 0, 0, 1)';
        ctx.fill('nonzero');
        ctx.restore();
    }

    for (let index = 0; index < contours.length; index++) {
        const contour = contours[index];
        if (!contour.subtract) {
            continue;
        }
        punchCoverage(ctx, contour.nodes, buildClosedPath);
        if (subtractionFillStyle) {
            ctx.beginPath();
            buildClosedPath(ctx, contour.nodes);
            ctx.fillStyle = subtractionFillStyle;
            ctx.fill('nonzero');
        }
        const laterAdditives = contours
            .slice(index + 1)
            .filter((item) => !item.subtract);
        if (!laterAdditives.length) {
            continue;
        }
        ctx.save();
        ctx.beginPath();
        buildClosedPath(ctx, contour.nodes);
        ctx.clip();
        if (additives.length) {
            addClosedContours(ctx, additives, buildClosedPath);
            ctx.clip('nonzero');
        }
        paintContourFills(ctx, laterAdditives, buildClosedPath);
        ctx.restore();
    }
}
