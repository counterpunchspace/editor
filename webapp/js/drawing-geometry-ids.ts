/**
 * Shapes and nodes are stored under their ids, and a collaborator’s move of
 * one is written under that id. So an edit keeps the id of everything that
 * still exists; only new items get new ids.
 */
import { generateStableId, isPlainObject } from './yjs-prelim';

type Item = Record<string, unknown>;

const idOf = (item: Item | undefined): string | null =>
    typeof item?.id === 'string' && item.id ? item.id : null;
const itemsOf = (value: unknown): Item[] =>
    Array.isArray(value) ? value.filter(isPlainObject) : [];
const nodesOf = (shape: Item | undefined): Item[] | null =>
    Array.isArray(shape?.nodes) ? itemsOf(shape.nodes) : null;

/** Drops the second use of an id: that item is a copy, so a new one. */
function claimIds(items: Item[], claimed: Set<string>): void {
    for (const item of items) {
        const id = idOf(item);
        if (!id || claimed.has(id)) delete item.id;
        else claimed.add(id);
    }
}

function fillIds(
    items: Item[],
    stored: (Item | undefined)[],
    claimed: Set<string>
): void {
    // Among items with ids, one without is new.
    const known = items.some(idOf) ? [] : stored;
    items.forEach((item, index) => {
        if (idOf(item)) return;
        const storedId = idOf(known[index]);
        const id =
            storedId && !claimed.has(storedId) ? storedId : generateStableId();
        claimed.add(id);
        item.id = id;
    });
}

/** A component, or a path with the same kinds of nodes in the same order. */
function isAlike(shape: Item, stored: Item | undefined): boolean {
    if (!stored) return false;
    const nodes = nodesOf(shape);
    const storedNodes = nodesOf(stored);
    if (!nodes || !storedNodes) return nodes === storedNodes;
    return (
        Boolean(shape.closed) === Boolean(stored.closed) &&
        nodes.length === storedNodes.length &&
        nodes.every(
            ({ nodetype }, index) => nodetype === storedNodes[index].nodetype
        )
    );
}

/**
 * Gives every shape and node of an outline about to be written one id of its
 * own. Items keep theirs. In an outline or a path without any ids, such as one
 * a script built, an item is the stored one at its place if that is alike;
 * any other item without an id is new.
 */
export function settleGeometryIds(shapes: unknown, stored: unknown): void {
    const next = itemsOf(shapes);
    const nextNodes = next.flatMap((shape) => nodesOf(shape) ?? []);
    const shapeIds = new Set<string>();
    const nodeIds = new Set<string>();
    claimIds(next, shapeIds);
    claimIds(nextNodes, nodeIds);
    if (next.every(idOf) && nextNodes.every(idOf)) return;
    const before = itemsOf(stored);
    fillIds(
        next,
        next.map((shape, index) =>
            isAlike(shape, before[index]) ? before[index] : undefined
        ),
        shapeIds
    );
    const beforeById = new Map(before.map((shape) => [idOf(shape), shape]));
    for (const shape of next) {
        const nodes = nodesOf(shape);
        if (!nodes) continue;
        const match = beforeById.get(idOf(shape));
        fillIds(
            nodes,
            isAlike(shape, match) ? (nodesOf(match) ?? []) : [],
            nodeIds
        );
    }
}

/** Whether another shape or node now stands where the stored one did. */
export function geometryIdsMoved(previous: unknown, next: unknown): boolean {
    const differ = (left: Item[], right: Item[]): boolean =>
        left.some((item, index) => {
            const before = idOf(item);
            const after = idOf(right[index]);
            return Boolean(before && after && before !== after);
        });
    const previousShapes = itemsOf(previous);
    const nextShapes = itemsOf(next);
    return (
        differ(previousShapes, nextShapes) ||
        previousShapes.some((shape, index) =>
            differ(nodesOf(shape) ?? [], nodesOf(nextShapes[index]) ?? [])
        )
    );
}
