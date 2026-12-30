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

/** What an anchor, a guide or a component is called; contours have no name. */
const nameOf = (item: Item): string | undefined => {
    const inner = unwrapShape(item);
    return inner?.nodes || inner?.nodetype
        ? undefined
        : (inner?.reference ?? inner?.name ?? '');
};

/** A transform may be stored as a matrix or as its parts, in any order. */
export const affineOf = (transform: Item['transform']): number[] =>
    (Array.isArray(transform)
        ? transform
        : DecomposedAffineTransform.toAffine(transform ?? {})
    ).map((value: number) => Math.round(value * 1e6) / 1e6 + 0);

/** What the item looks like; a structural edit may replace its ids. */
const contentOf = (item: Item): string => {
    const inner = unwrapShape(item);
    return JSON.stringify([
        nameOf(item),
        inner?.nodetype,
        inner?.x,
        inner?.y,
        inner?.pos && [inner.pos.x, inner.pos.y, inner.pos.angle],
        inner?.reference && affineOf(inner.transform),
        inner?.nodes?.map((node: Item) => [node.x, node.y, node.nodetype])
    ]);
};

/**
 * Map old indices to new ones. An item is the same if it has the same id, or
 * else the same content: a structural edit writes all contours of a drawing
 * anew, with new ids. When no id is left to go by, an item that has changed as
 * well is told by its name, its nodes or its neighbours (`matchChanged`).
 * Anything else is gone. An index that never belonged to the old list stays
 * as it is.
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

/** Whether two items look the same, whatever their ids. */
export const isSameItem = (a: unknown, b: unknown): boolean =>
    !!a && !!b && contentOf(a) === contentOf(b);

type Match = (oldIndex: number, newIndex: number | undefined) => void;

function matchItems(oldItems: Item[], newItems: Item[]): Map<number, number> {
    const matches = new Map<number, number>();
    const openNew = new Set(newItems.keys());
    const match: Match = (oldIndex, newIndex) => {
        if (newIndex === undefined || !openNew.delete(newIndex)) return;
        matches.set(oldIndex, newIndex);
    };
    const openOld = (): number[] =>
        [...oldItems.keys()].filter((index) => !matches.has(index));
    const byId = new Map<string, number>();
    for (const [index, item] of newItems.entries())
        for (const id of idsOf(item)) byId.set(id, index);
    for (const [index, item] of oldItems.entries())
        match(index, byId.get(idsOf(item).find((id) => byId.has(id)) ?? ''));
    const idsSurvive = matches.size > 0;

    const newByContent = groupBy([...openNew], (i) => contentOf(newItems[i]));
    for (const index of openOld())
        match(index, newByContent.get(contentOf(oldItems[index]))?.shift());

    // Where ids survive, one that is gone says the item is gone.
    const unknown = (items: Item[], indices: number[]): number[] =>
        indices.filter(
            (index) => !idsSurvive || idsOf(items[index]).length === 0
        );
    matchChanged(
        oldItems,
        newItems,
        unknown(oldItems, openOld()),
        unknown(newItems, [...openNew]),
        matches,
        match
    );
    return matches;
}

function groupBy<K>(
    indices: number[],
    keyOf: (index: number) => K
): Map<K, number[]> {
    const groups = new Map<K, number[]>();
    for (const index of indices) {
        const key = keyOf(index);
        const group = groups.get(key);
        if (group) group.push(index);
        else groups.set(key, [index]);
    }
    return groups;
}

function matchChanged(
    oldItems: Item[],
    newItems: Item[],
    oldIndices: number[],
    newIndices: number[],
    matches: ReadonlyMap<number, number>,
    match: Match
): void {
    // By name, while the count of that name is the same.
    const newNames = groupBy(newIndices, (index) => nameOf(newItems[index]));
    for (const [name, group] of groupBy(oldIndices, (index) =>
        nameOf(oldItems[index])
    )) {
        const others = newNames.get(name) ?? [];
        if (name !== undefined && others.length === group.length)
            group.forEach((index, position) => match(index, others[position]));
    }
    // A contour, by at least half of its nodes.
    const nodesOf = (item: Item): Item[] | undefined =>
        unwrapShape(item)?.nodes;
    for (const index of oldIndices) {
        const nodes = nodesOf(oldItems[index]);
        if (!nodes) continue;
        const known = new Set(nodes.map(contentOf));
        const shared = (candidate: number): number => {
            const others = nodesOf(newItems[candidate]) ?? [];
            const count = others.filter((n) => known.has(contentOf(n))).length;
            return count * 2 >= Math.min(nodes.length, others.length)
                ? count
                : 0;
        };
        const taken = new Set(matches.values());
        const [best] = newIndices
            .filter((candidate) => !taken.has(candidate) && shared(candidate))
            .sort((a, b) => shared(b) - shared(a));
        match(index, best);
    }
    // A node, by its place between two nodes that are known.
    if (matches.size === 0) return;
    const [oldOpen, newOpen] = [new Set(oldIndices), new Set(newIndices)];
    for (const used of matches.values()) newOpen.delete(used);
    for (let start = 0; start < oldItems.length; start++) {
        if (matches.has(start) || !oldItems[start]?.nodetype) continue;
        let end = start;
        while (end < oldItems.length && !matches.has(end)) end++;
        const from = start === 0 ? 0 : matches.get(start - 1)! + 1;
        const to =
            end === oldItems.length ? newItems.length : matches.get(end)!;
        const run = oldItems.slice(start, end);
        const isSame = (item: Item, offset: number): boolean =>
            oldOpen.has(start + offset) &&
            newOpen.has(from + offset) &&
            newItems[from + offset].nodetype === item.nodetype;
        if (to - from === run.length && run.every(isSame))
            for (const offset of run.keys())
                match(start + offset, from + offset);
        start = end;
    }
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
