/**
 * A remote edit that arrives while the user drags. The canvas copy then holds
 * the drag and the document holds the remote edit, and the end of the drag
 * writes the whole copy. So the copy is rebuilt here: the document’s drawing,
 * moved by as much as the drag has moved its items so far.
 */
import type { Babelfont } from '../babelfont';
import { DecomposedAffineTransform } from '../babelfont-model';
import { cloneJsonValue as clone } from '../model-helpers';
import {
    affineOf,
    mapDrawingIndices,
    type DrawingIndexMaps
} from './canvas-selection-remap';

type Item = Record<string, any>;
type Drawing = Babelfont.Layer;

const isNumber = (value: any): value is number => typeof value === 'number';
const isRecord = (value: any): value is Item =>
    !!value && typeof value === 'object' && !Array.isArray(value);
const differs = (a: any, b: any): boolean =>
    isNumber(a) && isNumber(b)
        ? // Taking the drawing offset off again leaves rounding noise.
          Math.abs(a - b) > 0.000001
        : a !== b && JSON.stringify(a) !== JSON.stringify(b);
const unwrap = (shape: Item | undefined): Item | undefined =>
    shape?.Path ?? shape?.Component ?? shape;

/** `theirs`, changed the way `ours` was changed from `base`. */
function rebase(base: any, ours: any, theirs: any): any {
    if (!differs(base, ours)) return theirs;
    if (!differs(base, theirs)) return clone(ours);
    if ([base, ours, theirs].every(isNumber))
        return Math.round((theirs + (ours - base)) * 1e9) / 1e9;
    if ([base, ours, theirs].every(isRecord))
        return rebaseKeys(base, ours, theirs);
    if ([base, ours, theirs].every(Array.isArray)) {
        const lists = [base, ours, theirs] as Item[][];
        if (lists.flat().every((item) => isRecord(item) && item.id)) {
            const byId = (items: Item[]): Item =>
                Object.fromEntries(items.map((item) => [item.id, item]));
            const [old, now, target] = lists.map(byId);
            return Object.values(rebaseKeys(old, now, target));
        }
        if (lists.every((items) => items.length === theirs.length))
            return theirs.map((item: any, index: number) =>
                rebase(base[index], ours[index], item)
            );
    }
    // What the collaborator removed as a whole stays removed.
    return theirs === undefined && typeof base === 'object' && base
        ? undefined
        : clone(ours);
}

function rebaseKeys(base: Item, ours: Item, theirs: Item): Item {
    const result: Item = {};
    for (const key of new Set([...Object.keys(theirs), ...Object.keys(ours)])) {
        const value = rebase(base[key], ours[key], theirs[key]);
        if (value !== undefined) result[key] = value;
    }
    return result;
}

/** Transforms come as a matrix or in parts; the result is written as `theirs`. */
function rebaseTransform(base: any, ours: any, theirs: any): any {
    if (!theirs || !differs(affineOf(base), affineOf(ours))) return theirs;
    const like = (transform: any): any =>
        Array.isArray(theirs)
            ? affineOf(transform)
            : isRecord(transform) && transform.order === theirs.order
              ? transform
              : DecomposedAffineTransform.fromAffine(
                    affineOf(transform),
                    theirs.order
                );
    return rebase(like(base), like(ours), theirs);
}

/** Move one item of the merged drawing the way the drag moved it. */
function moveItem(
    base: Item | undefined,
    ours: Item | undefined,
    target: Item | undefined
): void {
    if (!base || !ours || !target) return;
    for (const key of new Set([...Object.keys(base), ...Object.keys(ours)])) {
        if (key === 'id' || key === 'nodes') continue;
        const merge = key === 'transform' ? rebaseTransform : rebase;
        const value = merge(base[key], ours[key], target[key]);
        if (value === undefined) delete target[key];
        else target[key] = value;
    }
}

/**
 * Merge three states of one drawing, all in stored coordinates: as it was
 * without the drag, as the canvas shows it, and as the document has it now.
 * `theirs` must not hold any of the drag, or it counts twice. It is what the
 * next merge of the same drag takes as `base`.
 * During a drag the canvas adds shapes at the end only (Alt duplicates).
 *
 * `map` in the result says where the items of `ours` are in the drawing.
 */
export function mergeDraggedDrawing(
    base: Drawing,
    ours: Drawing,
    theirs: Drawing
): { drawing: Drawing; map: DrawingIndexMaps } {
    const drawing = clone(theirs) as Item;
    const [was, now] = [base, ours] as Item[];
    drawing.width = rebase(was.width, now.width, drawing.width);
    const offset = rebase(
        was.offset ?? 0,
        now.offset ?? 0,
        drawing.offset ?? 0
    );
    if (offset !== (drawing.offset ?? 0)) drawing.offset = offset;

    const maps = mapDrawingIndices(base, theirs);
    const items = (from: Item, field: string): Item[] => from[field] ?? [];
    const shapes = items(drawing, 'shapes');
    const baseShapes = items(was, 'shapes');
    const ourShapes = items(now, 'shapes');
    for (const [contourIndex, shape] of baseShapes.entries()) {
        const index = maps.shape(contourIndex);
        if (index === null) continue;
        const [before, after] = [
            unwrap(shape),
            unwrap(ourShapes[contourIndex])
        ];
        moveItem(before, after, unwrap(shapes[index]));
        for (const [nodeIndex, node] of items(
            before ?? {},
            'nodes'
        ).entries()) {
            const moved = after?.nodes?.[nodeIndex];
            if (!differs(node, moved)) continue;
            const at = maps.node({ contourIndex, nodeIndex });
            if (at)
                moveItem(
                    node,
                    moved,
                    unwrap(shapes[at.contourIndex])?.nodes?.[at.nodeIndex]
                );
        }
    }
    for (const [field, map] of [
        ['anchors', maps.anchor],
        ['guides', maps.guide]
    ] as const)
        for (const [oldIndex, item] of items(was, field).entries()) {
            const index = map(oldIndex);
            if (index !== null)
                moveItem(
                    item,
                    items(now, field)[oldIndex],
                    items(drawing, field)[index]
                );
        }
    drawing.shapes = [...shapes, ...clone(ourShapes.slice(baseShapes.length))];
    const shape = (index: number): number | null =>
        index < baseShapes.length
            ? maps.shape(index)
            : index - baseShapes.length + shapes.length;
    return {
        drawing: drawing as Drawing,
        map: {
            ...maps,
            shape,
            node(point) {
                if (point.contourIndex < baseShapes.length)
                    return maps.node(point);
                const contourIndex = shape(point.contourIndex)!;
                return { ...point, contourIndex };
            }
        }
    };
}
