/**
 * Where the items of a drawing went when the canvas reloads it: a remote edit
 * may have added, removed or reordered contours, nodes, anchors and guides
 * while the user had some of them selected.
 */
import { DecomposedAffineTransform } from '../babelfont-model';

/** The new index of an old item, or null when the item is gone. */
export type IndexMap = (index: number) => number | null;

type Item = Record<string, any>;

const unwrapShape = (shape: Item | null | undefined): Item | undefined =>
    shape?.Path ?? shape?.Component ?? shape ?? undefined;

/** Ids that name the item: its own, or those of its nodes. */
function idsOf(item: Item): string[] {
    const inner = unwrapShape(item);
    const ids = [inner?.id];
    if (!inner?.id && Array.isArray(inner?.nodes))
        for (const node of inner.nodes) ids.push(node?.id);
    return ids.filter((id): id is string => typeof id === 'string' && !!id);
}

const nameOf = (item: Item): string => {
    const inner = unwrapShape(item);
    return JSON.stringify([inner?.reference, inner?.name, inner?.nodetype]);
};

/** A transform may be stored as a matrix or as its parts, in any order. */
const affineOf = (transform: Item['transform']): number[] =>
    (Array.isArray(transform)
        ? transform
        : DecomposedAffineTransform.toAffine(transform ?? {})
    ).map((value: number) => Math.round(value * 1e6) / 1e6 + 0);

/** Where the item is; a structural edit may replace its ids. */
const contentOf = (item: Item): string => {
    const inner = unwrapShape(item);
    return JSON.stringify([
        nameOf(item),
        inner?.x,
        inner?.y,
        inner?.pos && [inner.pos.x, inner.pos.y, inner.pos.angle],
        inner?.reference && affineOf(inner.transform),
        inner?.nodes?.map((node: Item) => [node.x, node.y, node.nodetype])
    ]);
};

/**
 * Map old indices to new ones: by id where the item has one, else by content,
 * else by name while the count of that name is the same. Anything else is
 * gone. An index that never belonged to the old list stays as it is.
 */
export function mapItemIndices(
    before: Item[] | null | undefined,
    after: Item[] | null | undefined
): IndexMap {
    const oldItems = before ?? [];
    const newItems = after ?? [];
    let matches: Map<number, number> | null = null;
    return (index) => {
        if (index < 0 || index >= oldItems.length) return index;
        matches ??= matchItems(oldItems, newItems);
        return matches.get(index) ?? null;
    };
}

function matchItems(oldItems: Item[], newItems: Item[]): Map<number, number> {
    const matches = new Map<number, number>();
    const openNew = new Set(newItems.keys());
    const match = (oldIndex: number, newIndex: number | undefined): void => {
        if (newIndex === undefined || !openNew.delete(newIndex)) return;
        matches.set(oldIndex, newIndex);
    };
    const byId = new Map<string, number>();
    for (const [index, item] of newItems.entries())
        for (const id of idsOf(item)) byId.set(id, index);
    const oldIds = oldItems.map(idsOf);
    const sharesIds = oldIds.some((ids) => ids.some((id) => byId.has(id)));
    for (const [index, ids] of oldIds.entries())
        match(index, byId.get(ids.find((id) => byId.has(id)) ?? ''));
    for (const keyOf of [contentOf, nameOf]) {
        const byName = keyOf === nameOf;
        const group = (items: Item[], indices: Iterable<number>) => {
            const groups = new Map<string, number[]>();
            for (const index of indices) {
                // Another content under another id is another item.
                if (byName && sharesIds && idsOf(items[index]).length > 0)
                    continue;
                const key = keyOf(items[index]);
                const members = groups.get(key);
                if (members) members.push(index);
                else groups.set(key, [index]);
            }
            return groups;
        };
        const oldGroups = group(
            oldItems,
            [...oldItems.keys()].filter((index) => !matches.has(index))
        );
        const newGroups = group(newItems, [...openNew]);
        for (const [key, oldIndices] of oldGroups) {
            const newIndices = newGroups.get(key) ?? [];
            if (byName && oldIndices.length !== newIndices.length) continue;
            oldIndices.forEach((oldIndex, position) =>
                match(oldIndex, newIndices[position])
            );
        }
    }
    return matches;
}

export type DrawingIndexMaps = {
    shape: IndexMap;
    anchor: IndexMap;
    guide: IndexMap;
    /** A node as contour and node index, or null when either is gone. */
    node<T extends { contourIndex: number; nodeIndex: number }>(
        point: T
    ): T | null;
};

type DrawingItems = {
    shapes?: unknown;
    anchors?: unknown;
    guides?: unknown;
} | null;

const list = (value: unknown): Item[] =>
    Array.isArray(value) ? (value as Item[]) : [];

export function mapDrawingIndices(
    before: DrawingItems,
    after: DrawingItems
): DrawingIndexMaps {
    const oldShapes = list(before?.shapes);
    const newShapes = list(after?.shapes);
    const shape = mapItemIndices(oldShapes, newShapes);
    const nodeMaps = new Map<number, IndexMap>();
    return {
        shape,
        anchor: mapItemIndices(list(before?.anchors), list(after?.anchors)),
        guide: mapItemIndices(list(before?.guides), list(after?.guides)),
        node(point) {
            const contourIndex = shape(point.contourIndex);
            if (contourIndex === null) return null;
            let map = nodeMaps.get(point.contourIndex);
            if (!map) {
                map = mapItemIndices(
                    unwrapShape(oldShapes[point.contourIndex])?.nodes,
                    unwrapShape(newShapes[contourIndex])?.nodes
                );
                nodeMaps.set(point.contourIndex, map);
            }
            const nodeIndex = map(point.nodeIndex);
            return nodeIndex === null
                ? null
                : { ...point, contourIndex, nodeIndex };
        }
    };
}

/** Map a list of indices, without the ones that are gone. */
export function keepMapped<T, R>(
    items: readonly T[],
    map: (item: T) => R | null
): R[] {
    return items.map(map).filter((item): item is Awaited<R> => item !== null);
}
