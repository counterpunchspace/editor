import type { Babelfont } from '../babelfont';
import {
    applyDrawingOffsetToWorkingCopy,
    stripDrawingOffsetFromWorkingCopy
} from '../x-translation-utils';

declare const LOGICAL_DRAWING_BRAND: unique symbol;
declare const CANVAS_WORKING_DRAWING_BRAND: unique symbol;

/**
 * Unshifted shapes/anchors + unbaked auto-aligned component transforms:
 * the storage / model / Y.Doc / RustDoc domain.
 */
export type LogicalDrawingData = Babelfont.Layer & {
    readonly [LOGICAL_DRAWING_BRAND]: 'LogicalDrawingData';
    _offsetApplied?: never;
};

/**
 * Visual canvas coordinates with `drawing.offset` applied to shapes & anchors,
 * `_offsetApplied: true`, and optional resting-shapes snapshot for compile-baked
 * auto-aligned composites.
 */
export type CanvasWorkingDrawingData = Babelfont.Layer & {
    readonly [CANVAS_WORKING_DRAWING_BRAND]: 'CanvasWorkingDrawingData';
    _offsetApplied?: boolean;
    _restingShapesSnapshot?: readonly Babelfont.Shape[];
    __preferExactComponentTransforms?: boolean;
    _verticalMetrics?: unknown;
    _interpolationLocation?: unknown;
};

type LayerWithWorkingMeta = Babelfont.Layer & {
    _offsetApplied?: unknown;
    _restingShapesSnapshot?: readonly Babelfont.Shape[];
    _verticalMetrics?: unknown;
    _interpolationLocation?: unknown;
};

/**
 * Convert a logical (storage-space) drawing into a canvas working drawing with
 * `drawing.offset` applied to shapes & anchors and `_offsetApplied: true`.
 *
 * When `options.alreadyApplied` is true, shapes & anchors are already in visual
 * coordinates (e.g. from `toCompileJSON()` or copied from an already-shifted
 * working copy), so only `offset` (if provided and non-zero) and
 * `_offsetApplied = true` are stamped without double-shifting.
 */
export function toCanvasWorkingDrawing<T extends Babelfont.Layer>(
    logical: T,
    options?: {
        alreadyApplied?: boolean;
        offset?: number;
        restingShapesSnapshot?: readonly Babelfont.Shape[];
    }
): T & CanvasWorkingDrawingData {
    if (!logical || typeof logical !== 'object') {
        return logical as T & CanvasWorkingDrawingData;
    }
    const target = logical as T & LayerWithWorkingMeta;
    if (options?.alreadyApplied) {
        if (options.offset !== undefined) {
            if (options.offset !== 0) {
                target.offset = options.offset;
                target._offsetApplied = true;
            }
        } else {
            target._offsetApplied = true;
        }
    } else {
        applyDrawingOffsetToWorkingCopy(
            target as Babelfont.Layer & { _offsetApplied?: boolean }
        );
    }
    if (options?.restingShapesSnapshot !== undefined) {
        target._restingShapesSnapshot = options.restingShapesSnapshot;
    }
    return target as T & CanvasWorkingDrawingData;
}

/**
 * Convert a canvas working drawing back into logical (storage-space) data by
 * subtracting `drawing.offset` from shapes & anchors and stripping
 * `_offsetApplied`.
 *
 * When `options.preserveRestingShapes` is provided, those unbaked resting
 * shapes replace the compile-baked working shapes so auto-aligned component
 * transforms never leak into storage.
 */
export function toLogicalDrawingPatch<T extends Babelfont.Layer>(
    working: T,
    options?: {
        preserveRestingShapes?: readonly Babelfont.Shape[];
    }
): T & LogicalDrawingData {
    if (!working || typeof working !== 'object') {
        return working as T & LogicalDrawingData;
    }
    const stripped = stripDrawingOffsetFromWorkingCopy(
        working as T & { _offsetApplied?: boolean }
    ) as T & LayerWithWorkingMeta;
    const needsShapesOverride = options?.preserveRestingShapes !== undefined;
    const needsCleanMeta =
        '_offsetApplied' in stripped || '_restingShapesSnapshot' in stripped;
    if (!needsShapesOverride && !needsCleanMeta) {
        return stripped as T & LogicalDrawingData;
    }
    const result: T & LayerWithWorkingMeta =
        stripped === working ? { ...stripped } : stripped;
    if (needsShapesOverride) {
        result.shapes = options!.preserveRestingShapes as Babelfont.Shape[];
    }
    delete result._offsetApplied;
    delete result._restingShapesSnapshot;
    return result as T & LogicalDrawingData;
}

/**
 * Increment a canvas working drawing's `offset` by `dx` and keep
 * `_offsetApplied = true` (normalizing `-0` / `0` to `0`).
 */
export function shiftWorkingDrawingOffset<T extends Babelfont.Layer>(
    working: T,
    dx: number
): T & CanvasWorkingDrawingData {
    if (!working || typeof working !== 'object') {
        return working as T & CanvasWorkingDrawingData;
    }
    const nextOffset = (working.offset || 0) + dx;
    working.offset = nextOffset === 0 ? 0 : nextOffset;
    (working as T & LayerWithWorkingMeta)._offsetApplied = true;
    return working as T & CanvasWorkingDrawingData;
}

/**
 * Strip `_offsetApplied` (and `offset` whenever `_offsetApplied === true`,
 * since shapes/anchors are already shifted into visual coordinates) before
 * sending a drawing to Rust compilation or interpolation payloads.
 */
export function stripOffsetAppliedForCompile<T extends LayerWithWorkingMeta>(
    layer: T,
    options?: {
        resolvedWidth?: number;
        mutateInPlace?: boolean;
        stripVisualMetadata?: boolean;
    }
): T {
    if (!layer || typeof layer !== 'object') return layer;
    const needsStripOffset = layer._offsetApplied === true;
    const needsWidthUpdate =
        options?.resolvedWidth !== undefined &&
        layer.width !== options.resolvedWidth;
    const needsStripVisualMeta =
        options?.stripVisualMetadata === true &&
        ('_verticalMetrics' in layer ||
            '_interpolationLocation' in layer ||
            '_restingShapesSnapshot' in layer);
    const hasOffsetAppliedKey = '_offsetApplied' in layer;
    if (
        !needsStripOffset &&
        !needsWidthUpdate &&
        !needsStripVisualMeta &&
        !hasOffsetAppliedKey
    ) {
        return layer;
    }
    const target: T = options?.mutateInPlace ? layer : { ...layer };
    if (needsWidthUpdate) {
        target.width = options!.resolvedWidth!;
    }
    if (needsStripOffset) {
        delete target.offset;
    }
    delete target._offsetApplied;
    if (options?.stripVisualMetadata) {
        delete target._verticalMetrics;
        delete target._interpolationLocation;
        delete target._restingShapesSnapshot;
    }
    return target;
}

/**
 * Ensure a drawing object is in the logical domain before fingerprinting for
 * preview-edit conflict checks. Model `Drawing` instances and plain logical
 * layers pass through unchanged without allocation.
 */
export function asLogicalDrawingForFingerprint<T extends object>(
    drawing: T
): T | LogicalDrawingData {
    if (
        drawing &&
        typeof drawing === 'object' &&
        (drawing as LayerWithWorkingMeta)._offsetApplied === true
    ) {
        return toLogicalDrawingPatch(drawing as unknown as Babelfont.Layer);
    }
    return drawing;
}
