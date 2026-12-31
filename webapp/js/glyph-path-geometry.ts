import type { Babelfont } from './babelfont';
import {
    expandPenPathContours,
    generatePenId,
    GLYPHS_ATTR_KEY,
    GLYPHS_USER_DATA_KEY,
    pathHasPenFlag,
    PEN_DATA_KEY,
    PEN_POINTS_KEY,
    readPathPenData,
    syncPenPointsForNodeMutation,
    writePathPenDataToFormatSpecific,
    type PathPenData,
    type PenPointData
} from './pen-engine';
import { Bezier } from 'bezier-js';
import {
    getRustDocBackend,
    getRustDocHandle,
    snapshotRustDocProxy
} from './rust-doc-store';

type Unsafe = ReturnType<typeof JSON.parse>;

const IDENTITY_AFFINE = [1, 0, 0, 1, 0, 0] as const;

const REST_OF_THE_WORLD_TRANSFORM_ORDER =
    'RestOfTheWorld' as Babelfont.TransformOrder;
const GLYPHS_TRANSFORM_ORDER = 'Glyphs' as Babelfont.TransformOrder;

function composeTransforms(...transforms: number[][]): number[] {
    return transforms.reduce(
        (acc, transform) => multiplyAffineTransforms(acc, transform),
        createIdentityAffine()
    );
}

function cloneFormatSpecificObject(
    fs: Record<string, unknown>
): Record<string, unknown> {
    return (
        getRustDocHandle(fs) !== null
            ? snapshotRustDocProxy(fs)
            : typeof structuredClone === 'function'
              ? structuredClone(fs)
              : JSON.parse(JSON.stringify(fs))
    ) as Record<string, unknown>;
}

function cloneNonEmptyFormatSpecific(
    fs: unknown
): Record<string, unknown> | undefined {
    if (!fs || typeof fs !== 'object' || Array.isArray(fs)) return undefined;
    if (Object.keys(fs as Record<string, unknown>).length === 0)
        return undefined;
    return cloneFormatSpecificObject(fs as Record<string, unknown>);
}

function transformNode(node: Unsafe, transform: number[]): Unsafe {
    const transformed = transformPointWithAffine(transform, node.x, node.y);
    const clonedFs = cloneNonEmptyFormatSpecific(node.format_specific);
    const result: Unsafe = {
        ...node,
        x: transformed.x,
        y: transformed.y
    };
    if (clonedFs !== undefined) result.format_specific = clonedFs;
    return result;
}

export function createIdentityAffine(): [
    number,
    number,
    number,
    number,
    number,
    number
] {
    return [...IDENTITY_AFFINE];
}

export function multiplyAffineTransforms(
    left: number[],
    right: number[]
): [number, number, number, number, number, number] {
    const [a1, b1, c1, d1, tx1, ty1] = left;
    const [a2, b2, c2, d2, tx2, ty2] = right;
    return [
        a1 * a2 + c1 * b2,
        b1 * a2 + d1 * b2,
        a1 * c2 + c1 * d2,
        b1 * c2 + d1 * d2,
        a1 * tx2 + c1 * ty2 + tx1,
        b1 * tx2 + d1 * ty2 + ty1
    ];
}

export function transformPointWithAffine(
    transform: number[],
    x: number,
    y: number
): { x: number; y: number } {
    return {
        x: transform[0] * x + transform[2] * y + transform[4],
        y: transform[1] * x + transform[3] * y + transform[5]
    };
}

export function isOffCurveNodeType(type: string | undefined): boolean {
    const normalizedType = (type || '').toString().toLowerCase();
    return normalizedType === 'offcurve' || normalizedType === 'o';
}

export function isOffCurveNode(
    node: Babelfont.Node | null | undefined
): boolean {
    return isOffCurveNodeType(node?.nodetype);
}

export function isOnCurveNode(
    node: Babelfont.Node | null | undefined
): boolean {
    return Boolean(node) && !isOffCurveNodeType(node?.nodetype);
}

export function isCurveNode(node: Babelfont.Node | null | undefined): boolean {
    return node?.nodetype === 'Curve' || node?.nodetype === 'QCurve';
}

export function clampUnitInterval(value: number): number {
    if (!Number.isFinite(value)) {
        return 0;
    }

    return Math.max(0, Math.min(1, value));
}

export function lerpPoint(
    start: { x: number; y: number },
    end: { x: number; y: number },
    t: number
): { x: number; y: number } {
    return {
        x: start.x + (end.x - start.x) * t,
        y: start.y + (end.y - start.y) * t
    };
}

/** Below this |determinant| an affine is treated as non-invertible. */
const AFFINE_SINGULAR_EPSILON = 0.0001;

export type BoundsRect = {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
};

export type GlyphBounds = BoundsRect & { width: number; height: number };

/**
 * Full inverse, including translation. Null when the linear part is singular.
 */
export function invertAffine(
    transform: number[]
): [number, number, number, number, number, number] | null {
    const [a, b, c, d, tx, ty] = transform;
    const det = a * d - b * c;
    if (!Number.isFinite(det) || Math.abs(det) <= AFFINE_SINGULAR_EPSILON) {
        return null;
    }
    return [
        d / det,
        -b / det,
        -c / det,
        a / det,
        (c * ty - d * tx) / det,
        (b * tx - a * ty) / det
    ];
}

/**
 * Inverse of the linear part only. Translation is zero so a later
 * translate-to-point is not shifted. Used for screen-constant UI.
 */
export function invertLinearAffine(
    transform: number[]
): [number, number, number, number, number, number] | null {
    const inverse = invertAffine(transform);
    if (!inverse) {
        return null;
    }
    return [inverse[0], inverse[1], inverse[2], inverse[3], 0, 0];
}

export function transformBoundsWithAffine(
    rect: BoundsRect,
    transform: number[]
): BoundsRect {
    const corners = [
        transformPointWithAffine(transform, rect.minX, rect.minY),
        transformPointWithAffine(transform, rect.maxX, rect.minY),
        transformPointWithAffine(transform, rect.minX, rect.maxY),
        transformPointWithAffine(transform, rect.maxX, rect.maxY)
    ];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const corner of corners) {
        minX = Math.min(minX, corner.x);
        minY = Math.min(minY, corner.y);
        maxX = Math.max(maxX, corner.x);
        maxY = Math.max(maxY, corner.y);
    }
    return { minX, minY, maxX, maxY };
}

export type GlyphStandInContour = {
    nodes: Array<{ x: number; y: number; nodetype?: string }>;
    closed: boolean;
};

let glyphStandInContours: ((name: string) => GlyphStandInContour[]) | null =
    null;

/** Sample contours used when a component reference has no real outlines. */
export function setGlyphStandInContours(
    provider: (name: string) => GlyphStandInContour[]
): void {
    glyphStandInContours = provider;
}

export function boundsFromMinMax(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number
): GlyphBounds | null {
    if (
        !Number.isFinite(minX) ||
        !Number.isFinite(minY) ||
        !Number.isFinite(maxX) ||
        !Number.isFinite(maxY)
    ) {
        return null;
    }

    return {
        minX,
        minY,
        maxX,
        maxY,
        width: maxX - minX,
        height: maxY - minY
    };
}

function calculateQuadraticAt(
    p0: number,
    p1: number,
    p2: number,
    t: number
): number {
    const mt = 1 - t;
    return mt * mt * p0 + 2 * mt * t * p1 + t * t * p2;
}

function calculateCubicAt(
    p0: number,
    p1: number,
    p2: number,
    p3: number,
    t: number
): number {
    const mt = 1 - t;
    const mt2 = mt * mt;
    const t2 = t * t;
    return mt2 * mt * p0 + 3 * mt2 * t * p1 + 3 * mt * t2 * p2 + t2 * t * p3;
}

function collectQuadraticExtrema(p0: number, p1: number, p2: number): number[] {
    const denominator = p0 - 2 * p1 + p2;
    if (Math.abs(denominator) < 1e-8) {
        return [];
    }
    const t = (p0 - p1) / denominator;
    return t > 0 && t < 1 ? [t] : [];
}

function collectCubicExtrema(
    p0: number,
    p1: number,
    p2: number,
    p3: number
): number[] {
    const a = -p0 + 3 * p1 - 3 * p2 + p3;
    const b = 2 * (p0 - 2 * p1 + p2);
    const c = -p0 + p1;

    if (Math.abs(a) < 1e-8) {
        if (Math.abs(b) < 1e-8) {
            return [];
        }
        const t = -c / b;
        return t > 0 && t < 1 ? [t] : [];
    }

    const discriminant = b * b - 4 * a * c;
    if (discriminant < 0) {
        return [];
    }

    if (discriminant === 0) {
        const t = -b / (2 * a);
        return t > 0 && t < 1 ? [t] : [];
    }

    const root = Math.sqrt(discriminant);
    return [(-b + root) / (2 * a), (-b - root) / (2 * a)].filter(
        (t) => t > 0 && t < 1
    );
}

function getGlyphNodeType(node: Babelfont.Node | undefined): string {
    return (node?.nodetype || (node as Unsafe | undefined)?.type || '')
        .toString()
        .toLowerCase();
}

function isOnCurve(node: Babelfont.Node | undefined): boolean {
    const type = getGlyphNodeType(node);
    return (
        type === 'm' ||
        type === 'move' ||
        type === 'l' ||
        type === 'line' ||
        type === 'c' ||
        type === 'curve' ||
        type === 'q' ||
        type === 'qcurve'
    );
}

export function createIdentityDecomposedAffine(
    order: Babelfont.TransformOrder = REST_OF_THE_WORLD_TRANSFORM_ORDER
): Babelfont.DecomposedAffine {
    return {
        translation: [0, 0],
        scale: [1, 1],
        rotation: 0,
        skew: [0, 0],
        order
    };
}

export function decomposedAffineToAffine(
    decomposed: Babelfont.DecomposedAffine
): [number, number, number, number, number, number] {
    const translation = decomposed.translation || [0, 0];
    const scale = decomposed.scale || [1, 1];
    const rotation = decomposed.rotation || 0;
    const skew = decomposed.skew || [0, 0];
    const order = decomposed.order || REST_OF_THE_WORLD_TRANSFORM_ORDER;

    const translateMatrix = [1, 0, 0, 1, translation[0], translation[1]];
    const rotateMatrix = [
        Math.cos(rotation),
        Math.sin(rotation),
        -Math.sin(rotation),
        Math.cos(rotation),
        0,
        0
    ];
    const scaleMatrix = [scale[0], 0, 0, scale[1], 0, 0];
    const skewMatrix = [1, Math.tan(skew[1]), Math.tan(skew[0]), 1, 0, 0];

    if (order === GLYPHS_TRANSFORM_ORDER) {
        return composeTransforms(
            translateMatrix,
            skewMatrix,
            rotateMatrix,
            scaleMatrix
        ) as [number, number, number, number, number, number];
    }

    return composeTransforms(
        translateMatrix,
        rotateMatrix,
        scaleMatrix,
        skewMatrix
    ) as [number, number, number, number, number, number];
}

/** Finite coefficients stay, including 0. Missing or non-numeric values use fallback. */
function affineNumber(value: unknown, fallback: number): number {
    if (value === null || value === undefined || value === '') {
        return fallback;
    }
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
}

export function normalizeAffineTransform(
    transformRaw: unknown
): [number, number, number, number, number, number] {
    if (!transformRaw) {
        return createIdentityAffine();
    }

    if (Array.isArray(transformRaw) && transformRaw.length >= 6) {
        return [
            affineNumber(transformRaw[0], 1),
            affineNumber(transformRaw[1], 0),
            affineNumber(transformRaw[2], 0),
            affineNumber(transformRaw[3], 1),
            affineNumber(transformRaw[4], 0),
            affineNumber(transformRaw[5], 0)
        ];
    }

    if (
        typeof transformRaw === 'object' &&
        ('translation' in transformRaw ||
            'scale' in transformRaw ||
            'rotation' in transformRaw ||
            'skew' in transformRaw)
    ) {
        return decomposedAffineToAffine(
            transformRaw as Babelfont.DecomposedAffine
        );
    }

    if (
        typeof transformRaw === 'object' &&
        ['a', 'b', 'c', 'd', 'e', 'f'].every((key) => key in transformRaw)
    ) {
        const affine = transformRaw as Record<string, unknown>;
        return [
            affineNumber(affine.a, 1),
            affineNumber(affine.b, 0),
            affineNumber(affine.c, 0),
            affineNumber(affine.d, 1),
            affineNumber(affine.e, 0),
            affineNumber(affine.f, 0)
        ];
    }

    if (
        typeof transformRaw === 'object' &&
        ['xx', 'yx', 'xy', 'yy', 'x0', 'y0'].every((key) => key in transformRaw)
    ) {
        const affine = transformRaw as Record<string, unknown>;
        return [
            affineNumber(affine.xx, 1),
            affineNumber(affine.yx, 0),
            affineNumber(affine.xy, 0),
            affineNumber(affine.yy, 1),
            affineNumber(affine.x0, 0),
            affineNumber(affine.y0, 0)
        ];
    }

    const coeffs =
        typeof transformRaw === 'object'
            ? (transformRaw as Record<string, unknown>).coeffs
            : undefined;
    if (Array.isArray(coeffs) && coeffs.length >= 6) {
        return [
            affineNumber(coeffs[0], 1),
            affineNumber(coeffs[1], 0),
            affineNumber(coeffs[2], 0),
            affineNumber(coeffs[3], 1),
            affineNumber(coeffs[4], 0),
            affineNumber(coeffs[5], 0)
        ];
    }

    return createIdentityAffine();
}

export function affineToDecomposedAffine(
    affine: number[],
    order: Babelfont.TransformOrder = REST_OF_THE_WORLD_TRANSFORM_ORDER
): Babelfont.DecomposedAffine {
    const [rawA, rawB, rawC, rawD, rawTx, rawTy] = [
        Number(affine[0]) || 0,
        Number(affine[1]) || 0,
        Number(affine[2]) || 0,
        Number(affine[3]) || 0,
        Number(affine[4]) || 0,
        Number(affine[5]) || 0
    ];

    let a = rawA;
    let b = rawB;
    const c = rawC;
    const d = rawD;
    const sxSign = a === 0 ? 1 : Math.sign(a);

    if (sxSign < 0) {
        a *= sxSign;
        b *= sxSign;
    }

    const delta = a * d - b * c;
    let rotation = 0;
    let scale: [number, number] = [0, 0];
    let skew: [number, number] = [0, 0];

    if (a !== 0 || b !== 0) {
        const r = Math.hypot(a, b);
        rotation = delta >= 0 ? Math.atan2(-b, a) : Math.atan2(b, a);
        scale = [r * sxSign, delta / r];
        skew = [Math.atan((a * c + b * d) / (r * r)) * sxSign, 0];
    } else if (c !== 0 || d !== 0) {
        const s = Math.hypot(c, d);
        rotation = delta >= 0 ? Math.atan2(c, d) : Math.atan2(-c, d);
        scale = [delta / s, s];
    }

    return {
        translation: [rawTx, rawTy],
        scale,
        rotation,
        skew,
        order
    };
}

export function buildGlyphPathFromNodes(
    nodes: Babelfont.Node[],
    target: CanvasRenderingContext2D | Path2D
): number {
    if (!nodes || nodes.length === 0) {
        return -1;
    }

    let startIdx = 0;
    for (let index = 0; index < nodes.length; index++) {
        if (nodes[index].nodetype === 'Move') {
            startIdx = index;
            break;
        }
    }

    for (let index = 0; index < nodes.length; index++) {
        const type = nodes[index].nodetype;
        if (
            startIdx === 0 &&
            (type === 'Curve' || type === 'QCurve' || type === 'Line')
        ) {
            startIdx = index;
            break;
        }
    }

    if (!isOnCurve(nodes[startIdx])) {
        for (let index = 0; index < nodes.length; index++) {
            if (isOnCurve(nodes[index])) {
                startIdx = index;
                break;
            }
        }
    }

    const contour = nodes
        .slice(startIdx)
        .concat(nodes.slice(0, startIdx)) as Babelfont.Node[];
    if (contour.length === 0) {
        return -1;
    }

    const { x: startX, y: startY } = contour[0];
    target.moveTo(startX, startY);

    let currentIndex = 0;
    let guard = 0;
    const guardLimit = contour.length * 4;

    while (guard < guardLimit) {
        guard += 1;

        const current = contour[currentIndex];
        if (!isOnCurve(current)) {
            currentIndex = (currentIndex + 1) % contour.length;
            if (currentIndex === 0) {
                break;
            }
            continue;
        }

        let nextIndex = (currentIndex + 1) % contour.length;
        const controls: Babelfont.Node[] = [];

        while (nextIndex !== currentIndex) {
            const candidate = contour[nextIndex];
            if (!candidate) {
                break;
            }
            if (candidate.nodetype === 'OffCurve') {
                controls.push(candidate);
                nextIndex = (nextIndex + 1) % contour.length;
                continue;
            }
            break;
        }

        if (nextIndex === currentIndex) {
            break;
        }

        const end = contour[nextIndex];
        if (!end) {
            break;
        }

        if (controls.length === 0) {
            if (end.nodetype !== 'Move') {
                target.lineTo(end.x, end.y);
            }
        } else if (controls.length >= 2 && end.nodetype === 'Curve') {
            const c1 = controls[0];
            const c2 = controls[1];
            target.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, end.x, end.y);
        } else {
            for (let index = 0; index < controls.length; index += 1) {
                const control = controls[index];
                const isLastControl = index === controls.length - 1;
                const segmentEnd = isLastControl
                    ? { x: end.x, y: end.y }
                    : {
                          x: (controls[index].x + controls[index + 1].x) / 2,
                          y: (controls[index].y + controls[index + 1].y) / 2
                      };

                target.quadraticCurveTo(
                    control.x,
                    control.y,
                    segmentEnd.x,
                    segmentEnd.y
                );
            }
        }

        currentIndex = nextIndex;
        if (currentIndex === 0) {
            break;
        }
    }

    return startIdx;
}

export function calculateGlyphPathBounds(pathData: {
    nodes?: Unsafe[];
    closed?: boolean;
    format_specific?: Record<string, unknown>;
}): GlyphBounds | null {
    if (!pathData?.nodes) {
        return null;
    }

    const nodes = pathData.nodes as Babelfont.Node[];
    if (!Array.isArray(nodes) || nodes.length === 0) {
        return null;
    }

    const penExpanded = expandPenPathContours(
        nodes as any,
        Boolean(pathData.closed),
        pathData.format_specific
    );
    if (penExpanded && penExpanded.length > 0) {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const contour of penExpanded) {
            const cb = calculateGlyphPathBounds({
                nodes: contour.nodes,
                closed: contour.closed
            });
            if (!cb) continue;
            if (cb.minX < minX) minX = cb.minX;
            if (cb.minY < minY) minY = cb.minY;
            if (cb.maxX > maxX) maxX = cb.maxX;
            if (cb.maxY > maxY) maxY = cb.maxY;
        }
        if (Number.isFinite(minX)) {
            return {
                minX,
                minY,
                maxX,
                maxY,
                width: maxX - minX,
                height: maxY - minY
            };
        }
    }

    const onCurveIndices = nodes
        .map((node, index) => ({ node, index }))
        .filter(({ node }) => isOnCurve(node));
    if (onCurveIndices.length === 0) {
        return null;
    }

    const segmentCount =
        pathData.closed === false
            ? onCurveIndices.length - 1
            : onCurveIndices.length;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    const includePoint = (x: number, y: number) => {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
    };

    for (let segmentIndex = 0; segmentIndex < segmentCount; segmentIndex++) {
        const current = onCurveIndices[segmentIndex];
        const next = onCurveIndices[(segmentIndex + 1) % onCurveIndices.length];
        if (
            !next ||
            (!pathData.closed && segmentIndex === onCurveIndices.length - 1)
        ) {
            continue;
        }

        const controls: Babelfont.Node[] = [];
        let cursor = (current.index + 1) % nodes.length;
        while (cursor !== next.index) {
            const node = nodes[cursor];
            if (node) {
                controls.push(node);
            }
            cursor = (cursor + 1) % nodes.length;
            if (!pathData.closed && cursor === 0) {
                break;
            }
        }

        if (controls.length === 0) {
            includePoint(current.node.x, current.node.y);
            includePoint(next.node.x, next.node.y);
            continue;
        }

        const nextNodeType = getGlyphNodeType(next.node);
        if (
            controls.length >= 2 &&
            (nextNodeType === 'c' || nextNodeType === 'curve')
        ) {
            const p0 = current.node;
            const p1 = controls[0];
            const p2 = controls[1];
            const p3 = next.node;
            includePoint(p0.x, p0.y);
            includePoint(p3.x, p3.y);
            for (const t of [
                ...collectCubicExtrema(p0.x, p1.x, p2.x, p3.x),
                ...collectCubicExtrema(p0.y, p1.y, p2.y, p3.y)
            ]) {
                includePoint(
                    calculateCubicAt(p0.x, p1.x, p2.x, p3.x, t),
                    calculateCubicAt(p0.y, p1.y, p2.y, p3.y, t)
                );
            }
            continue;
        }

        const quadraticEndpoints = [current.node, ...controls, next.node];
        for (let index = 0; index < controls.length; index += 1) {
            const control = controls[index];
            const isLastControl = index === controls.length - 1;
            const segmentEnd = isLastControl
                ? { x: next.node.x, y: next.node.y }
                : {
                      x:
                          (quadraticEndpoints[index + 1].x +
                              quadraticEndpoints[index + 2].x) /
                          2,
                      y:
                          (quadraticEndpoints[index + 1].y +
                              quadraticEndpoints[index + 2].y) /
                          2
                  };
            const segmentStart =
                index === 0
                    ? { x: current.node.x, y: current.node.y }
                    : {
                          x: (quadraticEndpoints[index].x + control.x) / 2,
                          y: (quadraticEndpoints[index].y + control.y) / 2
                      };

            includePoint(segmentStart.x, segmentStart.y);
            includePoint(segmentEnd.x, segmentEnd.y);
            for (const t of [
                ...collectQuadraticExtrema(
                    segmentStart.x,
                    control.x,
                    segmentEnd.x
                ),
                ...collectQuadraticExtrema(
                    segmentStart.y,
                    control.y,
                    segmentEnd.y
                )
            ]) {
                includePoint(
                    calculateQuadraticAt(
                        segmentStart.x,
                        control.x,
                        segmentEnd.x,
                        t
                    ),
                    calculateQuadraticAt(
                        segmentStart.y,
                        control.y,
                        segmentEnd.y,
                        t
                    )
                );
            }
        }
    }

    if (!Number.isFinite(minX)) {
        for (const { node } of onCurveIndices) {
            includePoint(node.x, node.y);
        }
    }

    return boundsFromMinMax(minX, minY, maxX, maxY);
}

export type FlattenedGlyphPath = {
    nodes: Unsafe[];
    closed: boolean;
};

export type ComponentShapeResolver = (component: { reference?: string }) =>
    | {
          shapes?: Unsafe[] | null;
          resolve?: ComponentShapeResolver;
      }
    | null
    | undefined;

export type FlattenShapesOptions = {
    /**
     * Used when a component has no pre-populated layerData.
     * `resolve` replaces the resolver for shapes returned from that component,
     * so deeper references are looked up from the component's own drawing.
     */
    resolveComponentShapes?: ComponentShapeResolver;
    /** Fall back to stand-in contours when a component contributes no paths. */
    useStandIns?: boolean;
};

function componentDataOf(shape: Unsafe): Unsafe | null {
    if (!shape || typeof shape !== 'object') {
        return null;
    }
    if ('reference' in shape) {
        return shape;
    }
    if (
        'Component' in shape &&
        shape.Component &&
        typeof shape.Component === 'object'
    ) {
        return shape.Component;
    }
    return null;
}

function pathDataOf(shape: Unsafe): {
    nodes: Unsafe[];
    closed: boolean;
    format_specific?: Record<string, unknown>;
} | null {
    if (!shape || typeof shape !== 'object') {
        return null;
    }
    const wrapped =
        'Path' in shape && shape.Path
            ? shape.Path
            : 'Contour' in shape && shape.Contour
              ? shape.Contour
              : 'nodes' in shape
                ? shape
                : null;
    const nodes = wrapped?.nodes;
    if (!Array.isArray(nodes) || nodes.length === 0) {
        return null;
    }
    return {
        nodes,
        closed: wrapped.closed !== false,
        ...(wrapped.format_specific !== undefined
            ? { format_specific: wrapped.format_specific }
            : {})
    };
}

/**
 * Flatten paths and nested components into paths in the parent transform's space.
 * Component geometry comes from layerData.shapes when present, otherwise from
 * resolveComponentShapes, otherwise from stand-in contours when requested.
 */
export function flattenShapesToPaths(
    shapes: Unsafe[] | undefined,
    parentTransform: number[] = createIdentityAffine(),
    options: FlattenShapesOptions = {}
): FlattenedGlyphPath[] {
    const flattened: FlattenedGlyphPath[] = [];
    if (!Array.isArray(shapes)) {
        return flattened;
    }

    for (const shape of shapes) {
        const componentData = componentDataOf(shape);
        if (componentData && 'reference' in componentData) {
            const composed = multiplyAffineTransforms(
                parentTransform,
                normalizeAffineTransform(
                    componentData.transform || createIdentityDecomposedAffine()
                )
            );
            const drawingData = componentData.layerData;
            const before = flattened.length;
            if (drawingData && typeof drawingData === 'object') {
                flattened.push(
                    ...flattenShapesToPaths(
                        drawingData.shapes as Unsafe[] | undefined,
                        composed,
                        options
                    )
                );
            } else if (options.resolveComponentShapes) {
                const resolved = options.resolveComponentShapes(componentData);
                const nested = resolved?.shapes;
                if (Array.isArray(nested) && nested.length > 0) {
                    flattened.push(
                        ...flattenShapesToPaths(nested, composed, {
                            ...options,
                            resolveComponentShapes:
                                resolved?.resolve ||
                                options.resolveComponentShapes
                        })
                    );
                }
            }
            if (flattened.length === before && options.useStandIns) {
                const reference =
                    typeof componentData.reference === 'string'
                        ? componentData.reference
                        : '';
                const standIn = reference
                    ? glyphStandInContours?.(reference)
                    : null;
                if (standIn?.length) {
                    for (const contour of standIn) {
                        if (!contour.nodes?.length) {
                            continue;
                        }
                        flattened.push({
                            nodes: contour.nodes.map((node) =>
                                transformNode(node, composed)
                            ),
                            closed: contour.closed !== false
                        });
                    }
                }
            }
            continue;
        }

        const pathData = pathDataOf(shape);
        if (!pathData) {
            continue;
        }
        const clonedPathFs = cloneNonEmptyFormatSpecific(
            pathData.format_specific
        );
        flattened.push({
            nodes: pathData.nodes.map((node) =>
                transformNode(node, parentTransform)
            ),
            closed: pathData.closed,
            ...(clonedPathFs !== undefined
                ? { format_specific: clonedPathFs }
                : {})
        });
    }

    return flattened;
}

export function calculateGlyphShapeBounds(
    shapes: Unsafe[] | undefined,
    parentTransform: number[] = IDENTITY_AFFINE as unknown as number[]
): GlyphBounds | null {
    const paths = flattenShapesToPaths(shapes, parentTransform, {
        useStandIns: true
    });
    if (paths.length === 0) {
        return null;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const path of paths) {
        const bounds = calculateGlyphPathBounds(path);
        if (!bounds) {
            continue;
        }
        minX = Math.min(minX, bounds.minX);
        minY = Math.min(minY, bounds.minY);
        maxX = Math.max(maxX, bounds.maxX);
        maxY = Math.max(maxY, bounds.maxY);
    }

    return boundsFromMinMax(minX, minY, maxX, maxY);
}

export type SegmentPoint = {
    x: number;
    y: number;
};

export type PathSegmentDescriptor = {
    segmentId: number;
    type: 'line' | 'quadratic' | 'cubic';
    points: SegmentPoint[];
    startNodeIndex: number;
    endNodeIndex: number;
    controlNodeIndices: number[];
    runStartNodeIndex: number;
    runEndNodeIndex: number;
    runControlNodeIndices: number[];
    segmentIndexInRun: number;
    wrapsAround: boolean;
};

export type BatchTrackedNode = Babelfont.Node & {
    __batchDeleteOrigins?: number[];
};

function cloneSegmentPoint(point: SegmentPoint): SegmentPoint {
    return { x: point.x, y: point.y };
}

export function cloneNodeData<T extends Babelfont.Node>(
    node: T,
    overrides: Partial<T> = {}
): T {
    const merged = {
        ...node,
        ...overrides
    };
    const fs = (merged as { format_specific?: unknown }).format_specific;
    if (fs && typeof fs === 'object' && !Array.isArray(fs)) {
        (
            merged as { format_specific?: Record<string, unknown> }
        ).format_specific = cloneFormatSpecificObject(
            fs as Record<string, unknown>
        );
    }
    return merged;
}

type FormatSpecific = Record<string, unknown>;
const isDict = (value: unknown): value is FormatSpecific =>
    !!value && typeof value === 'object' && !Array.isArray(value);
/** How a path is drawn: these keys only make sense together. */
const DRAWN_KEYS = [
    'strokeWidth',
    'strokeHeight',
    'strokePos',
    'lineCapStart',
    'lineCapEnd',
    'lineJoin',
    PEN_DATA_KEY
];

/**
 * When two objects become one, the data of the first wins, and what only the
 * second has is added. Glyphs keeps the data of many apps in two dicts, so
 * those are joined by key as well.
 */
function joinFormatSpecific(first: unknown, second: unknown): FormatSpecific {
    const [kept, added] = [first, second].map(
        (data) => cloneNonEmptyFormatSpecific(data) ?? {}
    );
    const joined = { ...added, ...kept };
    for (const key of [GLYPHS_ATTR_KEY, GLYPHS_USER_DATA_KEY])
        if (isDict(kept[key]) && isDict(added[key]))
            joined[key] = { ...added[key], ...kept[key] };
    return joined;
}

/**
 * The node that stays when an endpoint is put on another one: it keeps its
 * own data. Its pen points belong to the segment that ends in it, so they
 * come from the endpoint that ended it.
 */
function joinEndpoints<T extends Babelfont.Node>(
    stays: T,
    goes: T,
    segmentEnd: T
): T {
    const data = joinFormatSpecific(
        stays.format_specific,
        goes.format_specific
    );
    const penPoints = (
        segmentEnd.format_specific?.[GLYPHS_USER_DATA_KEY] as
            FormatSpecific | undefined
    )?.[PEN_POINTS_KEY];
    if (penPoints)
        data[GLYPHS_USER_DATA_KEY] = {
            ...(data[GLYPHS_USER_DATA_KEY] as FormatSpecific),
            [PEN_POINTS_KEY]: penPoints
        };
    return cloneNodeData(
        stays,
        (Object.keys(data).length
            ? { format_specific: data }
            : {}) as Partial<T>
    );
}

export type OpenPathPart = {
    nodes: Babelfont.Node[];
    edge: 'start' | 'end';
    format_specific?: unknown;
};

/**
 * The data of the path two open paths become. The first path’s data wins; its
 * stroke or pen counts as one setting, so the second path’s is only taken
 * when the first has neither. Two pen paths both keep their pen points.
 */
export function joinOpenPathData(
    first: OpenPathPart,
    second: OpenPathPart,
    joinedNodes: Babelfont.Node[],
    boundaryNodeIndex: number
): FormatSpecific | undefined {
    const drawn = (data: FormatSpecific): boolean =>
        pathHasPenFlag(data) ||
        [data, data[GLYPHS_ATTR_KEY]].some(
            (dict) => isDict(dict) && Number(dict.strokeWidth) > 0
        );
    const [ours, theirs] = [first, second].map(
        ({ format_specific }) =>
            cloneNonEmptyFormatSpecific(format_specific) ?? {}
    );
    const undrawn = drawn(ours) ? theirs : drawn(theirs) ? ours : null;
    const pens = [ours, theirs].map((data) => readPathPenData(data));
    for (const dict of [undrawn, undrawn?.[GLYPHS_ATTR_KEY]])
        if (isDict(dict)) for (const key of DRAWN_KEYS) delete dict[key];
    const joined = joinFormatSpecific(ours, theirs);
    const pen = readPathPenData(joined);
    if (!pen) return Object.keys(joined).length ? joined : undefined;

    const spread = (
        data: PathPenData | null,
        { nodes }: OpenPathPart,
        isReversed: boolean
    ): PathPenData | null =>
        data &&
        syncPenPointsForNodeMutation(
            isReversed
                ? { ...data, penPoints: data.penPoints.map(turnPenPoint) }
                : data,
            nodes,
            false,
            joinedNodes,
            false
        );
    // The first path’s endpoint became the second’s.
    const end = first.edge === 'start' ? 0 : first.nodes.length - 1;
    const { id } = joinedNodes[boundaryNodeIndex];
    const nodes = first.nodes.map((node, index) =>
        index === end ? { ...node, id } : node
    );
    const ownPoints = spread(
        pens[0],
        { ...first, nodes },
        first.edge === 'start'
    );
    const theirPoints = spread(pens[1], second, second.edge === 'end');
    // One pen point for each on-curve node, in order.
    const ownCount = joinedNodes
        .slice(0, boundaryNodeIndex + 1)
        .filter((node) => !isOffCurveNodeType(node.nodetype)).length;
    const penPoints =
        ownPoints && theirPoints
            ? [
                  ...ownPoints.penPoints.slice(0, ownCount),
                  ...theirPoints.penPoints.slice(ownCount)
              ]
            : (ownPoints ?? theirPoints)!.penPoints;
    const ids = new Set<string>();
    return writePathPenDataToFormatSpecific(joined, {
        ...(ownPoints ?? theirPoints)!,
        defaultWidth: pen.defaultWidth,
        penPoints: penPoints.map((point) => {
            // Two paths may use the same id, a copied one for example.
            const id = ids.has(point.id) ? generatePenId('pp') : point.id;
            ids.add(id);
            return { ...point, id };
        })
    });
}

/** A pen point of a path that runs the other way: its sides change places. */
const turnPenPoint = (point: PenPointData): PenPointData => {
    const { tensionIn, tensionOut, leftWidthIn, rightWidthIn, ...rest } = point;
    return {
        ...rest,
        leftWidth: rightWidthIn ?? point.rightWidth,
        rightWidth: leftWidthIn ?? point.leftWidth,
        ...(leftWidthIn === undefined && rightWidthIn === undefined
            ? {}
            : { leftWidthIn: point.rightWidth, rightWidthIn: point.leftWidth }),
        ...(tensionOut === undefined ? {} : { tensionIn: tensionOut }),
        ...(tensionIn === undefined ? {} : { tensionOut: tensionIn })
    };
};

function midpoint(left: SegmentPoint, right: SegmentPoint): SegmentPoint {
    return {
        x: (left.x + right.x) / 2,
        y: (left.y + right.y) / 2
    };
}

function subtractPoints(left: SegmentPoint, right: SegmentPoint): SegmentPoint {
    return {
        x: left.x - right.x,
        y: left.y - right.y
    };
}

function scalePoint(point: SegmentPoint, scalar: number): SegmentPoint {
    return {
        x: point.x * scalar,
        y: point.y * scalar
    };
}

function addPoints(left: SegmentPoint, right: SegmentPoint): SegmentPoint {
    return {
        x: left.x + right.x,
        y: left.y + right.y
    };
}

function pointLengthSquared(point: SegmentPoint): number {
    return point.x * point.x + point.y * point.y;
}

function dotPoints(left: SegmentPoint, right: SegmentPoint): number {
    return left.x * right.x + left.y * right.y;
}

function crossPoints(left: SegmentPoint, right: SegmentPoint): number {
    return left.x * right.y - left.y * right.x;
}

function pointDistanceSquared(left: SegmentPoint, right: SegmentPoint): number {
    return pointLengthSquared(subtractPoints(left, right));
}

function normalizePoint(
    point: SegmentPoint,
    fallback: SegmentPoint
): SegmentPoint {
    const pointLength = Math.hypot(point.x, point.y);
    if (pointLength > 0.000001) {
        return {
            x: point.x / pointLength,
            y: point.y / pointLength
        };
    }
    const fallbackLength = Math.hypot(fallback.x, fallback.y);
    if (fallbackLength > 0.000001) {
        return {
            x: fallback.x / fallbackLength,
            y: fallback.y / fallbackLength
        };
    }
    return { x: 1, y: 0 };
}

function getNodePoint(node: Unsafe): SegmentPoint {
    return { x: node.x, y: node.y };
}

function splitSegmentPoints(
    points: SegmentPoint[],
    t: number
): [SegmentPoint[], SegmentPoint[]] {
    const normalizedT = clampUnitInterval(t);
    if (points.length === 2) {
        const splitPoint = lerpPoint(points[0], points[1], normalizedT);
        return [
            [cloneSegmentPoint(points[0]), splitPoint],
            [splitPoint, cloneSegmentPoint(points[1])]
        ];
    }
    const split = new Bezier(points).split(normalizedT);
    return [
        split.left.points.map(({ x, y }: SegmentPoint) => ({ x, y })),
        split.right.points.map(({ x, y }: SegmentPoint) => ({ x, y }))
    ];
}

export function buildPathSegmentDescriptors(pathData: {
    nodes: Unsafe[];
    closed?: boolean;
}): PathSegmentDescriptor[] {
    const segments: PathSegmentDescriptor[] = [];
    if (!pathData.nodes || pathData.nodes.length < 2) return segments;
    const nodes = pathData.nodes;
    const closed = pathData.closed !== false;
    const getNodeType = (node: Unsafe): string => {
        return (node.type || node.nodetype || '').toString().toLowerCase();
    };
    const isOffCurve = (node: Unsafe): boolean => {
        const type = getNodeType(node);
        return type === 'o' || type === 'offcurve';
    };
    const isOnCurve = (node: Unsafe): boolean => !isOffCurve(node);
    let startIdx = 0;
    if (closed) {
        for (let i = 0; i < nodes.length; i++) {
            if (isOnCurve(nodes[i])) {
                startIdx = i;
                break;
            }
        }
    }
    let i = startIdx;
    let processedCount = 0;
    const maxNodes = closed ? nodes.length : nodes.length - 1;
    let segmentId = 0;
    while (processedCount < maxNodes) {
        const currentIdx = i % nodes.length;
        const current = nodes[currentIdx];
        if (!isOnCurve(current)) {
            i++;
            processedCount++;
            continue;
        }
        const offcurveNodeIndices: number[] = [];
        let j = currentIdx + 1;
        let offcurveCount = 0;
        let endNodeIndex: number | null = null;
        while (offcurveCount < nodes.length) {
            if (j >= nodes.length && !closed) break;
            const candidateIndex =
                ((j % nodes.length) + nodes.length) % nodes.length;
            const candidate = nodes[candidateIndex];
            if (isOffCurve(candidate)) {
                offcurveNodeIndices.push(candidateIndex);
                j++;
                offcurveCount++;
                continue;
            }
            endNodeIndex = candidateIndex;
            break;
        }
        if (endNodeIndex === null) break;
        const startPoint = getNodePoint(current);
        const endPoint = getNodePoint(nodes[endNodeIndex]);
        const controlPoints = offcurveNodeIndices.map((index) =>
            getNodePoint(nodes[index])
        );
        const endType = getNodeType(nodes[endNodeIndex]);
        const wrapsAround = closed && endNodeIndex <= currentIdx;
        if (controlPoints.length === 0) {
            segments.push({
                segmentId: segmentId++,
                type: 'line',
                points: [startPoint, endPoint],
                startNodeIndex: currentIdx,
                endNodeIndex,
                controlNodeIndices: [],
                runStartNodeIndex: currentIdx,
                runEndNodeIndex: endNodeIndex,
                runControlNodeIndices: [],
                segmentIndexInRun: 0,
                wrapsAround
            });
        } else if (endType === 'curve' && controlPoints.length === 2) {
            segments.push({
                segmentId: segmentId++,
                type: 'cubic',
                points: [startPoint, ...controlPoints, endPoint],
                startNodeIndex: currentIdx,
                endNodeIndex,
                controlNodeIndices: [...offcurveNodeIndices],
                runStartNodeIndex: currentIdx,
                runEndNodeIndex: endNodeIndex,
                runControlNodeIndices: [...offcurveNodeIndices],
                segmentIndexInRun: 0,
                wrapsAround
            });
        } else {
            let segmentStartPoint = startPoint;
            const runEndPoints = controlPoints.map((controlPoint, index) =>
                index === controlPoints.length - 1
                    ? endPoint
                    : midpoint(controlPoint, controlPoints[index + 1])
            );
            for (
                let controlIndex = 0;
                controlIndex < controlPoints.length;
                controlIndex++
            ) {
                const segmentEndPoint = runEndPoints[controlIndex];
                segments.push({
                    segmentId: segmentId++,
                    type: 'quadratic',
                    points: [
                        cloneSegmentPoint(segmentStartPoint),
                        cloneSegmentPoint(controlPoints[controlIndex]),
                        cloneSegmentPoint(segmentEndPoint)
                    ],
                    startNodeIndex: currentIdx,
                    endNodeIndex,
                    controlNodeIndices: [offcurveNodeIndices[controlIndex]],
                    runStartNodeIndex: currentIdx,
                    runEndNodeIndex: endNodeIndex,
                    runControlNodeIndices: [...offcurveNodeIndices],
                    segmentIndexInRun: controlIndex,
                    wrapsAround
                });
                segmentStartPoint = segmentEndPoint;
            }
        }
        i += 1 + offcurveCount;
        processedCount += 1 + offcurveCount;
        if (processedCount > nodes.length * 2) break;
    }
    return segments;
}

function replaceSegmentRunInNodeArray(
    nodes: Babelfont.Node[],
    descriptor: PathSegmentDescriptor,
    replacementNodes: Babelfont.Node[],
    insertedNodeOffset: number,
    closed: boolean
): { nodes: Babelfont.Node[]; insertedNodeIndex: number } {
    const clonedNodes = nodes.map((node) => cloneNodeData(node));
    if (closed && descriptor.wrapsAround) {
        const rotatedNodes = [
            ...clonedNodes.slice(descriptor.runStartNodeIndex),
            ...clonedNodes.slice(0, descriptor.runStartNodeIndex)
        ];
        const rotatedRunEndIndex =
            clonedNodes.length -
            descriptor.runStartNodeIndex +
            descriptor.runEndNodeIndex;
        // With one on-curve point the segment starts where it ends, and the
        // replacement brings that point along.
        const start =
            descriptor.runStartNodeIndex === descriptor.runEndNodeIndex
                ? []
                : [rotatedNodes[0]];
        const nextNodes = [
            ...start,
            ...replacementNodes,
            ...rotatedNodes.slice(rotatedRunEndIndex + 1)
        ];
        const restoredStartIndex = start.length + replacementNodes.length - 1;
        const restoredNodes = [
            ...nextNodes.slice(restoredStartIndex),
            ...nextNodes.slice(0, restoredStartIndex)
        ];
        const insertedNodeIndex =
            (((start.length + insertedNodeOffset - restoredStartIndex) %
                restoredNodes.length) +
                restoredNodes.length) %
            restoredNodes.length;
        return {
            nodes: normalizePathNodeArray(restoredNodes, true),
            insertedNodeIndex
        };
    }
    const nextNodes = [
        ...clonedNodes.slice(0, descriptor.runStartNodeIndex + 1),
        ...replacementNodes,
        ...clonedNodes.slice(descriptor.runEndNodeIndex + 1)
    ];
    return {
        nodes: closed ? normalizePathNodeArray(nextNodes, true) : nextNodes,
        insertedNodeIndex: descriptor.runStartNodeIndex + 1 + insertedNodeOffset
    };
}

export function buildInsertedSegmentNodeArray(
    nodes: Babelfont.Node[],
    descriptor: PathSegmentDescriptor,
    t: number,
    closed: boolean
): { nodes: Babelfont.Node[]; insertedNodeIndex: number } {
    const normalizedT = clampUnitInterval(t);
    if (descriptor.type === 'line') {
        const splitPoint = lerpPoint(
            descriptor.points[0],
            descriptor.points[1],
            normalizedT
        );
        const replacementNodes = [
            {
                x: splitPoint.x,
                y: splitPoint.y,
                nodetype: 'Line' as Babelfont.NodeType
            },
            cloneNodeData(nodes[descriptor.runEndNodeIndex])
        ];
        return replaceSegmentRunInNodeArray(
            nodes,
            descriptor,
            replacementNodes,
            0,
            closed
        );
    }
    if (descriptor.type === 'cubic') {
        const [leftPoints, rightPoints] = splitSegmentPoints(
            descriptor.points,
            normalizedT
        );
        const replacementNodes = [
            {
                x: leftPoints[1].x,
                y: leftPoints[1].y,
                nodetype: 'OffCurve' as Babelfont.NodeType
            },
            {
                x: leftPoints[2].x,
                y: leftPoints[2].y,
                nodetype: 'OffCurve' as Babelfont.NodeType
            },
            {
                x: leftPoints[3].x,
                y: leftPoints[3].y,
                nodetype: 'Curve' as Babelfont.NodeType,
                smooth: true
            },
            {
                x: rightPoints[1].x,
                y: rightPoints[1].y,
                nodetype: 'OffCurve' as Babelfont.NodeType
            },
            {
                x: rightPoints[2].x,
                y: rightPoints[2].y,
                nodetype: 'OffCurve' as Babelfont.NodeType
            },
            cloneNodeData(nodes[descriptor.runEndNodeIndex], {
                x: rightPoints[3].x,
                y: rightPoints[3].y,
                nodetype: 'Curve' as Babelfont.NodeType
            })
        ];
        return replaceSegmentRunInNodeArray(
            nodes,
            descriptor,
            replacementNodes,
            2,
            closed
        );
    }
    const explicitRunNodes = expandQuadraticRunToExplicitNodes(
        nodes,
        descriptor
    );
    const targetPairIndex = descriptor.segmentIndexInRun * 2;
    const [leftPoints, rightPoints] = splitSegmentPoints(
        descriptor.points,
        normalizedT
    );
    const explicitEndNode = explicitRunNodes[targetPairIndex + 1];
    explicitRunNodes.splice(
        targetPairIndex,
        2,
        {
            x: leftPoints[1].x,
            y: leftPoints[1].y,
            nodetype: 'OffCurve' as Babelfont.NodeType
        },
        {
            x: leftPoints[2].x,
            y: leftPoints[2].y,
            nodetype: 'QCurve' as Babelfont.NodeType,
            smooth: true
        },
        {
            x: rightPoints[1].x,
            y: rightPoints[1].y,
            nodetype: 'OffCurve' as Babelfont.NodeType
        },
        cloneNodeData(explicitEndNode, {
            x: rightPoints[2].x,
            y: rightPoints[2].y,
            nodetype: 'QCurve' as Babelfont.NodeType
        })
    );
    return replaceSegmentRunInNodeArray(
        nodes,
        descriptor,
        explicitRunNodes,
        targetPairIndex + 1,
        closed
    );
}

function expandQuadraticRunToExplicitNodes(
    nodes: Babelfont.Node[],
    descriptor: PathSegmentDescriptor
): Babelfont.Node[] {
    const runControlPoints = descriptor.runControlNodeIndices.map((index) =>
        getNodePoint(nodes[index])
    );
    const explicitRunEndPoints = runControlPoints.map((controlPoint, index) =>
        index === runControlPoints.length - 1
            ? getNodePoint(nodes[descriptor.runEndNodeIndex])
            : midpoint(controlPoint, runControlPoints[index + 1])
    );
    const explicitRunNodes: Babelfont.Node[] = [];
    for (let index = 0; index < runControlPoints.length; index++) {
        explicitRunNodes.push({
            x: runControlPoints[index].x,
            y: runControlPoints[index].y,
            nodetype: 'OffCurve' as Babelfont.NodeType
        });
        explicitRunNodes.push(
            index === runControlPoints.length - 1
                ? cloneNodeData(nodes[descriptor.runEndNodeIndex], {
                      x: explicitRunEndPoints[index].x,
                      y: explicitRunEndPoints[index].y,
                      nodetype: 'QCurve' as Babelfont.NodeType
                  })
                : {
                      x: explicitRunEndPoints[index].x,
                      y: explicitRunEndPoints[index].y,
                      nodetype: 'QCurve' as Babelfont.NodeType,
                      smooth: true
                  }
        );
    }
    return explicitRunNodes;
}

function buildLineCollapsedSegmentNodeArray(
    nodes: Babelfont.Node[],
    descriptor: PathSegmentDescriptor,
    closed: boolean
): Babelfont.Node[] {
    const clonedNodes = nodes.map((node) => cloneNodeData(node));
    if (descriptor.type === 'cubic') {
        return replaceSegmentRunInNodeArray(
            clonedNodes,
            descriptor,
            [
                cloneNodeData(clonedNodes[descriptor.runEndNodeIndex], {
                    x: descriptor.points[3].x,
                    y: descriptor.points[3].y,
                    nodetype: 'Line' as Babelfont.NodeType,
                    smooth: false
                })
            ],
            0,
            closed
        ).nodes;
    }
    const explicitRunNodes = expandQuadraticRunToExplicitNodes(
        clonedNodes,
        descriptor
    );
    const targetPairIndex = descriptor.segmentIndexInRun * 2;
    const segmentEndNode = explicitRunNodes[targetPairIndex + 1];
    explicitRunNodes.splice(
        targetPairIndex,
        2,
        cloneNodeData(segmentEndNode, {
            x: descriptor.points[2].x,
            y: descriptor.points[2].y,
            nodetype: 'Line' as Babelfont.NodeType,
            smooth: false
        })
    );
    return replaceSegmentRunInNodeArray(
        clonedNodes,
        descriptor,
        explicitRunNodes,
        0,
        closed
    ).nodes;
}

export function buildLineCurvedSegmentNodeArray(
    nodes: Babelfont.Node[],
    descriptor: PathSegmentDescriptor,
    closed: boolean
): Babelfont.Node[] | null {
    if (descriptor.type !== 'line') return null;
    const clonedNodes = nodes.map((node) => cloneNodeData(node));
    clonedNodes[descriptor.runStartNodeIndex] = cloneNodeData(
        clonedNodes[descriptor.runStartNodeIndex],
        {
            smooth: false
        }
    );
    const firstHandle = lerpPoint(
        descriptor.points[0],
        descriptor.points[1],
        1 / 3
    );
    const secondHandle = lerpPoint(
        descriptor.points[0],
        descriptor.points[1],
        2 / 3
    );
    return replaceSegmentRunInNodeArray(
        clonedNodes,
        descriptor,
        [
            {
                x: firstHandle.x,
                y: firstHandle.y,
                nodetype: 'OffCurve' as Babelfont.NodeType
            },
            {
                x: secondHandle.x,
                y: secondHandle.y,
                nodetype: 'OffCurve' as Babelfont.NodeType
            },
            cloneNodeData(clonedNodes[descriptor.runEndNodeIndex], {
                x: descriptor.points[1].x,
                y: descriptor.points[1].y,
                nodetype: 'Curve' as Babelfont.NodeType,
                smooth: false
            })
        ],
        2,
        closed
    ).nodes;
}

function intersectLines(
    originA: SegmentPoint,
    targetA: SegmentPoint,
    originB: SegmentPoint,
    targetB: SegmentPoint
): SegmentPoint | null {
    const directionA = subtractPoints(targetA, originA);
    const directionB = subtractPoints(targetB, originB);
    const denominator = crossPoints(directionA, directionB);
    if (Math.abs(denominator) < 0.000001) return null;
    const delta = subtractPoints(originB, originA);
    const ratio = crossPoints(delta, directionB) / denominator;
    return addPoints(originA, scalePoint(directionA, ratio));
}

function computeCollinearRatio(
    start: SegmentPoint,
    end: SegmentPoint,
    point: SegmentPoint
): number | null {
    const direction = subtractPoints(end, start);
    const lengthSquared = pointLengthSquared(direction);
    if (lengthSquared < 0.000001) return null;
    return dotPoints(subtractPoints(point, start), direction) / lengthSquared;
}

function pointsAreClose(
    left: SegmentPoint,
    right: SegmentPoint,
    epsilon = 0.0001
): boolean {
    return pointDistanceSquared(left, right) <= epsilon * epsilon;
}

function curveHasInteriorInflection(points: SegmentPoint[]): boolean {
    const inflections = new Bezier(points).inflections();
    return inflections.some((t) => t > 0.000001 && t < 0.999999);
}

function sanitizeMergedCubicWithFixedDirections(
    start: SegmentPoint,
    end: SegmentPoint,
    startDirection: SegmentPoint,
    endDirection: SegmentPoint,
    startHandleLength: number,
    endHandleLength: number
): SegmentPoint[] {
    const minimumHandleLength = 0.0001;
    const baseStartHandleLength = Math.max(
        startHandleLength,
        minimumHandleLength
    );
    const baseEndHandleLength = Math.max(endHandleLength, minimumHandleLength);
    const scales = [1, 0.9, 0.75, 0.6, 0.45, 0.3, 0.2, 0.1, 0.05, 0.01];
    let bestCandidate: SegmentPoint[] | null = null;
    let bestScore = -Infinity;
    for (const startScale of scales) {
        for (const endScale of scales) {
            const nextStartHandleLength = Math.max(
                baseStartHandleLength * startScale,
                minimumHandleLength
            );
            const nextEndHandleLength = Math.max(
                baseEndHandleLength * endScale,
                minimumHandleLength
            );
            const candidate = [
                start,
                addPoints(
                    start,
                    scalePoint(startDirection, nextStartHandleLength)
                ),
                addPoints(end, scalePoint(endDirection, nextEndHandleLength)),
                end
            ];
            const startHandle = candidate[1];
            const endHandle = candidate[2];
            const hasBadEndpointCollision =
                pointsAreClose(startHandle, end) ||
                pointsAreClose(endHandle, start);
            if (
                !hasBadEndpointCollision &&
                !curveHasInteriorInflection(candidate)
            ) {
                const score = nextStartHandleLength + nextEndHandleLength;
                if (score > bestScore) {
                    bestCandidate = candidate;
                    bestScore = score;
                }
            }
        }
    }
    if (bestCandidate) return bestCandidate;
    return [
        start,
        addPoints(start, scalePoint(startDirection, minimumHandleLength)),
        addPoints(end, scalePoint(endDirection, minimumHandleLength)),
        end
    ];
}

function tryInvertCubicSplit(
    leftPoints: SegmentPoint[],
    rightPoints: SegmentPoint[]
): { points: SegmentPoint[]; t: number } | null {
    const start = leftPoints[0];
    const leftHandle = leftPoints[1];
    const leftBridge = leftPoints[2];
    const rightBridge = rightPoints[1];
    const rightHandle = rightPoints[2];
    const end = rightPoints[3];
    const midpointHandle = intersectLines(
        leftHandle,
        leftBridge,
        rightHandle,
        rightBridge
    );
    if (!midpointHandle) return null;
    const tCandidates = [
        computeCollinearRatio(leftHandle, midpointHandle, leftBridge),
        computeCollinearRatio(midpointHandle, rightHandle, rightBridge)
    ].filter(
        (value): value is number => value !== null && Number.isFinite(value)
    );
    if (!tCandidates.length) return null;
    const t = clampUnitInterval(
        tCandidates.reduce((sum, value) => sum + value, 0) / tCandidates.length
    );
    if (t <= 0.000001 || t >= 0.999999) return null;
    const originalControl1 = addPoints(
        start,
        scalePoint(subtractPoints(leftHandle, start), 1 / t)
    );
    const originalControl2 = addPoints(
        end,
        scalePoint(subtractPoints(rightHandle, end), 1 / (1 - t))
    );
    const mergedPoints = [start, originalControl1, originalControl2, end];
    const [reconstructedLeft, reconstructedRight] = splitSegmentPoints(
        mergedPoints,
        t
    );
    const reconstructionMatches =
        reconstructedLeft.length === leftPoints.length &&
        reconstructedRight.length === rightPoints.length &&
        reconstructedLeft.every((point, index) =>
            pointsAreClose(point, leftPoints[index], 0.05)
        ) &&
        reconstructedRight.every((point, index) =>
            pointsAreClose(point, rightPoints[index], 0.05)
        );
    if (!reconstructionMatches) return null;
    return { points: mergedPoints, t };
}

function evaluateCubicBezier(points: SegmentPoint[], t: number): SegmentPoint {
    const [p0, p1, p2, p3] = points;
    const u = 1 - t;
    const u2 = u * u;
    const u3 = u2 * u;
    const t2 = t * t;
    const t3 = t2 * t;
    return {
        x: u3 * p0.x + 3 * u2 * t * p1.x + 3 * u * t2 * p2.x + t3 * p3.x,
        y: u3 * p0.y + 3 * u2 * t * p1.y + 3 * u * t2 * p2.y + t3 * p3.y
    };
}

const DELETE_KEEPING_SHAPE_TOLERANCE = 1000;

function joinBez(
    leftPoints: SegmentPoint[],
    rightPoints: SegmentPoint[],
    tolerance: number
): SegmentPoint[] | null {
    const wasm = getRustDocBackend();
    if (!wasm?.core_join_cubics) return null;
    const raw = wasm.core_join_cubics(
        JSON.stringify(leftPoints),
        JSON.stringify(rightPoints),
        tolerance
    );
    return JSON.parse(raw) as SegmentPoint[] | null;
}

function fitCubicCurveToConnectedCubicsFallback(
    leftPoints: SegmentPoint[],
    rightPoints: SegmentPoint[]
): SegmentPoint[] {
    const start = leftPoints[0];
    const end = rightPoints[3];
    const fallbackDirection = subtractPoints(end, start);
    const startDirection = normalizePoint(
        subtractPoints(leftPoints[1], start),
        fallbackDirection
    );
    const endDirection = normalizePoint(
        subtractPoints(rightPoints[2], end),
        scalePoint(fallbackDirection, -1)
    );
    const numSamples = 24;
    let a00 = 0;
    let a01 = 0;
    let a11 = 0;
    let b0 = 0;
    let b1 = 0;
    for (let index = 1; index < numSamples; index++) {
        const t = index / numSamples;
        const targetPoint =
            t <= 0.5
                ? evaluateCubicBezier(leftPoints, t * 2)
                : evaluateCubicBezier(rightPoints, (t - 0.5) * 2);
        const oneMinusT = 1 - t;
        const basis1 = 3 * oneMinusT * oneMinusT * t;
        const basis2 = 3 * oneMinusT * t * t;
        const startWeight = oneMinusT * oneMinusT * (1 + 2 * t);
        const endWeight = t * t * (3 - 2 * t);
        const basePoint = {
            x: startWeight * start.x + endWeight * end.x,
            y: startWeight * start.y + endWeight * end.y
        };
        const residual = subtractPoints(targetPoint, basePoint);
        const startContribution = scalePoint(startDirection, basis1);
        const endContribution = scalePoint(endDirection, basis2);
        a00 += pointLengthSquared(startContribution);
        a01 +=
            startContribution.x * endContribution.x +
            startContribution.y * endContribution.y;
        a11 += pointLengthSquared(endContribution);
        b0 +=
            startContribution.x * residual.x + startContribution.y * residual.y;
        b1 += endContribution.x * residual.x + endContribution.y * residual.y;
    }
    const chordLength = Math.hypot(end.x - start.x, end.y - start.y);
    const fallbackLength = chordLength / 3;
    const determinant = a00 * a11 - a01 * a01;
    let startHandleLength = fallbackLength;
    let endHandleLength = fallbackLength;
    if (Math.abs(determinant) > 0.000001) {
        startHandleLength = (b0 * a11 - b1 * a01) / determinant;
        endHandleLength = (a00 * b1 - a01 * b0) / determinant;
    }
    startHandleLength = Math.max(0, startHandleLength);
    endHandleLength = Math.max(0, endHandleLength);
    if (startHandleLength === 0 && a11 > 0.000001)
        endHandleLength = Math.max(0, b1 / a11);
    if (endHandleLength === 0 && a00 > 0.000001)
        startHandleLength = Math.max(0, b0 / a00);
    return sanitizeMergedCubicWithFixedDirections(
        start,
        end,
        startDirection,
        endDirection,
        startHandleLength,
        endHandleLength
    );
}

function fitCubicCurveToConnectedCubics(
    leftPoints: SegmentPoint[],
    rightPoints: SegmentPoint[]
): SegmentPoint[] {
    const exactInverse = tryInvertCubicSplit(leftPoints, rightPoints);
    if (exactInverse) return exactInverse.points;
    const joined = joinBez(
        leftPoints,
        rightPoints,
        DELETE_KEEPING_SHAPE_TOLERANCE
    );
    if (joined) return joined;
    return fitCubicCurveToConnectedCubicsFallback(leftPoints, rightPoints);
}

function fitQuadraticCurveToConnectedQuadratics(
    leftPoints: SegmentPoint[],
    rightPoints: SegmentPoint[]
): SegmentPoint[] {
    const start = leftPoints[0];
    const end = rightPoints[2];
    const numSamples = 8;
    const samples: SegmentPoint[] = [];
    for (let index = 0; index <= numSamples; index++) {
        const t = index / numSamples;
        if (t < 0.5) samples.push(evaluateQuadraticBezier(leftPoints, t * 2));
        else samples.push(evaluateQuadraticBezier(rightPoints, (t - 0.5) * 2));
    }
    return [start, samples[Math.floor(samples.length / 2)], end];
}

function evaluateQuadraticBezier(
    points: SegmentPoint[],
    t: number
): SegmentPoint {
    const [p0, p1, p2] = points;
    const u = 1 - t;
    const u2 = u * u;
    const t2 = t * t;
    return {
        x: u2 * p0.x + 2 * u * t * p1.x + t2 * p2.x,
        y: u2 * p0.y + 2 * u * t * p1.y + t2 * p2.y
    };
}

function buildMergedSegmentNodeArray(
    nodes: Babelfont.Node[],
    leftDescriptor: PathSegmentDescriptor | null,
    rightDescriptor: PathSegmentDescriptor | null,
    deletedNodeIndex: number,
    closed: boolean
): Babelfont.Node[] | null {
    const clonedNodes = nodes.map((node) => cloneNodeData(node));
    // Case 1: No left segment (deleting first node in open path)
    if (!leftDescriptor) {
        if (!rightDescriptor) return null;
        // Just remove the node, the right segment becomes the start
        if (!closed && deletedNodeIndex === 0) {
            // Convert first on-curve node to Move
            const nextOnCurveIndex = findNextOnCurveNodeIndex(
                nodes,
                deletedNodeIndex
            );
            if (nextOnCurveIndex !== null) {
                clonedNodes[nextOnCurveIndex].nodetype =
                    'Move' as Babelfont.NodeType;
            }
        }
        return [
            ...clonedNodes.slice(0, deletedNodeIndex),
            ...clonedNodes.slice(deletedNodeIndex + 1)
        ];
    }
    // Case 2: No right segment (deleting last node in open path)
    if (!rightDescriptor) {
        // Just remove the node
        return [
            ...clonedNodes.slice(0, deletedNodeIndex),
            ...clonedNodes.slice(deletedNodeIndex + 1)
        ];
    }
    // Determine segment types
    const leftIsCurve =
        leftDescriptor.type === 'cubic' || leftDescriptor.type === 'quadratic';
    const rightIsCurve =
        rightDescriptor.type === 'cubic' ||
        rightDescriptor.type === 'quadratic';
    // Case 3: Line-Line -> Simple line
    if (!leftIsCurve && !rightIsCurve) {
        // Remove the deleted node and any off-curve nodes associated with it
        // The left segment end becomes the right segment end
        return [
            ...clonedNodes.slice(0, deletedNodeIndex),
            ...clonedNodes.slice(deletedNodeIndex + 1)
        ];
    }
    // With one other on-curve node, both segments run from it to it.
    const isWholePath =
        leftDescriptor.runStartNodeIndex === rightDescriptor.runEndNodeIndex;
    const nodesBefore = isWholePath
        ? []
        : clonedNodes.slice(0, leftDescriptor.runStartNodeIndex + 1);
    // Case 4: Line-Curve -> Convert to curve (keep right side's control points)
    if (!leftIsCurve && rightIsCurve) {
        const rightEndIdx = rightDescriptor.runEndNodeIndex;
        const rightStartIdx = rightDescriptor.runStartNodeIndex;
        const isCubic = rightDescriptor.type === 'cubic';
        // Keep the right side's control points and end node
        // The right side's nodes are from rightStartIdx+1 to rightEndIdx (inclusive)
        const newNodes: Babelfont.Node[] = [];
        // Add control points from the right side
        for (let i = rightStartIdx + 1; i <= rightEndIdx; i++) {
            const node = clonedNodes[i];
            if (i === rightEndIdx) {
                // End point - convert to Curve/QCurve
                newNodes.push(
                    cloneNodeData(node, {
                        nodetype: (isCubic
                            ? 'Curve'
                            : 'QCurve') as Babelfont.NodeType,
                        smooth: node.smooth
                    })
                );
            } else {
                // Control point
                newNodes.push(
                    cloneNodeData(node, {
                        nodetype: 'OffCurve' as Babelfont.NodeType
                    })
                );
            }
        }
        return [
            ...nodesBefore,
            ...newNodes,
            ...clonedNodes.slice(rightEndIdx + 1)
        ];
    }
    // Case 5: Curve-Line -> Convert to curve (keep left side's control points)
    if (leftIsCurve && !rightIsCurve) {
        const firstControlIdx = nodesBefore.length;
        const rightEndIdx = rightDescriptor.runEndNodeIndex;
        const leftEndIdx = leftDescriptor.endNodeIndex;
        const rightEndNode = clonedNodes[rightEndIdx];
        const isCubic = leftDescriptor.type === 'cubic';
        // Keep the left side's control points
        // The left side's control points are from firstControlIdx to leftEndIdx-1
        const newNodes: Babelfont.Node[] = [];
        // Add control points from the left side
        for (let i = firstControlIdx; i < leftEndIdx; i++) {
            const node = clonedNodes[i];
            newNodes.push(
                cloneNodeData(node, {
                    nodetype: 'OffCurve' as Babelfont.NodeType
                })
            );
        }
        // Add the end point as a Curve/QCurve
        newNodes.push(
            cloneNodeData(rightEndNode, {
                nodetype: (isCubic ? 'Curve' : 'QCurve') as Babelfont.NodeType,
                smooth: rightEndNode.smooth
            })
        );
        return [
            ...nodesBefore,
            ...newNodes,
            ...clonedNodes.slice(rightEndIdx + 1)
        ];
    }
    // Case 6: Curve-Curve -> Merge curves
    const mergedPoints =
        leftDescriptor.type === 'cubic' && rightDescriptor.type === 'cubic'
            ? fitCubicCurveToConnectedCubics(
                  leftDescriptor.points,
                  rightDescriptor.points
              )
            : fitQuadraticCurveToConnectedQuadratics(
                  leftDescriptor.points,
                  rightDescriptor.points
              );
    const newNodes: Babelfont.Node[] = [];
    const isCubic = leftDescriptor.type === 'cubic';
    for (let i = 1; i < mergedPoints.length; i++) {
        const point = mergedPoints[i];
        if (i === mergedPoints.length - 1) {
            // End point
            const endNodeIndex = rightDescriptor.endNodeIndex;
            newNodes.push(
                cloneNodeData(clonedNodes[endNodeIndex], {
                    x: point.x,
                    y: point.y,
                    nodetype: (isCubic
                        ? 'Curve'
                        : 'QCurve') as Babelfont.NodeType,
                    smooth: clonedNodes[endNodeIndex].smooth
                })
            );
        } else {
            // Control point
            newNodes.push({
                x: point.x,
                y: point.y,
                nodetype: 'OffCurve' as Babelfont.NodeType
            });
        }
    }
    const rightEndIdx = rightDescriptor.runEndNodeIndex;
    return [...nodesBefore, ...newNodes, ...clonedNodes.slice(rightEndIdx + 1)];
}

function findNextOnCurveNodeIndex(
    nodes: Babelfont.Node[],
    startIndex: number
): number | null {
    for (let i = startIndex + 1; i < nodes.length; i++) {
        const type = (nodes[i].nodetype || '').toString().toLowerCase();
        if (type !== 'offcurve' && type !== 'o') return i;
    }
    return null;
}

export const ONE_SIDED_SMOOTH_MAX_ANGLE_ERROR_RADIANS = (6 * Math.PI) / 180;

function getOutgoingSegmentDirectionAtNode(
    descriptor: PathSegmentDescriptor | null,
    nodeIndex: number
): SegmentPoint | null {
    if (!descriptor || descriptor.points.length < 2) return null;
    if (descriptor.endNodeIndex === nodeIndex) {
        const endPoint = descriptor.points[descriptor.points.length - 1];
        const previousPoint = descriptor.points[descriptor.points.length - 2];
        return subtractPoints(endPoint, previousPoint);
    }
    if (descriptor.startNodeIndex === nodeIndex)
        return subtractPoints(descriptor.points[1], descriptor.points[0]);
    return null;
}

function directionsMatchWithinSmoothAngleTolerance(
    left: SegmentPoint | null,
    right: SegmentPoint | null
): boolean {
    if (!left || !right) return false;
    const leftLengthSquared = pointLengthSquared(left);
    const rightLengthSquared = pointLengthSquared(right);
    if (leftLengthSquared <= 0.000001 || rightLengthSquared <= 0.000001)
        return false;
    const cosine =
        dotPoints(left, right) /
        Math.sqrt(leftLengthSquared * rightLengthSquared);
    const clampedCosine = Math.max(-1, Math.min(1, cosine));
    return Math.acos(clampedCosine) <= ONE_SIDED_SMOOTH_MAX_ANGLE_ERROR_RADIANS;
}

function canNodeRemainSmooth(
    nodes: Babelfont.Node[],
    nodeIndex: number,
    closed: boolean
): boolean {
    const targetNode = nodes[nodeIndex];
    if (
        !targetNode ||
        isOffCurveNodeType(targetNode.nodetype) ||
        targetNode.nodetype === 'Move'
    )
        return false;
    const descriptors = buildPathSegmentDescriptors({ nodes, closed });
    const { leftDescriptor, rightDescriptor } = getAdjacentPathDescriptors(
        descriptors,
        nodeIndex
    );
    if (
        isCurveSegmentDescriptor(leftDescriptor) &&
        isCurveSegmentDescriptor(rightDescriptor)
    )
        return true;
    if (!leftDescriptor || !rightDescriptor) return false;
    if (
        isCurveSegmentDescriptor(leftDescriptor) ===
        isCurveSegmentDescriptor(rightDescriptor)
    )
        return false;
    return directionsMatchWithinSmoothAngleTolerance(
        getOutgoingSegmentDirectionAtNode(leftDescriptor, nodeIndex),
        getOutgoingSegmentDirectionAtNode(rightDescriptor, nodeIndex)
    );
}

/** Two handles are one cubic segment or two quadratic ones: `type` says. */
function expectedOnCurveNodeType(
    offCurveCount: number,
    type: Babelfont.NodeType
): Babelfont.NodeType {
    if (offCurveCount === 0) return 'Line' as Babelfont.NodeType;
    return (
        offCurveCount === 2 && type !== 'QCurve' ? 'Curve' : 'QCurve'
    ) as Babelfont.NodeType;
}

export function normalizePathNodeArray<T extends Babelfont.Node>(
    nodes: T[],
    closed: boolean
): T[] {
    const normalizedNodes = nodes.map((node) => cloneNodeData(node));
    if (!closed) {
        const firstOnCurveIndex = normalizedNodes.findIndex(
            (node) => !isOffCurveNodeType(node.nodetype)
        );
        if (firstOnCurveIndex === -1) return [];
        if (firstOnCurveIndex > 0) normalizedNodes.splice(0, firstOnCurveIndex);
        if (
            normalizedNodes.length &&
            !isOffCurveNodeType(normalizedNodes[0].nodetype) &&
            normalizedNodes[0].nodetype !== 'Move'
        ) {
            normalizedNodes[0] = cloneNodeData(normalizedNodes[0], {
                nodetype: 'Move' as Babelfont.NodeType
            } as Partial<T>);
        }
        let lastOnCurveIndex = -1;
        for (let index = normalizedNodes.length - 1; index >= 0; index--) {
            if (!isOffCurveNodeType(normalizedNodes[index].nodetype)) {
                lastOnCurveIndex = index;
                break;
            }
        }
        if (
            lastOnCurveIndex !== -1 &&
            lastOnCurveIndex < normalizedNodes.length - 1
        )
            normalizedNodes.splice(lastOnCurveIndex + 1);
    }
    const nodeCount = normalizedNodes.length;
    for (let index = closed ? 0 : 1; index < nodeCount; index++) {
        const node = normalizedNodes[index];
        if (!node || isOffCurveNodeType(node.nodetype)) continue;
        let offCurveCount = 0;
        let previousIndex = closed
            ? (((index - 1) % nodeCount) + nodeCount) % nodeCount
            : index - 1;
        while (
            (closed ? offCurveCount < nodeCount : previousIndex >= 0) &&
            isOffCurveNodeType(normalizedNodes[previousIndex].nodetype)
        ) {
            offCurveCount++;
            previousIndex = closed
                ? (((previousIndex - 1) % nodeCount) + nodeCount) % nodeCount
                : previousIndex - 1;
        }
        const expectedNodeType = expectedOnCurveNodeType(
            offCurveCount,
            node.nodetype
        );
        if (node.nodetype !== expectedNodeType) {
            normalizedNodes[index] = cloneNodeData(node, {
                nodetype: expectedNodeType
            } as Partial<T>);
        }
    }
    if (!closed) {
        if (normalizedNodes.length) {
            normalizedNodes[0] = cloneNodeData(normalizedNodes[0], {
                smooth: false
            } as Partial<T>);
        }
        if (normalizedNodes.length > 1) {
            normalizedNodes[normalizedNodes.length - 1] = cloneNodeData(
                normalizedNodes[normalizedNodes.length - 1],
                { smooth: false } as Partial<T>
            );
        }
    }
    for (let index = 0; index < normalizedNodes.length; index++) {
        const node = normalizedNodes[index];
        if (
            node?.smooth &&
            !canNodeRemainSmooth(normalizedNodes, index, closed)
        ) {
            normalizedNodes[index] = cloneNodeData(node, {
                smooth: false
            } as Partial<T>);
        }
    }
    return normalizedNodes;
}

export function promoteNodeToSmoothWhenEligible<T extends Babelfont.Node>(
    nodes: T[],
    nodeIndex: number,
    closed: boolean
): T[] {
    if (nodeIndex < 0 || nodeIndex >= nodes.length) return nodes;
    const node = nodes[nodeIndex];
    if (
        !node ||
        isOffCurveNodeType(node.nodetype) ||
        node.nodetype === 'Move' ||
        !canNodeRemainSmooth(nodes as Babelfont.Node[], nodeIndex, closed)
    )
        return nodes;
    if (node.smooth) return nodes;
    const nextNodes = nodes.slice();
    nextNodes[nodeIndex] = cloneNodeData(node, {
        smooth: true
    } as Partial<T>);
    return nextNodes;
}

export function reversePathNodeArray<T extends Babelfont.Node>(
    nodes: T[],
    closed: boolean
): T[] | null {
    // One per run between two on-curve nodes: a run of quadratic segments has
    // a descriptor for each, all with the same two nodes.
    const descriptors = buildPathSegmentDescriptors({
        nodes: nodes as Babelfont.Node[],
        closed
    }).filter(({ segmentIndexInRun }) => segmentIndexInRun === 0);
    if (!descriptors.length) return null;
    const reverseControlNodes = (descriptor: PathSegmentDescriptor) =>
        descriptor.runControlNodeIndices
            .slice()
            .reverse()
            .map((controlNodeIndex) =>
                cloneNodeData(nodes[controlNodeIndex], {
                    nodetype: 'OffCurve' as Babelfont.NodeType
                } as Partial<T>)
            );
    // The node a run began at now ends it, and says what its handles mean.
    const endOfReversedRun = ({
        runStartNodeIndex,
        runEndNodeIndex,
        runControlNodeIndices
    }: PathSegmentDescriptor): Babelfont.Node =>
        cloneNodeData(nodes[runStartNodeIndex], {
            nodetype: runControlNodeIndices.length
                ? nodes[runEndNodeIndex].nodetype
                : 'Line'
        } as Partial<T>);
    const reversedNodes: Babelfont.Node[] = [];
    if (closed) {
        const startDescriptorIndex = descriptors.findIndex(
            (descriptor) => descriptor.endNodeIndex === 0
        );
        if (startDescriptorIndex < 0) return null;
        const orderedDescriptors = Array.from(
            { length: descriptors.length },
            (_value, offset) =>
                descriptors[
                    (startDescriptorIndex - offset + descriptors.length) %
                        descriptors.length
                ]
        );
        // The path’s first node ends its last run.
        reversedNodes.push(
            endOfReversedRun(orderedDescriptors[orderedDescriptors.length - 1])
        );
        orderedDescriptors.forEach((descriptor, descriptorIndex) => {
            reversedNodes.push(...reverseControlNodes(descriptor));
            if (descriptorIndex < orderedDescriptors.length - 1)
                reversedNodes.push(endOfReversedRun(descriptor));
        });
    } else {
        const orderedDescriptors = descriptors.slice().reverse();
        const firstDescriptor = orderedDescriptors[0];
        reversedNodes.push(
            cloneNodeData(nodes[firstDescriptor.endNodeIndex], {
                nodetype: 'Move' as Babelfont.NodeType,
                smooth: false
            } as Partial<T>)
        );
        for (const descriptor of orderedDescriptors) {
            reversedNodes.push(...reverseControlNodes(descriptor));
            reversedNodes.push(endOfReversedRun(descriptor));
        }
    }
    const normalizedNodes = normalizePathNodeArray(
        reversedNodes as T[],
        closed
    );
    if (!closed && normalizedNodes.length) {
        normalizedNodes[0] = cloneNodeData(normalizedNodes[0], {
            nodetype: 'Move' as Babelfont.NodeType,
            smooth: false
        } as Partial<T>);
    }
    return normalizedNodes;
}

function reverseOpenPathNodeArray<T extends Babelfont.Node>(nodes: T[]): T[] {
    return (
        reversePathNodeArray(nodes, false) ??
        normalizePathNodeArray(
            nodes.map((node) => cloneNodeData(node)) as T[],
            false
        )
    );
}

export function splitOpenPathNodeArray<T extends Babelfont.Node>(
    nodes: T[],
    nodeIndex: number
): { firstNodes: T[]; secondNodes: T[] } | null {
    if (nodeIndex <= 0 || nodeIndex >= nodes.length - 1) return null;
    const targetNode = nodes[nodeIndex];
    if (!targetNode || isOffCurveNodeType(targetNode.nodetype)) return null;
    const firstNodes = nodes.slice(0, nodeIndex + 1).map((node) => {
        if (node === targetNode)
            return cloneNodeData(node, { smooth: false } as Partial<T>) as T;
        return cloneNodeData(node) as T;
    });
    const secondNodes = [
        cloneNodeData(targetNode, {
            nodetype: 'Move' as Babelfont.NodeType,
            smooth: false
        } as Partial<T>) as T,
        ...nodes.slice(nodeIndex + 1).map((node) => cloneNodeData(node) as T)
    ];
    const normalizedFirstNodes = normalizePathNodeArray(firstNodes, false);
    const normalizedSecondNodes = normalizePathNodeArray(secondNodes, false);
    if (normalizedFirstNodes.length < 2 || normalizedSecondNodes.length < 2)
        return null;
    normalizedFirstNodes[normalizedFirstNodes.length - 1] = cloneNodeData(
        normalizedFirstNodes[normalizedFirstNodes.length - 1],
        {
            smooth: false
        } as Partial<T>
    );
    normalizedSecondNodes[0] = cloneNodeData(normalizedSecondNodes[0], {
        nodetype: 'Move' as Babelfont.NodeType,
        smooth: false
    } as Partial<T>);
    return {
        firstNodes: normalizedFirstNodes,
        secondNodes: normalizedSecondNodes
    };
}

/** An open path whose last node goes onto its first one. */
export function mergeOpenPathEnds<T extends Babelfont.Node>(nodes: T[]): T[] {
    const last = nodes[nodes.length - 1];
    return [
        // The first node takes over the last one’s curve.
        cloneNodeData(joinEndpoints(nodes[0], last, last), {
            nodetype: last.nodetype
        } as Partial<T>),
        ...nodes.slice(1, -1).map((node) => cloneNodeData(node))
    ];
}

export function connectOpenPathNodeArrays<T extends Babelfont.Node>(
    sourceNodes: T[],
    sourceEdge: 'start' | 'end',
    targetNodes: T[],
    targetEdge: 'start' | 'end'
): { nodes: T[]; boundaryNodeIndex: number } | null {
    if (!sourceNodes.length || !targetNodes.length) return null;
    const orientedSourceNodes =
        sourceEdge === 'end'
            ? normalizePathNodeArray(
                  sourceNodes.map((node) => cloneNodeData(node)) as T[],
                  false
              )
            : reverseOpenPathNodeArray(sourceNodes);
    const orientedTargetNodes =
        targetEdge === 'start'
            ? normalizePathNodeArray(
                  targetNodes.map((node) => cloneNodeData(node)) as T[],
                  false
              )
            : reverseOpenPathNodeArray(targetNodes);
    if (!orientedSourceNodes.length || !orientedTargetNodes.length) return null;
    const sourceEndpoint = orientedSourceNodes[orientedSourceNodes.length - 1];
    const targetEndpoint = orientedTargetNodes[0];
    const boundaryNodeIndex = orientedSourceNodes.length - 1;
    const mergedNodes = [
        ...orientedSourceNodes.slice(0, -1),
        // It stands where the target’s endpoint stands, so it is that one.
        cloneNodeData(
            joinEndpoints(targetEndpoint, sourceEndpoint, sourceEndpoint),
            {
                nodetype: sourceEndpoint.nodetype,
                smooth: false
            } as Partial<T>
        ) as T,
        ...orientedTargetNodes.slice(1).map((node) => cloneNodeData(node) as T)
    ];
    const normalizedNodes = normalizePathNodeArray(mergedNodes, false);
    if (!normalizedNodes.length || boundaryNodeIndex >= normalizedNodes.length)
        return null;
    normalizedNodes[boundaryNodeIndex] = cloneNodeData(
        normalizedNodes[boundaryNodeIndex],
        {
            smooth: false
        } as Partial<T>
    );
    const smoothedNodes = promoteNodeToSmoothWhenEligible(
        normalizedNodes,
        boundaryNodeIndex,
        false
    );
    return {
        nodes: smoothedNodes,
        boundaryNodeIndex
    };
}

/**
 * Deletes an on-curve node of a closed path beside which a segment runs over
 * the array’s end: turned so that the merged segment is its last one, and
 * back.
 */
function deleteNodeAcrossPathStart<T extends Babelfont.Node>(
    nodes: T[],
    nodeIndex: number,
    segmentStart: number,
    segmentEnd: number
): T[] | null {
    const count = nodes.length;
    const turn = <N>(list: N[], first: number): N[] => [
        ...list.slice(first),
        ...list.slice(0, first)
    ];
    const first = segmentEnd + 1;
    const indexAfterTurn = (index: number): number =>
        (index - first + count) % count;
    const merged = deleteNodeFromNodeArray(
        turn(nodes, first),
        indexAfterTurn(nodeIndex),
        true
    );
    if (!merged?.length) return merged;
    // A path start inside the merged segment passes to that segment’s end.
    const start = indexAfterTurn(0);
    const keepsStart =
        segmentStart !== segmentEnd && start <= indexAfterTurn(segmentStart);
    return turn(merged, keepsStart ? start : merged.length - 1);
}

export function deleteNodeFromNodeArray<T extends Babelfont.Node>(
    nodes: T[],
    nodeIndex: number,
    closed: boolean
): T[] | null {
    if (nodeIndex < 0 || nodeIndex >= nodes.length) return null;
    const targetNode = nodes[nodeIndex];
    const isOffCurve = isOffCurveNodeType(targetNode.nodetype);
    if (isOffCurve) {
        const descriptors = buildPathSegmentDescriptors({
            nodes: nodes as Babelfont.Node[],
            closed
        });
        const containingDescriptor = descriptors.find((descriptor) =>
            descriptor.controlNodeIndices.includes(nodeIndex)
        );
        if (!containingDescriptor) {
            const nextNodes = nodes.map((node) => cloneNodeData(node));
            nextNodes.splice(nodeIndex, 1);
            return normalizePathNodeArray(nextNodes, closed);
        }
        return normalizePathNodeArray(
            buildLineCollapsedSegmentNodeArray(
                nodes as Babelfont.Node[],
                containingDescriptor,
                closed
            ) as T[],
            closed
        );
    }
    const descriptors = buildPathSegmentDescriptors({
        nodes: nodes as Babelfont.Node[],
        closed
    });
    const leftDescriptor = descriptors.find(
        (d) => d.endNodeIndex === nodeIndex
    );
    const rightDescriptor = descriptors.find(
        (d) => d.startNodeIndex === nodeIndex
    );
    if (closed && leftDescriptor && rightDescriptor) {
        const { runStartNodeIndex } = leftDescriptor;
        const { runEndNodeIndex } = rightDescriptor;
        if (
            runEndNodeIndex !== nodes.length - 1 &&
            (runStartNodeIndex > nodeIndex || runEndNodeIndex < nodeIndex)
        )
            return deleteNodeAcrossPathStart(
                nodes,
                nodeIndex,
                runStartNodeIndex,
                runEndNodeIndex
            );
    }
    const mergedNodes = buildMergedSegmentNodeArray(
        nodes as Babelfont.Node[],
        leftDescriptor || null,
        rightDescriptor || null,
        nodeIndex,
        closed
    ) as T[] | null;
    if (!mergedNodes) return null;
    const normalizedMergedNodes = normalizePathNodeArray(mergedNodes, closed);
    if (!closed && normalizedMergedNodes?.length && nodeIndex > 0) {
        const originalStartNode = nodes[0];
        const normalizedStartNode = normalizedMergedNodes[0];
        if (
            originalStartNode &&
            originalStartNode.nodetype !== 'Move' &&
            originalStartNode.nodetype !== 'Line' &&
            normalizedStartNode &&
            normalizedStartNode.x === originalStartNode.x &&
            normalizedStartNode.y === originalStartNode.y
        ) {
            normalizedMergedNodes[0] = cloneNodeData(normalizedStartNode, {
                nodetype: originalStartNode.nodetype,
                smooth: Boolean(originalStartNode.smooth)
            } as Partial<T>);
        }
        const originalEndNode = nodes[nodes.length - 1];
        const normalizedEndNode =
            normalizedMergedNodes[normalizedMergedNodes.length - 1];
        if (
            originalEndNode &&
            !isOffCurveNodeType(originalEndNode.nodetype) &&
            originalEndNode.nodetype !== 'Line' &&
            normalizedEndNode &&
            normalizedEndNode.x === originalEndNode.x &&
            normalizedEndNode.y === originalEndNode.y
        ) {
            normalizedMergedNodes[normalizedMergedNodes.length - 1] =
                cloneNodeData(normalizedEndNode, {
                    nodetype: originalEndNode.nodetype,
                    smooth: Boolean(originalEndNode.smooth)
                } as Partial<T>);
        }
    }
    return normalizedMergedNodes;
}

export function getAdjacentPathDescriptors(
    descriptors: PathSegmentDescriptor[],
    nodeIndex: number
): {
    leftDescriptor: PathSegmentDescriptor | null;
    rightDescriptor: PathSegmentDescriptor | null;
} {
    return {
        leftDescriptor:
            descriptors.find(
                (descriptor) => descriptor.endNodeIndex === nodeIndex
            ) || null,
        rightDescriptor:
            descriptors.find(
                (descriptor) => descriptor.startNodeIndex === nodeIndex
            ) || null
    };
}

export function isCurveSegmentDescriptor(
    descriptor: PathSegmentDescriptor | null
): descriptor is PathSegmentDescriptor {
    return Boolean(
        descriptor &&
        (descriptor.type === 'cubic' || descriptor.type === 'quadratic')
    );
}

function pointsMatchWithinTolerance(
    left: SegmentPoint,
    right: SegmentPoint,
    tolerance = 0.000001
): boolean {
    return (
        Math.abs(left.x - right.x) <= tolerance &&
        Math.abs(left.y - right.y) <= tolerance
    );
}

function findMergedSegmentDescriptorAfterNodeDeletion(
    mergedDescriptors: PathSegmentDescriptor[],
    leftDescriptor: PathSegmentDescriptor,
    rightDescriptor: PathSegmentDescriptor
): PathSegmentDescriptor | null {
    const expectedStart = leftDescriptor.points[0];
    const expectedEnd =
        rightDescriptor.points[rightDescriptor.points.length - 1];
    return (
        mergedDescriptors.find((descriptor) => {
            const startPoint = descriptor.points[0];
            const endPoint = descriptor.points[descriptor.points.length - 1];
            return (
                pointsMatchWithinTolerance(startPoint, expectedStart) &&
                pointsMatchWithinTolerance(endPoint, expectedEnd)
            );
        }) || null
    );
}

function projectPointOntoLineSegment(
    point: SegmentPoint,
    start: SegmentPoint,
    end: SegmentPoint
): number {
    const deltaX = end.x - start.x;
    const deltaY = end.y - start.y;
    const lengthSquared = deltaX * deltaX + deltaY * deltaY;
    if (!lengthSquared) return 0;
    return clampUnitInterval(
        ((point.x - start.x) * deltaX + (point.y - start.y) * deltaY) /
            lengthSquared
    );
}

function prepareSmoothPointSlideMutation(
    nodes: Babelfont.Node[],
    nodeIndex: number,
    closed: boolean
): {
    mergedNodes: Babelfont.Node[];
    mergedDescriptor: PathSegmentDescriptor;
} | null {
    if (nodeIndex < 0 || nodeIndex >= nodes.length) return null;
    const targetNode = nodes[nodeIndex];
    if (
        !targetNode ||
        isOffCurveNodeType(targetNode.nodetype) ||
        targetNode.nodetype === 'Move' ||
        !targetNode.smooth
    )
        return null;
    const descriptors = buildPathSegmentDescriptors({ nodes, closed });
    const { leftDescriptor, rightDescriptor } = getAdjacentPathDescriptors(
        descriptors,
        nodeIndex
    );
    if (
        !isCurveSegmentDescriptor(leftDescriptor) ||
        !isCurveSegmentDescriptor(rightDescriptor)
    )
        return null;
    const mergedNodes = deleteNodeFromNodeArray(nodes, nodeIndex, closed);
    if (!mergedNodes) return null;
    const mergedDescriptors = buildPathSegmentDescriptors({
        nodes: mergedNodes,
        closed
    });
    const mergedDescriptor = findMergedSegmentDescriptorAfterNodeDeletion(
        mergedDescriptors,
        leftDescriptor,
        rightDescriptor
    );
    if (!mergedDescriptor) return null;
    return {
        mergedNodes,
        mergedDescriptor
    };
}

export function buildSmoothPointSlideMutationAtT(
    nodes: Babelfont.Node[],
    nodeIndex: number,
    t: number,
    closed: boolean
): { nodes: Babelfont.Node[]; insertedNodeIndex: number; t: number } | null {
    const prepared = prepareSmoothPointSlideMutation(nodes, nodeIndex, closed);
    if (!prepared) return null;
    const normalizedT = clampUnitInterval(t);
    const mutation = buildInsertedSegmentNodeArray(
        prepared.mergedNodes,
        prepared.mergedDescriptor,
        normalizedT,
        closed
    );
    // The point and its handles moved; they are the same ones as before.
    const count = mutation.nodes.length;
    if (count === nodes.length) {
        mutation.nodes = mutation.nodes.map((node, index) => {
            const same =
                nodes[
                    (nodeIndex + index - mutation.insertedNodeIndex + count) %
                        count
                ];
            return cloneNodeData(same, node);
        });
    } else {
        const index = mutation.insertedNodeIndex;
        mutation.nodes[index] = cloneNodeData(
            nodes[nodeIndex],
            mutation.nodes[index]
        );
    }
    return {
        ...mutation,
        t: normalizedT
    };
}

export function buildSmoothPointSlideMutation(
    nodes: Babelfont.Node[],
    nodeIndex: number,
    targetPoint: SegmentPoint,
    closed: boolean
): { nodes: Babelfont.Node[]; insertedNodeIndex: number; t: number } | null {
    const prepared = prepareSmoothPointSlideMutation(nodes, nodeIndex, closed);
    if (!prepared) return null;
    const t =
        prepared.mergedDescriptor.points.length === 2
            ? projectPointOntoLineSegment(
                  targetPoint,
                  prepared.mergedDescriptor.points[0],
                  prepared.mergedDescriptor.points[1]
              )
            : clampUnitInterval(
                  new Bezier(prepared.mergedDescriptor.points).project(
                      targetPoint
                  ).t ?? 0
              );
    return buildSmoothPointSlideMutationAtT(nodes, nodeIndex, t, closed);
}

export function stripBatchDeleteTracking(
    nodes: BatchTrackedNode[]
): Babelfont.Node[] {
    return nodes.map((node) => {
        const { __batchDeleteOrigins, ...strippedNode } = node;
        return strippedNode;
    });
}
