/**
 * Finds out where the items of the font’s lists went when the documents
 * changed the model while a script waited (see `held-items.ts`).
 */
import {
    listKey,
    noteItemMoves,
    type GlyphStep,
    type ItemPlaces
} from './held-items';
import {
    clearRustDocProxies,
    closeRustDoc,
    copyRustDoc,
    getRustDocBackend,
    getRustDocMetaRevision,
    getRustDocTopologyRevision,
    readChangedGlyphs
} from './rust-doc-store';
import { isRecord } from './type-guards';

type Item = Record<string, unknown>;
const items = (value: unknown): Item[] =>
    Array.isArray(value)
        ? value.map((item: unknown) => (isRecord(item) ? item : {}))
        : [];
const text = (value: unknown): string =>
    typeof value === 'string' ? value : '';

class Places {
    readonly found = new Map<string, ItemPlaces>();
    readonly glyphs = new Map<string, GlyphStep>();
    stationIds: string[] = [];

    get hasOtherNames(): boolean {
        return [...this.glyphs].some(([was, { name }]) => was !== name);
    }

    /** Compares one list; returns the pairs of items that are the same. */
    compare(
        path: (string | number)[],
        before: Item[],
        after: Item[],
        nameOf: (item: Item) => string,
        idOf: (item: Item) => string = ({ id }) => text(id)
    ): [Item, number, Item][] {
        const placeById = new Map(
            after.flatMap((item, place): [string, number][] => {
                const id = idOf(item);
                return id ? [[id, place]] : [];
            })
        );
        const pairs: [Item, number, Item][] = [];
        const places = before.map((item, place) => {
            const id = idOf(item);
            // Without an id, only a list of the same length tells.
            const now = id
                ? placeById.get(id)
                : before.length === after.length && !idOf(after[place])
                  ? place
                  : undefined;
            if (now === undefined) return nameOf(item);
            pairs.push([item, place, after[now]]);
            return now;
        });
        if (places.some((now, place) => now !== place))
            this.found.set(listKey(path), places);
        return pairs;
    }

    compareGlyph(index: number, before: Item, after: Item): void {
        const inGlyph = `glyph “${text(after.name)}”`;
        const path = ['glyphs', index, 'layers'];
        const drawings = this.compare(
            path,
            items(before.layers),
            items(after.layers),
            ({ name, id }) =>
                `The drawing “${text(name) || text(id)}” of ${inGlyph}`
        );
        for (const [was, place, is] of drawings) {
            const at = [...path, place];
            for (const [key, kind] of [
                ['anchors', 'anchor'],
                ['guides', 'guide']
            ])
                this.compare(
                    [...at, key],
                    items(was[key]),
                    items(is[key]),
                    ({ name }) =>
                        name
                            ? `The ${kind} “${text(name)}” of ${inGlyph}`
                            : `A ${kind} of ${inGlyph}`
                );
            const shapes = this.compare(
                [...at, 'shapes'],
                items(was.shapes),
                items(is.shapes),
                ({ reference }) =>
                    reference
                        ? `The component “${text(reference)}” of ${inGlyph}`
                        : `A contour of ${inGlyph}`
            );
            for (const [shape, shapePlace, now] of shapes)
                this.compare(
                    [...at, 'shapes', shapePlace, 'nodes'],
                    items(shape.nodes),
                    items(now.nodes),
                    () => `A point of ${inGlyph}`
                );
        }
    }
}

const readJson = (handle: number, path: (string | number)[]): unknown => {
    const json = getRustDocBackend().doc_get_path_json(
        handle,
        JSON.stringify(path)
    );
    return typeof json === 'string' && json ? JSON.parse(json) : undefined;
};

/** The font’s stations, instances or axes, as far as they tell them apart. */
function fontItems(handle: number, list: string): Item[] {
    const backend = getRustDocBackend();
    const count = Math.max(
        0,
        backend.doc_array_len(handle, JSON.stringify([list]))
    );
    return Array.from({ length: count }, (_, place) => ({
        id: readJson(handle, [list, place, 'id']),
        tag: list === 'axes' && readJson(handle, [list, place, 'tag']),
        name: readJson(handle, [list, place, 'name'])
    }));
}

function itemName({ name, tag, id }: Item): string {
    const [first] = isRecord(name) ? Object.values(name) : [name];
    return text(first) || text(tag) || text(id);
}

type PlacedGlyph = { place: number; glyph: Item };

/** Finds a glyph by its stored id; by name if one of the two has none. */
function glyphFinder(
    among: PlacedGlyph[]
): (was: PlacedGlyph) => PlacedGlyph | undefined {
    const byId = new Map(among.map((is) => [text(is.glyph.id), is]));
    const byName = new Map(among.map((is) => [text(is.glyph.name), is]));
    return ({ glyph: { id, name } }) => {
        const named = byName.get(text(name));
        return (
            (text(id) && byId.get(text(id))) ||
            (text(id) && text(named?.glyph.id) ? undefined : named)
        );
    };
}

function placesBetween(before: number, after: number): Places {
    const places = new Places();
    const changed = readChangedGlyphs(before, after) ?? [];
    const read = (handle: number, place: number | null): PlacedGlyph[] => {
        const glyph = place !== null && readJson(handle, ['glyphs', place]);
        return place !== null && isRecord(glyph) ? [{ place, glyph }] : [];
    };
    const findNow = glyphFinder(
        changed.flatMap(({ afterIndex }) => read(after, afterIndex))
    );
    for (const { beforeIndex } of changed)
        for (const was of read(before, beforeIndex)) {
            const is = findNow(was);
            places.glyphs.set(text(was.glyph.name), {
                name: is ? text(is.glyph.name) : null,
                place: was.place,
                drawingIds: items(was.glyph.layers).map(({ id }) => text(id))
            });
            if (is) places.compareGlyph(was.place, was.glyph, is.glyph);
        }
    if (
        getRustDocTopologyRevision(before) !==
            getRustDocTopologyRevision(after) ||
        places.hasOtherNames
    ) {
        const [names, namesNow] = [before, after].map((handle) =>
            items(
                (
                    JSON.parse(
                        getRustDocBackend().doc_glyph_names_json(handle)
                    ) as unknown[]
                ).map((name) => ({ name }))
            )
        );
        const nameNow = (name: string): string => {
            const glyph = places.glyphs.get(name);
            return glyph ? (glyph.name ?? '') : name;
        };
        places.compare(
            ['glyphs'],
            names.map(({ name }) => ({ name, now: nameNow(text(name)) })),
            namesNow.map(({ name }) => ({ name, now: name })),
            ({ name }) => `The glyph “${text(name)}”`,
            ({ now }) => text(now)
        );
    }
    if (getRustDocMetaRevision(before) !== getRustDocMetaRevision(after)) {
        for (const [list, kind] of [
            ['masters', 'station'],
            ['instances', 'instance'],
            ['axes', 'axis']
        ]) {
            const was = fontItems(before, list);
            const pairs = places.compare(
                [list],
                was,
                fontItems(after, list),
                (item) => `The ${kind} “${itemName(item)}”`,
                ({ id, tag }) => text(id) || text(tag)
            );
            if (list !== 'masters') continue;
            places.stationIds = was.map(({ id }) => text(id));
            for (const [item, place] of pairs) {
                const now = places.found.get(list)?.[place] ?? place;
                places.compare(
                    [list, place, 'guides'],
                    items(readJson(before, [list, place, 'guides'])),
                    items(readJson(after, [list, now, 'guides'])),
                    () => `A guide of the station “${itemName(item)}”`
                );
            }
        }
    }
    return places;
}

/**
 * Call it before the documents change the model of `handle`, and what it
 * returns right after, before anything reads the model.
 */
export function watchItemMoves(handle: number): () => void {
    const before = copyRustDoc(handle);
    return () => {
        try {
            const places = placesBetween(before, handle);
            if (!places.found.size && !places.hasOtherNames) return;
            noteItemMoves(handle, {
                places: places.found,
                glyphs: places.glyphs,
                stationIds: places.stationIds
            });
            // Views made from here on are of the places as they are now.
            clearRustDocProxies(handle);
        } finally {
            closeRustDoc(before);
        }
    };
}
