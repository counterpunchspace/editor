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

/**
 * Shift a canvas working copy's shapes & anchors from stored space into real
 * (display) coordinates by adding `drawing.offset`. Preserves `drawing.offset`
 * so the working copy remembers its storage offset.
 */
export function applyDrawingOffsetToWorkingCopy<
    T extends {
        offset?: number;
        shapes?: unknown[];
        anchors?: Array<{ x: number; y: number }>;
    }
>(drawing: T): T {
    const dx = getDrawingOffsetValue(drawing);
    if (dx !== 0) {
        shiftRawDrawingContentsX(drawing, dx);
    }
    return drawing;
}

/**
 * Convert a canvas working copy (in real coordinates) back to stored space by
 * subtracting `drawing.offset` on a shallow-cloned copy of shapes & anchors.
 * Preserves `drawing.offset` for Y.Doc / RustDocStore persistence.
 */
export function stripDrawingOffsetFromWorkingCopy<
    T extends {
        offset?: number;
        shapes?: unknown[];
        anchors?: Array<{ x: number; y: number }>;
    }
>(drawing: T): T {
    const dx = getDrawingOffsetValue(drawing);
    if (dx === 0) return drawing;
    const copy = JSON.parse(JSON.stringify(drawing)) as T;
    shiftRawDrawingContentsX(copy, -dx);
    return copy;
}

/**
 * Bake any non-zero drawing `offset` into `shapes` and `anchors` and remove
 * `offset` before exporting to file formats that do not support it.
 */
export function bakeFontDrawingOffsetsForExport<
    T extends {
        glyphs?: Array<{
            layers?: Array<{
                offset?: number;
                shapes?: unknown[];
                anchors?: Array<{ x: number; y: number }>;
            }>;
        }>;
    }
>(fontData: T): T {
    const hasAnyOffset = (fontData.glyphs || []).some((g) =>
        (g.layers || []).some((l) => getDrawingOffsetValue(l) !== 0)
    );
    if (!hasAnyOffset) return fontData;
    const cloned = JSON.parse(JSON.stringify(fontData)) as T;
    for (const glyph of cloned.glyphs || []) {
        for (const layer of glyph.layers || []) {
            const dx = getDrawingOffsetValue(layer);
            if (dx !== 0) {
                shiftRawDrawingContentsX(layer, dx);
            }
            delete layer.offset;
        }
    }
    return cloned;
}
