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
/** A glyph that changed in a step, under the name it had before. */
export type GlyphStep = {
    /** Null when it is gone. */
    name: string | null;
    place: number;
    drawingIds: string[];
};
export type ItemMovesFound = {
    places: Map<string, ItemPlaces>;
    glyphs: Map<string, GlyphStep>;
    /** The stations as they were, when they changed. */
    stationIds: string[];
};
type ItemStep = ItemMovesFound & { epoch: number };

/** Shared by the page’s bundles, whose proxies are the same objects. */
type ItemMoves = {
    epoch: number;
    stepsByDoc: Map<number, ItemStep[]>;
    /** The epoch of the latest step each document no longer has. */
    droppedByDoc: Map<number, number>;
    /** Told each new epoch; Python keeps it, as asking for it is slow. */
    listeners: Set<(epoch: number) => void>;
};
/** Steps kept for each document, far more than anything held waits for. */
const MAX_STEPS = 10000;
const ITEM_MOVES_GLOBAL = Symbol.for('counterpunch.itemMoves');
const shared = globalThis as typeof globalThis & {
    [ITEM_MOVES_GLOBAL]?: ItemMoves;
};
/** Something made at another epoch than this one has steps to follow. */
export const itemMoves: ItemMoves = (shared[ITEM_MOVES_GLOBAL] ??= {
    epoch: 0,
    stepsByDoc: new Map(),
    droppedByDoc: new Map(),
    listeners: new Set()
});

export class ItemGoneError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ItemGoneError';
    }
}
const itemGone = (item: string): ItemGoneError =>
    new ItemGoneError(
        `${item} was deleted while the script waited, so the script can’t read or change it any more.`
    );

export const listKey = (path: ListPath): string => path.join('\0');

export function noteItemMoves(handle: number, found: ItemMovesFound): void {
    itemMoves.epoch += 1;
    const steps = itemMoves.stepsByDoc.get(handle);
    const step = { epoch: itemMoves.epoch, ...found };
    if (steps) steps.push(step);
    else itemMoves.stepsByDoc.set(handle, [step]);
    if (steps && steps.length > MAX_STEPS) {
        const dropped = steps.splice(0, MAX_STEPS / 2);
        itemMoves.droppedByDoc.set(handle, dropped[dropped.length - 1].epoch);
    }
    for (const listener of [...itemMoves.listeners])
        try {
            listener(itemMoves.epoch);
        } catch {
            // The window it belongs to is closed.
            itemMoves.listeners.delete(listener);
        }
}

export function forgetItemMoves(handle: number): void {
    itemMoves.stepsByDoc.delete(handle);
    itemMoves.droppedByDoc.delete(handle);
}

function stepsBetween(handle: number, from: number, to: number): ItemStep[] {
    if (from < (itemMoves.droppedByDoc.get(handle) ?? 0))
        throw new ItemGoneError(
            'So much has changed since the script got this item that it can’t be found any more. Get it from the font again.'
        );
    const steps = itemMoves.stepsByDoc.get(handle) ?? [];
    // Mostly only the last few are new.
    let first = steps.length;
    while (first > 0 && steps[first - 1].epoch > from) first -= 1;
    return steps.slice(first).filter(({ epoch }) => epoch <= to);
}

function takeStep(path: ListPath, { places }: ItemStep): ListPath {
    return path.map((segment, at) => {
        if (typeof segment !== 'number') return segment;
        const place = places.get(listKey(path.slice(0, at)))?.[segment];
        if (typeof place === 'string') throw itemGone(place);
        return place ?? segment;
    });
}

/** Where `path`, as it was at epoch `from`, is at epoch `to`. */
export function followPath(
    handle: number,
    path: ListPath,
    from: number,
    to = itemMoves.epoch
): ListPath {
    // A view of the font itself, or of one of its lists, never moves.
    if (!path.some((segment) => typeof segment === 'number')) return path;
    return stepsBetween(handle, from, to).reduce(takeStep, path);
}

/**
 * An item as Python’s objects name it: by its glyph’s name and its drawing’s
 * id, or its station’s id, and then by its places (`shapes`, 1, `nodes`, 3).
 */
export type NamedItem = {
    glyphName: string | null;
    ownerId: string | null;
    path: ListPath;
};

/** What `item`, as it was named at epoch `from`, is called now. */
export function followNamedItem(
    handle: number,
    item: NamedItem,
    from: number
): NamedItem {
    let { glyphName, path } = item;
    const { ownerId } = item;
    for (const step of stepsBetween(handle, from, itemMoves.epoch)) {
        let list = step.stationIds;
        let listPath: ListPath = ['masters'];
        if (glyphName !== null) {
            const glyph = step.glyphs.get(glyphName);
            if (!glyph) continue;
            if (glyph.name === null) throw itemGone(`The glyph “${glyphName}”`);
            glyphName = glyph.name;
            list = glyph.drawingIds;
            listPath = ['glyphs', glyph.place, 'layers'];
        }
        const place = ownerId === null ? -1 : list.indexOf(ownerId);
        if (place < 0) continue;
        path = takeStep([...listPath, place, ...path], step).slice(
            listPath.length + 1
        );
    }
    return { glyphName, ownerId, path };
}
