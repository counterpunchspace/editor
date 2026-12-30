/**
 * Objects of the font model that a script holds while it waits: a node, a
 * drawing, a dictionary of a station. They name their data by its places in
 * lists (`glyphs.5.layers.0.shapes.1`), and a collaborator’s change can shift
 * those. When it does, a step says where each item went, by its stored id
 * (`item-moves.ts` finds out). An object made before the step follows it the
 * next time it is used; if its item is gone, it says so. It never reads or
 * writes another item.
 */
type ListPath = (string | number)[];

/** Where the item at each place went; the name of one that is gone. */
export type ItemPlaces = (number | string)[];
type ItemStep = { epoch: number; places: Map<string, ItemPlaces> };

/** Shared by the page’s bundles, whose proxies are the same objects. */
type ItemMoves = { epoch: number; stepsByDoc: Map<number, ItemStep[]> };
const ITEM_MOVES_GLOBAL = Symbol.for('counterpunch.itemMoves');
const shared = globalThis as typeof globalThis & {
    [ITEM_MOVES_GLOBAL]?: ItemMoves;
};
/** Something made at another epoch than this one has steps to follow. */
export const itemMoves: ItemMoves = (shared[ITEM_MOVES_GLOBAL] ??= {
    epoch: 0,
    stepsByDoc: new Map()
});

export class ItemGoneError extends Error {
    constructor(item: string) {
        super(
            `${item} was deleted while the script waited, so the script can’t read or change it any more.`
        );
        this.name = 'ItemGoneError';
    }
}

export const listKey = (path: ListPath): string => path.join('\0');

export function noteItemMoves(
    handle: number,
    places: Map<string, ItemPlaces>
): void {
    itemMoves.epoch += 1;
    const steps = itemMoves.stepsByDoc.get(handle);
    const step = { epoch: itemMoves.epoch, places };
    if (steps) steps.push(step);
    else itemMoves.stepsByDoc.set(handle, [step]);
}

export function forgetItemMoves(handle: number): void {
    itemMoves.stepsByDoc.delete(handle);
}

/** Where `path`, as it was at epoch `from`, is at epoch `to`. */
export function followPath(
    handle: number,
    path: ListPath,
    from: number,
    to = itemMoves.epoch
): ListPath {
    let now = path;
    for (const { epoch, places } of itemMoves.stepsByDoc.get(handle) ?? []) {
        if (epoch <= from || epoch > to) continue;
        const was = now;
        now = was.map((segment, at) => {
            if (typeof segment !== 'number') return segment;
            const place = places.get(listKey(was.slice(0, at)))?.[segment];
            if (typeof place === 'string') throw new ItemGoneError(place);
            return place ?? segment;
        });
    }
    return now;
}
