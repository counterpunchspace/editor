import type { Babelfont } from './babelfont';

type HorizontalTranslationAdapter<TShape, TAnchor> = {
    shapes?: Iterable<TShape> | null;
    anchors?: Iterable<TAnchor> | null;
    getPathNodes(shape: TShape): Babelfont.Node[] | null;
    getOrCreateComponentTransform(
        shape: TShape
    ): Babelfont.DecomposedAffine | null;
    shiftAnchor(anchor: TAnchor, deltaX: number): void;
};

const canonCoord = (v: number): number => (v === 0 ? 0 : v);

export function translateDrawingContentsX<TShape, TAnchor>(
    adapter: HorizontalTranslationAdapter<TShape, TAnchor>,
    deltaX: number
): void {
    if (!Number.isFinite(deltaX) || Math.abs(deltaX) <= 1e-6) {
        return;
    }

    for (const shape of adapter.shapes || []) {
        const pathNodes = adapter.getPathNodes(shape);
        if (pathNodes) {
            for (const node of pathNodes) {
                node.x = canonCoord(node.x + deltaX);
            }
            continue;
        }

        const transform = adapter.getOrCreateComponentTransform(shape);
        if (!transform) {
            continue;
        }

        if (!transform.translation) {
            transform.translation = [0, 0];
        }
        transform.translation[0] = canonCoord(
            transform.translation[0] + deltaX
        );
    }

    for (const anchor of adapter.anchors || []) {
        adapter.shiftAnchor(anchor, deltaX);
    }
}

function getDrawingOffsetValue(
    drawing: { offset?: unknown } | null | undefined
): number {
    const raw = drawing?.offset;
    return typeof raw === 'number' && Number.isFinite(raw) && raw !== 0
        ? raw
        : 0;
}

function shiftRawDrawingContentsX(
    drawing: {
        shapes?: unknown[];
        anchors?: Array<{ x: number; y: number }>;
    },
    deltaX: number
): void {
    translateDrawingContentsX(
        {
            shapes: drawing.shapes || [],
            anchors: drawing.anchors || [],
            getPathNodes: (shape: unknown) => {
                if (!shape || typeof shape !== 'object') return null;
                const s =
                    'Path' in shape
                        ? (shape as { Path?: { nodes?: Babelfont.Node[] } })
                              .Path
                        : (shape as { nodes?: Babelfont.Node[] });
                return Array.isArray(s?.nodes) ? s.nodes : null;
            },
            getOrCreateComponentTransform: (
                shape: unknown
            ): Babelfont.DecomposedAffine | null => {
                if (!shape || typeof shape !== 'object') return null;
                const s =
                    'Component' in shape
                        ? (
                              shape as {
                                  Component?: {
                                      reference?: string;
                                      transform?: Babelfont.DecomposedAffine;
                                  };
                              }
                          ).Component
                        : (shape as {
                              reference?: string;
                              transform?: Babelfont.DecomposedAffine;
                          });
                if (!s || !('reference' in s)) return null;
                if (!s.transform || Array.isArray(s.transform)) {
                    s.transform = {
                        translation: [0, 0],
                        scale: [1, 1],
                        rotation: 0,
                        skew: [0, 0]
                    };
                }
                return s.transform ?? null;
            },
            shiftAnchor: (anchor, dx) => {
                anchor.x = canonCoord(anchor.x + dx);
            }
        },
        deltaX
    );
}

function cloneTransformWithXOffset(
    transform: Babelfont.DecomposedAffine | number[] | undefined,
    deltaX: number
): Babelfont.DecomposedAffine | number[] {
    if (Array.isArray(transform)) {
        const next = transform.slice();
        if (next.length >= 6) {
            next[4] = canonCoord((next[4] ?? 0) + deltaX);
        }
        return next;
    }
    if (transform && typeof transform === 'object') {
        const tx = transform.translation?.[0] ?? 0;
        const ty = transform.translation?.[1] ?? 0;
        return {
            ...transform,
            translation: [canonCoord(tx + deltaX), ty]
        };
    }
    return {
        translation: [canonCoord(deltaX), 0],
        scale: [1, 1],
        rotation: 0,
        skew: [0, 0]
    };
}

/**
 * Return a shallow structural copy of `shapes` with path node `x` and
 * component `transform.translation[0]` shifted by `deltaX`. Non-geometry
 * fields (`format_specific`, `location`, `layerData`, etc.) are shared by
 * reference.
 */
export function cloneShapesWithXOffset<TShape>(
    shapes: TShape[],
    deltaX: number
): TShape[] {
    if (!Number.isFinite(deltaX) || deltaX === 0) return shapes;
    return shapes.map((shape) => {
        if (!shape || typeof shape !== 'object') return shape;
        if ('Path' in shape) {
            const wrapped = shape as { Path?: { nodes?: Babelfont.Node[] } };
            const pathObj = wrapped.Path;
            if (pathObj && Array.isArray(pathObj.nodes)) {
                return {
                    ...shape,
                    Path: {
                        ...pathObj,
                        nodes: pathObj.nodes.map((n) => ({
                            ...n,
                            x: canonCoord(n.x + deltaX)
                        }))
                    }
                };
            }
            return shape;
        }
        if ('nodes' in shape) {
            const pathObj = shape as { nodes?: Babelfont.Node[] };
            if (Array.isArray(pathObj.nodes)) {
                return {
                    ...shape,
                    nodes: pathObj.nodes.map((n) => ({
                        ...n,
                        x: canonCoord(n.x + deltaX)
                    }))
                };
            }
            return shape;
        }
        if ('Component' in shape) {
            const wrapped = shape as {
                Component?: {
                    reference?: string;
                    transform?: Babelfont.DecomposedAffine | number[];
                };
            };
            const compObj = wrapped.Component;
            if (compObj && 'reference' in compObj) {
                return {
                    ...shape,
                    Component: {
                        ...compObj,
                        transform: cloneTransformWithXOffset(
                            compObj.transform,
                            deltaX
                        )
                    }
                };
            }
            return shape;
        }
        if ('reference' in shape) {
            const compObj = shape as {
                reference?: string;
                transform?: Babelfont.DecomposedAffine | number[];
            };
            return {
                ...shape,
                transform: cloneTransformWithXOffset(compObj.transform, deltaX)
            };
        }
        return shape;
    });
}

export function isWorkingCopyWithOffsetApplied(drawing: unknown): boolean {
    return (
        !!drawing &&
        typeof drawing === 'object' &&
        (drawing as { _offsetApplied?: unknown })._offsetApplied === true
    );
}

function cloneDrawingWithXOffset<
    T extends {
        offset?: number;
        shapes?: unknown[];
        anchors?: Array<{ x: number; y: number }>;
        _offsetApplied?: boolean;
    }
>(drawing: T, deltaX: number, options?: { dropOffset?: boolean }): T {
    const copy = { ...drawing };
    delete copy._offsetApplied;
    if (options?.dropOffset) {
        delete copy.offset;
    }
    if (deltaX !== 0) {
        if (Array.isArray(drawing.shapes)) {
            copy.shapes = cloneShapesWithXOffset(drawing.shapes, deltaX);
        }
        if (Array.isArray(drawing.anchors)) {
            copy.anchors = drawing.anchors.map((a) => ({
                ...a,
                x: canonCoord(a.x + deltaX)
            }));
        }
    }
    return copy;
}

/**
 * Shift a canvas working copy's shapes & anchors from stored space into real
 * (display) coordinates by adding `drawing.offset`. Preserves `drawing.offset`
 * so the working copy remembers its storage offset, and marks `_offsetApplied`
 * so downstream helpers (like `Drawing.calculateBoundingBox`) do not
 * double-apply `offset`.
 */
export function applyDrawingOffsetToWorkingCopy<
    T extends {
        offset?: number;
        shapes?: unknown[];
        anchors?: Array<{ x: number; y: number }>;
        _offsetApplied?: boolean;
    }
>(drawing: T): T {
    if (!drawing || typeof drawing !== 'object') return drawing;
    if (drawing._offsetApplied === true) return drawing;
    const dx = getDrawingOffsetValue(drawing);
    if (dx !== 0) {
        shiftRawDrawingContentsX(drawing, dx);
    }
    drawing._offsetApplied = true;
    return drawing;
}

/**
 * Convert a canvas working copy (in real coordinates) back to stored space by
 * subtracting `drawing.offset` on a shallow-cloned copy of shapes & anchors.
 * Preserves `drawing.offset` for Y.Doc / RustDocStore persistence and shares
 * untouched fields (`format_specific`, `guides`, etc.) by reference.
 */
export function stripDrawingOffsetFromWorkingCopy<
    T extends {
        offset?: number;
        shapes?: unknown[];
        anchors?: Array<{ x: number; y: number }>;
        _offsetApplied?: boolean;
    }
>(drawing: T): T {
    if (!drawing || typeof drawing !== 'object') return drawing;
    const dx = getDrawingOffsetValue(drawing);
    if (dx === 0) {
        if ('_offsetApplied' in drawing) {
            const copy = { ...drawing };
            delete copy._offsetApplied;
            return copy;
        }
        return drawing;
    }
    return cloneDrawingWithXOffset(drawing, -dx);
}

/**
 * Bake any non-zero drawing `offset` into `shapes` and `anchors` and remove
 * `offset` before exporting to file formats that do not support it.
 * Structurally shares untouched glyphs, untouched layers, and font-level
 * tables by reference.
 */
export function bakeFontDrawingOffsetsForExport<
    T extends {
        glyphs?: Array<{
            layers?: Array<{
                offset?: number;
                shapes?: unknown[];
                anchors?: Array<{ x: number; y: number }>;
                _offsetApplied?: boolean;
            }>;
        }>;
    }
>(fontData: T): T {
    const glyphs = fontData.glyphs;
    if (!Array.isArray(glyphs)) return fontData;
    const hasAnyOffsetField = glyphs.some((g) =>
        (g.layers || []).some(
            (l) =>
                l &&
                typeof l === 'object' &&
                ('offset' in l || '_offsetApplied' in l)
        )
    );
    if (!hasAnyOffsetField) return fontData;
    return {
        ...fontData,
        glyphs: glyphs.map((glyph) => {
            const layers = glyph.layers;
            if (!Array.isArray(layers)) return glyph;
            const glyphNeedsChange = layers.some(
                (l) =>
                    l &&
                    typeof l === 'object' &&
                    ('offset' in l || '_offsetApplied' in l)
            );
            if (!glyphNeedsChange) return glyph;
            return {
                ...glyph,
                layers: layers.map((layer) => {
                    if (
                        !layer ||
                        typeof layer !== 'object' ||
                        (!('offset' in layer) && !('_offsetApplied' in layer))
                    ) {
                        return layer;
                    }
                    const dx = isWorkingCopyWithOffsetApplied(layer)
                        ? 0
                        : getDrawingOffsetValue(layer);
                    return cloneDrawingWithXOffset(layer, dx, {
                        dropOffset: true
                    });
                })
            };
        })
    };
}
