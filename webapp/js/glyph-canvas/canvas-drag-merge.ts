/**
 * A remote edit that arrives while the user drags. The canvas copy then holds
 * the drag and the model holds the remote edit, and the end of the drag writes
 * the whole copy. So the copy is rebuilt here: the model’s drawing, with only
 * what the drag moved put on top of it.
 */
import type { Babelfont } from '../babelfont';
import { cloneJsonValue as clone } from '../model-helpers';
import { mapDrawingIndices } from './canvas-selection-remap';

type Item = Record<string, any>;
type Drawing = Babelfont.Layer;

const differs = (a: unknown, b: unknown): boolean =>
    typeof a === 'number' && typeof b === 'number'
        ? // Taking the drawing offset off again leaves rounding noise.
          Math.abs(a - b) > 0.000001
        : a !== b && JSON.stringify(a) !== JSON.stringify(b);
const unwrap = (shape: Item | undefined): Item | undefined =>
    shape?.Path ?? shape?.Component ?? shape;

const NODE_FIELDS = ['x', 'y', 'nodetype', 'smooth', 'format_specific'];
const SHAPE_FIELDS = ['transform', 'closed', 'format_specific'];
const DRAWING_FIELDS = ['width', 'offset'];

/** Put the fields that `ours` changed since `base` on top of `target`. */
function carry(
    fields: string[],
    base: Item | undefined,
    ours: Item | undefined,
    target: Item | undefined,
    nextBase: Item | undefined
): void {
    if (!base || !ours || !target || !nextBase) return;
    for (const field of fields) {
        if (!differs(base[field], ours[field])) continue;
        target[field] = clone(ours[field]);
        // Still a change at the next remote edit of this drag.
        nextBase[field] = clone(base[field]);
    }
}

const nodeIds = (shape: Item): string[] =>
    [
        unwrap(shape)?.id,
        ...(unwrap(shape)?.nodes ?? []).map((n: Item) => n.id)
    ].filter((id): id is string => typeof id === 'string' && id !== '');

/**
 * Merge three states of one drawing, all in stored coordinates: as it was
 * when the drag began, as the canvas shows it, and as the model has it now.
 * During a drag the canvas adds shapes at the end only (Alt duplicates).
 *
 * `base` in the result is what the merged drawing would be without the drag,
 * for the next merge.
 */
export function mergeDraggedDrawing(
    base: Drawing,
    ours: Drawing,
    theirs: Drawing
): { drawing: Drawing; base: Drawing } {
    const baseShapes = (base.shapes ?? []) as Item[];
    const ourShapes = (ours.shapes ?? []) as Item[];
    const added = ourShapes.slice(baseShapes.length);
    // The model may have the duplicates already.
    const addedIds = new Set(added.flatMap(nodeIds));
    const nextBase = clone(theirs);
    nextBase.shapes = ((nextBase.shapes ?? []) as Item[]).filter(
        (shape) => !nodeIds(shape).some((id) => addedIds.has(id))
    ) as Babelfont.Shape[];
    const drawing = clone(nextBase);

    carry(
        DRAWING_FIELDS,
        base as Item,
        ours as Item,
        drawing as Item,
        nextBase as Item
    );
    const maps = mapDrawingIndices(base, nextBase);
    const merged = drawing.shapes as Item[];
    const next = nextBase.shapes as Item[];
    for (const [shapeIndex, baseShape] of baseShapes.entries()) {
        const index = maps.shape(shapeIndex);
        if (index === null) continue;
        const before = unwrap(baseShape);
        const now = unwrap(ourShapes[shapeIndex]);
        carry(
            SHAPE_FIELDS,
            before,
            now,
            unwrap(merged[index]),
            unwrap(next[index])
        );
        for (const nodeIndex of (before?.nodes ?? []).keys()) {
            const node = now?.nodes?.[nodeIndex];
            const old = before!.nodes[nodeIndex];
            if (
                !NODE_FIELDS.some((field) => differs(old[field], node?.[field]))
            )
                continue;
            const at = maps.node({ contourIndex: shapeIndex, nodeIndex });
            if (!at) continue;
            carry(
                NODE_FIELDS,
                old,
                node,
                unwrap(merged[at.contourIndex])?.nodes?.[at.nodeIndex],
                unwrap(next[at.contourIndex])?.nodes?.[at.nodeIndex]
            );
        }
    }
    for (const [field, fields, map] of [
        ['anchors', ['x', 'y'], maps.anchor],
        ['guides', ['pos'], maps.guide]
    ] as const) {
        const items = (drawing as Item)[field] as Item[] | undefined;
        for (const [oldIndex, item] of (
            ((base as Item)[field] ?? []) as Item[]
        ).entries()) {
            const index = map(oldIndex);
            if (index === null) continue;
            carry(
                [...fields],
                item,
                (ours as Item)[field]?.[oldIndex],
                items?.[index],
                (nextBase as Item)[field]?.[index]
            );
        }
    }
    merged.push(...clone(added));
    return { drawing, base: nextBase };
}
