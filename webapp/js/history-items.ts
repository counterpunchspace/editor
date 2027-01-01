/**
 * Where a history entry’s node, shape, pen point, anchor, guide, station or
 * instance is now. An entry’s path has places in lists (`shapes.1.nodes.3.y`), as they
 * were in the window that made the edit; another person’s edit shifts them.
 * So the entry also keeps the stored id at each place (`itemIds`), and undo
 * and redo look the ids up in the documents as they are. A pen point without
 * an id goes by its key (see pen-point-keys.ts).
 *
 * `HistoryItems` holds the lists and follows a run of writes, so all of a
 * replay can be checked before its first write.
 */
import { readLiveIndexedPairIds } from './change-bridge-ydoc';
import { PEN_POINTS_KEY } from './path-stroke';
import {
    isKeyOfPlace,
    isPenPointAt,
    penPointKeys,
    penPointsByKey
} from './pen-point-keys';
import * as Y from './rust-yrs';
import { isRecord } from './type-guards';

export type EntryPath = (string | number)[];
/** The stored id at each place in a path, in order; null when it has none. */
export type ItemIds = (string | null)[];
export type ItemWrite = 'set' | 'insert' | 'delete';

type ListItem = Record<string, unknown>;
type ListName = 'shapes' | 'anchors' | 'guides';
/** A drawing’s lists as far as they were needed. */
type DrawingLists = Partial<Record<ListName, ListItem[]>>;

const DRAWING_LISTS = ['shapes', 'anchors', 'guides'] as const;
const isDrawingList = (key: unknown): key is ListName =>
    DRAWING_LISTS.some((list) => list === key);

/** Lists found to hold only records, so a long one is looked through once. */
const checkedLists = new WeakSet<object>();
const isItemList = (value: unknown): value is ListItem[] =>
    Array.isArray(value) && (checkedLists.has(value) || value.every(isRecord));
function items(value: unknown): ListItem[] {
    if (!Array.isArray(value)) return [];
    const list = isItemList(value)
        ? value
        : value.map((item: unknown) => (isRecord(item) ? item : {}));
    checkedLists.add(list);
    return list;
}
const idOf = (item: unknown): string | null =>
    isRecord(item) && typeof item.id === 'string' && item.id ? item.id : null;

/** Places by id, as they were when looked for; a write may shift them. */
const placesByList = new WeakMap<ListItem[], Map<string, number>>();
function placeOf(list: ListItem[], id: string, hint = -1): number {
    const isAt = (place: number | undefined): place is number =>
        place !== undefined && idOf(list[place]) === id;
    if (isAt(hint)) return hint;
    let places = placesByList.get(list);
    const known = places?.get(id);
    if (places && known === undefined) return -1;
    if (isAt(known)) return known;
    places = new Map();
    for (const [place, item] of list.entries()) {
        const itemId = idOf(item);
        if (itemId) places.set(itemId, place);
    }
    placesByList.set(list, places);
    return places.get(id) ?? -1;
}

/** Lists made here, which a write may change; others are copied first. */
const ownLists = new WeakSet<ListItem[]>();
function owned(list: ListItem[]): ListItem[] {
    if (ownLists.has(list)) return list;
    const copy = [...list];
    checkedLists.add(copy);
    ownLists.add(copy);
    return copy;
}

/** The list that segment `at` is a place in, or null. */
function listAt(path: EntryPath, at: number): 'font' | 'drawing' | null {
    if (path[0] === 'masters' || path[0] === 'instances')
        return at === 1 || (at === 3 && path[2] === 'guides') ? 'font' : null;
    if (path[0] !== 'glyphs' || path[2] !== 'layers') return null;
    return (at === 5 && isDrawingList(path[4])) ||
        (at === 7 && path[4] === 'shapes' && path[6] === 'nodes') ||
        isPenPointAt(path, at)
        ? 'drawing'
        : null;
}

/** The font’s stations, its instances, or a station’s guides. */
const namesListOfFont = (path: EntryPath): boolean =>
    listAt([...path, 0], path.length) === 'font';

export function namesItemByPlace(path: EntryPath): boolean {
    return path.some(
        (segment, at) => typeof segment === 'number' && listAt(path, at)
    );
}

/** The value at `path` in `list`, the font’s stations or instances. */
export function valueInFont(
    list: unknown,
    path: EntryPath,
    ids: ItemIds | undefined
): unknown {
    let value = list;
    let next = 0;
    for (const [at, segment] of path.entries()) {
        if (!at) continue;
        if (listAt(path, at)) {
            const id = typeof segment === 'number' ? ids?.[next++] : segment;
            value = items(value).find((item) => item.id === id);
        } else value = isRecord(value) ? value[segment] : undefined;
    }
    return value;
}

/** The stored ids at the places of `path`, in `list`, a list of a drawing. */
export function itemIdsIn(list: unknown, path: EntryPath): ItemIds {
    const ids: ItemIds = [];
    let value = list;
    for (let at = 5; at < path.length; at += 1) {
        const segment = path[at];
        const held = valueIn(value, segment);
        if (typeof segment === 'number' && listAt(path, at))
            ids.push(
                isPenPointAt(path, at) && Array.isArray(value)
                    ? penPointKeys(value)[segment]
                    : idOf(held)
            );
        value = held;
    }
    return ids;
}

const valueIn = (value: unknown, key: string | number): unknown =>
    Array.isArray(value)
        ? value[Number(key)]
        : isRecord(value)
          ? value[key]
          : undefined;

/** `value` after a write below it; what isn’t written is shared. */
export function writtenIn(
    value: unknown,
    [key, ...rest]: EntryPath,
    write: ItemWrite,
    written: unknown
): unknown {
    if (key === undefined) return write === 'delete' ? undefined : written;
    // A list that was empty may not be stored.
    if (Array.isArray(value) || (!value && typeof key === 'number')) {
        const list: unknown[] = Array.isArray(value) ? [...value] : [];
        const place = Number(key);
        if (rest.length)
            list[place] = writtenIn(list[place], rest, write, written);
        else
            list.splice(
                place,
                write === 'insert' ? 0 : 1,
                ...(write === 'delete' ? [] : [written])
            );
        return list;
    }
    return {
        ...(isRecord(value) ? value : {}),
        [key]: writtenIn(valueIn(value, key), rest, write, written)
    };
}

/** What tells two states of a list apart; null when a side doesn’t say. */
function sameItems(now: ListItem[], then: ListItem[]): boolean {
    const agree = (left: unknown, right: unknown) =>
        left === undefined || right === undefined || left === right;
    return (
        now.length === then.length &&
        now.every((item, index) => {
            const other = then[index];
            return (
                agree(item.id, other.id) &&
                agree(item.closed, other.closed) &&
                agree(item.nodetype, other.nodetype) &&
                Boolean(item.smooth) === Boolean(other.smooth) &&
                (!item.nodes ||
                    !other.nodes ||
                    sameItems(items(item.nodes), items(other.nodes)))
            );
        })
    );
}

const mapAt = (map: unknown, key: string): Y.Map<unknown> | null => {
    const value = map instanceof Y.Map ? map.get(key) : null;
    return value instanceof Y.Map ? value : null;
};

/** The shapes and nodes a stored structure names. */
function shapesOf(topology: unknown): ListItem[] {
    if (typeof topology !== 'string') return [];
    const parsed: unknown = JSON.parse(topology);
    return items(isRecord(parsed) ? parsed.shapes : null).map((shape) => {
        const { id, c: closed, n, t, s } = shape;
        if (!Array.isArray(n)) return { id };
        const [types, smooth] = [t, s].map((entry) =>
            Array.isArray(entry) ? entry : []
        );
        const nodes = n.map((nodeId: unknown, index) => ({
            id: nodeId,
            nodetype: types[index],
            smooth: smooth[index]
        }));
        return { id, closed, nodes };
    });
}

/** A drawing’s shapes as stored: the structure, positions and shape data. */
export type StoredShapes = {
    topology: unknown;
    positions: Record<string, unknown>;
    data: Record<string, unknown>;
};

export function storedShapes(drawing: unknown): StoredShapes {
    const all = (key: string) => mapAt(drawing, key)?.toJSON() ?? {};
    return {
        topology:
            drawing instanceof Y.Map ? drawing.get('geometryTopology') : null,
        positions: all('nodePositionsById'),
        data: all('shapeDataById')
    };
}

/** Where two states of a list of pen points differ, by key. */
function changedPenPoints(
    before: unknown[],
    after: unknown[]
): string[][] | null {
    const [were, are] = [before, after].map(penPointsByKey);
    if (!were || !are) return null;
    const gone = [...were.keys()].filter((key) => !are.has(key));
    const added = [...are.keys()].filter((key) => !were.has(key));
    // One that moved along its segment can now have another one’s key.
    if (gone.length && added.some(isKeyOfPlace)) return [[]];
    return [
        ...[...gone, ...added].map((key) => [key]),
        ...[...were].flatMap(([key, point]) =>
            are.has(key)
                ? changedLeaves(point, are.get(key)).map((rest) => [
                      key,
                      ...rest
                  ])
                : []
        )
    ];
}

/** Where two stored values differ, down to the single value. */
function changedLeaves(
    before: unknown,
    after: unknown,
    name?: string
): string[][] {
    if (before === after) return [];
    if (
        name === PEN_POINTS_KEY &&
        Array.isArray(before) &&
        Array.isArray(after)
    ) {
        const changed = changedPenPoints(before, after);
        if (changed) return changed;
    }
    const isList = Array.isArray(before) && Array.isArray(after);
    if (isList ? before.length !== after.length : !isRecord(before))
        return [[]];
    if (!isList && !isRecord(after)) return [[]];
    const [was, is] = [before, after].map(
        (value) => new Map(Object.entries(value as object))
    );
    return [...new Set([...was.keys(), ...is.keys()])].flatMap((key) =>
        changedLeaves(was.get(key), is.get(key), key).map((rest) => [
            key,
            ...rest
        ])
    );
}

/** Kept with the shape’s data, but part of its nodes. */
const NODE_DATA_KEY = '_nodeFormatSpecific';

/**
 * Paths, by id, of what differs between two states of a drawing’s shapes.
 * The structure is stored as one value, and so is a node’s position, so one
 * that somebody else writes also replaces what a simultaneous edit did to
 * other contours and nodes, or to the node’s other coordinate.
 */
export function changedShapePaths(
    before: StoredShapes,
    after: StoredShapes
): string[][] {
    const shapes = shapesOf(after.topology);
    const others =
        before.topology === after.topology ? shapes : shapesOf(before.topology);
    const was = new Map(others.map((shape) => [shape.id, shape]));
    return shapes.flatMap((shape) => {
        const other = was.get(shape.id);
        if (!other) return [];
        const id = String(shape.id);
        const changed = changedLeaves(
            before.data[id] ?? {},
            after.data[id] ?? {}
        ).map(([key, nodeId, ...rest]) =>
            key === NODE_DATA_KEY && nodeId !== undefined
                ? ['nodes', nodeId, 'format_specific', ...rest]
                : [key, nodeId, ...rest].filter((part) => part !== undefined)
        );
        if (shape.closed !== other.closed) changed.push(['closed']);
        const [nodes, nodesWere] = [items(shape.nodes), items(other.nodes)];
        const isRebuilt =
            nodes.length !== nodesWere.length ||
            nodes.some((node, place) => node.id !== nodesWere[place].id);
        // The list covers all its nodes.
        if (isRebuilt) changed.push(['nodes']);
        else
            for (const [place, node] of nodes.entries()) {
                const nodeId = String(node.id);
                const [at, atBefore] = [after, before].map(
                    ({ positions }) => positions[nodeId]
                );
                if (at !== atBefore) {
                    const [x, y] = String(at).split(' ');
                    const [xWas, yWas] = String(atBefore).split(' ');
                    if (x !== xWas) changed.push(['nodes', nodeId, 'x']);
                    if (y !== yWas) changed.push(['nodes', nodeId, 'y']);
                }
                for (const flag of ['nodetype', 'smooth'])
                    if (node[flag] !== nodesWere[place][flag])
                        changed.push(['nodes', nodeId, flag]);
            }
        return changed.map((path) => ['shapes', id, ...path]);
    });
}

/** The stored ids of a list of the font. */
function fontItems(list: unknown): ListItem[] {
    const entries: unknown[] =
        list instanceof Y.Array
            ? list.toArray()
            : Array.isArray(list)
              ? list
              : [];
    return entries.map((entry) => ({
        id:
            entry instanceof Y.Map
                ? entry.get('id')
                : isRecord(entry)
                  ? entry.id
                  : undefined
    }));
}

export class HistoryItems {
    /** By document and drawing; null when the drawing is gone. */
    private readonly drawings = new Map<string, DrawingLists | null>();
    /** Drawings of a glyph that was written whole; null once it is deleted. */
    private readonly glyphs = new Map<string, ListItem[] | null>();
    private readonly fontLists = new Map<string, ListItem[]>();
    /** What the documents hold as a shape’s or node’s `format_specific`. */
    private readonly storedData = new WeakMap<ListItem, unknown>();
    /** Lists of pen points, as items whose id is the key. */
    private readonly penPointItems = new WeakMap<unknown[], ListItem[]>();

    constructor(
        private readonly docFor: (documentId: string) => Y.Doc | null,
        private readonly font: Y.Map<unknown>
    ) {}

    private stored(documentId: string, drawingId: string) {
        const glyph = this.docFor(documentId)?.getMap('glyph');
        return mapAt(mapAt(glyph, 'layers'), drawingId);
    }

    private drawing(documentId: string, drawingId: string) {
        const key = `${documentId}\0${drawingId}`;
        let lists = this.drawings.get(key);
        if (lists !== undefined) return lists;
        const glyph = this.glyphs.get(documentId);
        if (glyph === undefined)
            lists = this.stored(documentId, drawingId) ? {} : null;
        else {
            const written = glyph?.find((entry) => entry.id === drawingId);
            lists = written ? wholeDrawing(written) : null;
        }
        this.drawings.set(key, lists);
        return lists;
    }

    private drawingList(
        documentId: string,
        drawingId: string,
        name: ListName
    ): ListItem[] | null {
        const lists = this.drawing(documentId, drawingId);
        if (!lists) return null;
        let list = lists[name];
        if (list) return list;
        const drawing = this.stored(documentId, drawingId);
        if (name === 'shapes')
            list = shapesOf(drawing?.get('geometryTopology'));
        else {
            const byId = mapAt(drawing, `${name}ById`);
            const order = drawing?.get(`${name.slice(0, -1)}Order`);
            list =
                byId && order instanceof Y.Array
                    ? readLiveIndexedPairIds(byId, order, name).map((id) => ({
                          id
                      }))
                    : [];
        }
        lists[name] = list;
        return list;
    }

    /** The list `path` ends at; null when what it belongs to is gone. */
    private list(documentId: string, path: EntryPath): ListItem[] | null {
        const name = path[0] === 'glyphs' ? path[4] : path[0];
        if (path[0] !== 'glyphs') {
            const list =
                this.fontLists.get(String(name)) ??
                fontItems(this.font.get(String(name)));
            this.fontLists.set(String(name), list);
            if (path.length === 1) return list;
            const station = list[Number(path[1])];
            if (!station) return null;
            return Array.isArray(station.guides)
                ? items(station.guides)
                : this.stationGuides(idOf(station));
        }
        if (!isDrawingList(name)) return null;
        const list = this.drawingList(documentId, String(path[3]), name);
        if (!list || path.length < 7) return list;
        return isPenPointAt([...path, 0], path.length)
            ? this.penPoints(documentId, path)
            : items(list[Number(path[5])]?.nodes);
    }

    /** The pen points at `path`, of a contour or of a node. */
    private penPoints(documentId: string, path: EntryPath): ListItem[] | null {
        const at = dataAt(path);
        const points = path
            .slice(at + 1)
            .reduce(valueIn, this.itemData(documentId, path.slice(0, at)));
        if (!Array.isArray(points)) return null;
        let list = this.penPointItems.get(points);
        if (!list) {
            list = penPointKeys(points).map((id) => ({ id }));
            this.penPointItems.set(points, list);
        }
        return list;
    }

    /** The `format_specific` of the shape or node at `path`. */
    private itemData(documentId: string, path: EntryPath): unknown {
        const drawingId = String(path[3]);
        const shape = this.drawingList(documentId, drawingId, 'shapes')?.[
            Number(path[5])
        ];
        const item =
            path.length > 6 ? items(shape?.nodes)[Number(path[7])] : shape;
        if (!shape || !item) return undefined;
        if ('format_specific' in item) return item.format_specific;
        if (!this.storedData.has(item)) {
            const drawing = this.stored(documentId, drawingId);
            const data = mapAt(
                mapAt(drawing, 'shapeDataById'),
                String(shape.id)
            );
            const held =
                item === shape
                    ? mapAt(data, 'format_specific')
                    : mapAt(mapAt(data, NODE_DATA_KEY), String(item.id));
            this.storedData.set(item, held?.toJSON());
        }
        return this.storedData.get(item);
    }

    private stationGuides(stationId: string | null): ListItem[] {
        const stations = this.font.get('masters');
        if (!(stations instanceof Y.Array)) return [];
        const place = fontItems(stations).findIndex(
            (station) => idOf(station) === stationId
        );
        const station: unknown = place < 0 ? null : stations.get(place);
        return fontItems(
            station instanceof Y.Map ? station.get('guides') : null
        );
    }

    private hasNode(documentId: string, drawingId: string, nodeId: string) {
        return !!this.drawingList(documentId, drawingId, 'shapes')?.some(
            (shape) => placeOf(items(shape.nodes), nodeId) >= 0
        );
    }

    /**
     * The ids at the places `path` names, before the write; an inserted
     * item brings its own.
     */
    idsAt(
        documentId: string,
        path: EntryPath,
        write: ItemWrite,
        value: unknown
    ): ItemIds {
        const ids: ItemIds = [];
        path.forEach((segment, at) => {
            if (typeof segment !== 'number' || !listAt(path, at)) return;
            const isInserted = write === 'insert' && at === path.length - 1;
            ids.push(
                idOf(
                    isInserted
                        ? value
                        : this.list(documentId, path.slice(0, at))?.[segment]
                )
            );
        });
        return ids;
    }

    /**
     * `path` with every item at its place now; null when an item is gone,
     * or one to be inserted is there already. `isSpare` tells a node the
     * same step adds or removes: it may name one’s position out of turn.
     */
    find(
        documentId: string,
        path: EntryPath,
        ids: ItemIds | undefined,
        write: ItemWrite,
        value: unknown,
        isSpare: (nodeId: string) => boolean
    ): EntryPath | null {
        // Without the ids, a place may be somebody else’s item by now.
        if (!ids && namesItemByPlace(path)) return null;
        const found = [...path];
        let next = 0;
        if (path[0] === 'glyphs' && path[2] === 'layers' && path.length > 4) {
            const drawingId = String(path[3]);
            if (!this.drawing(documentId, drawingId)) return null;
            if (path[4] === 'nodePositionsById' && path.length === 6) {
                const nodeId = String(path[5]);
                return this.hasNode(documentId, drawingId, nodeId) ||
                    isSpare(nodeId)
                    ? found
                    : null;
            }
        }
        for (let at = 0; at < path.length; at += 1) {
            if (!listAt(path, at)) continue;
            const list = this.list(documentId, found.slice(0, at));
            if (!list) return null;
            const segment = path[at];
            const isPlace = typeof segment === 'number';
            const isInserted = write === 'insert' && at === path.length - 1;
            const recorded = isPlace ? ids?.[next++] : String(segment);
            const id = recorded ?? (isInserted ? idOf(value) : null);
            const place = id
                ? placeOf(list, id, Number(segment))
                : Number(segment);
            if (isInserted) {
                if (id && place >= 0) return null;
                if (isPlace) found[at] = Math.min(segment, list.length);
            } else if (place < 0 || place >= list.length) return null;
            else if (isPlace) found[at] = place;
        }
        return found;
    }

    /**
     * False when a list that is about to be replaced whole is no longer as
     * the edit left it: that would take out someone else’s edit with it.
     */
    isAsLeft(
        documentId: string,
        path: EntryPath,
        left: unknown,
        value: unknown
    ): boolean {
        const isFontList =
            namesListOfFont(path) && Array.isArray(left) && isItemList(left);
        if (isFontList) {
            const now = this.list(documentId, path);
            return (
                now !== null &&
                now.length === left.length &&
                now.every((item, place) => {
                    const [id, other] = [idOf(item), idOf(left[place])];
                    return !id || !other || id === other;
                })
            );
        }
        if (path[0] !== 'glyphs' || path[2] !== 'layers') return true;
        if (path.length === 4)
            return (
                !isRecord(left) ||
                !isRecord(value) ||
                DRAWING_LISTS.every(
                    (name) =>
                        !(name in value) ||
                        this.isAsLeft(
                            documentId,
                            [...path, name],
                            left[name],
                            value[name]
                        )
                )
            );
        const isWholeList =
            isDrawingList(path[4]) &&
            (path.length === 5 || (path.length === 7 && path[6] === 'nodes'));
        if (!isWholeList || !Array.isArray(left)) return true;
        const now = this.list(documentId, path);
        return now !== null && sameItems(now, items(left));
    }

    /** Follows a write to `path`, with every item at its place now. */
    wrote(
        documentId: string,
        path: EntryPath,
        write: ItemWrite,
        value: unknown
    ): void {
        if (path[0] !== 'glyphs') {
            const name = String(path[0]);
            if (!listAt(path, 1) && path.length > 1) return;
            let list = this.list(documentId, [name]) ?? [];
            if (path.length === 4 && path[2] === 'guides') {
                const place = Number(path[1]);
                const guides = this.list(documentId, path.slice(0, 3)) ?? [];
                list = spliced(list, place, 'set', { ...list[place], guides });
            }
            this.fontLists.set(
                name,
                writtenAt(list, path.slice(1), write, value)
            );
            return;
        }
        const isWhole =
            path.length < 4 && (path.length < 3 || path[2] === 'layers');
        if (isWhole) {
            const written: unknown =
                path.length === 2 && isRecord(value) ? value.layers : value;
            for (const key of this.drawings.keys())
                if (key.startsWith(`${documentId}\0`))
                    this.drawings.delete(key);
            this.glyphs.set(
                documentId,
                write === 'delete' || !written
                    ? null
                    : isRecord(written)
                      ? Object.entries(written).map(([id, drawing]) => ({
                            ...(isRecord(drawing) ? drawing : {}),
                            id
                        }))
                      : items(written)
            );
            return;
        }
        if (path[2] !== 'layers') return;
        const key = `${documentId}\0${String(path[3])}`;
        const drawingId = String(path[3]);
        const drawing = this.drawing(documentId, drawingId);
        if (path.length === 4) {
            this.drawings.set(
                key,
                write === 'delete' || !isRecord(value)
                    ? null
                    : drawing
                      ? { ...drawing, ...writtenLists(value) }
                      : wholeDrawing(value)
            );
            return;
        }
        const name = path[4];
        if (!drawing || !isDrawingList(name)) return;
        const list = this.drawingList(documentId, drawingId, name) ?? [];
        const at = dataAt(path);
        const written =
            name === 'shapes' && path[at] === 'format_specific'
                ? writtenAt(
                      list,
                      path.slice(5, at + 1),
                      'set',
                      writtenIn(
                          this.itemData(documentId, path.slice(0, at)),
                          path.slice(at + 1),
                          write,
                          value
                      )
                  )
                : writtenAt(list, path.slice(5), write, value);
        this.drawings.set(key, { ...drawing, [name]: written });
    }
}

/** Where a path in a shape has the shape’s, or its node’s, own fields. */
const dataAt = (path: EntryPath): number => (path[6] === 'nodes' ? 8 : 6);

/** The lists a write of a drawing names; the others stay. */
const writtenLists = (drawing: ListItem): DrawingLists =>
    Object.fromEntries(
        DRAWING_LISTS.filter((name) => Array.isArray(drawing[name])).map(
            (name) => [name, items(drawing[name])]
        )
    );
const wholeDrawing = (drawing: ListItem): DrawingLists => ({
    shapes: [],
    anchors: [],
    guides: [],
    ...writtenLists(drawing)
});

function spliced(
    list: ListItem[],
    place: number,
    write: ItemWrite,
    value: unknown
): ListItem[] {
    const next = owned(list);
    const [item] = write === 'delete' ? [] : items([value]);
    next.splice(place, write === 'insert' ? 0 : 1, ...(item ? [item] : []));
    const places = placesByList.get(next);
    const id = idOf(item);
    if (id && !places?.has(id)) places?.set(id, place);
    return next;
}

/** `list` after a write below it; only what is compared is followed. */
function writtenAt(
    list: ListItem[],
    path: EntryPath,
    write: ItemWrite,
    value: unknown
): ListItem[] {
    if (!path.length) return write === 'delete' ? [] : items(value);
    const place =
        typeof path[0] === 'number' ? path[0] : placeOf(list, path[0]);
    if (place < 0) return list;
    if (path.length === 1) return spliced(list, place, write, value);
    const field = String(path[1]);
    const item = list[place];
    if (!item) return list;
    if (field === 'nodes' || field === 'guides')
        return spliced(list, place, 'set', {
            ...item,
            [field]: writtenAt(items(item[field]), path.slice(2), write, value)
        });
    return path.length === 2 &&
        (field in item || field === 'id' || field === 'format_specific')
        ? spliced(list, place, 'set', { ...item, [field]: value })
        : list;
}
