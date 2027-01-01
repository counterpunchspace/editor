/**
 * Compares what history entries say with what the documents hold, when an
 * edit, undo or redo comes from another window of this user: that window may
 * not have known a collaborator’s latest edit, so the values its entries
 * carry can be others than the ones the step met here.
 */
import type { ChangeLogEntry } from './change-log';
import type { EntryPath, ItemIds } from './history-items';
import { PEN_POINTS_KEY } from './path-stroke';
import { isPenPointAt, penPointKeyWith, penPointKeys } from './pen-point-keys';
import { isRecord } from './type-guards';

/** What is known of each field, by the id of the item that has it. */
type Fields = Map<string, unknown>;

const DRAWING_LISTS = ['shapes', 'anchors', 'guides'];

const isItemList = (value: unknown): value is Record<string, unknown>[] =>
    Array.isArray(value) &&
    value.every((item) => isRecord(item) && typeof item.id === 'string');

/** An entry may hold a list without the ids the documents gave it. */
const IDS = '#ids';
const idOf = ({ id }: Record<string, unknown>): string => String(id);

/**
 * What the names say has to match the names entries give (`entryFields`):
 * by id for the items of `isStoredList`, which is a drawing’s shapes,
 * anchors or guides, or a shape’s nodes; by key for pen points; by place in
 * any other list, whether its items have ids or not.
 */
function addFields(
    fields: Fields,
    name: string,
    value: unknown,
    isStoredList = false
): void {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
        fields.set(`${name}#`, value.length);
        if (isItemList(value)) fields.set(name + IDS, value.map(idOf).join());
        // Without ids, nothing says which item is which.
        if (isStoredList) {
            if (isItemList(value))
                for (const item of value) addItem(fields, idOf(item), item);
        } else {
            const keys = name.endsWith(`.${PEN_POINTS_KEY}`)
                ? penPointKeys(value)
                : [];
            for (const [at, entry] of value.entries())
                addFields(fields, `${name}.${keys[at] ?? at}`, entry);
        }
    } else if (isRecord(value)) {
        for (const [key, entry] of Object.entries(value))
            if (key !== 'id') addFields(fields, `${name}.${key}`, entry);
    } else fields.set(name, value);
}
/** An item of a stored list; a shape’s nodes are such a list too. */
function addItem(
    fields: Fields,
    id: string,
    item: Record<string, unknown>
): void {
    for (const [key, entry] of Object.entries(item))
        if (key !== 'id')
            addFields(fields, `${id}.${key}`, entry, key === 'nodes');
}
function fieldsOf(name: string, value: unknown, isStoredList = false): Fields {
    const fields: Fields = new Map();
    addFields(fields, name, value, isStoredList);
    return fields;
}
/** A field that isn’t there is one that is off or empty. */
const NOTHING: unknown[] = [undefined, false, ''];
const isSame = (left: unknown, right: unknown): boolean =>
    left === right || (NOTHING.includes(left) && NOTHING.includes(right));

/** The part of a drawing that an entry’s path is in. */
export function drawingPart(path: EntryPath): string {
    const part = String(path[4]);
    return part === 'nodePositionsById' ? 'shapes' : part;
}

/** The fields an entry says it changed `value` of; null without the ids. */
function entryFields(
    path: EntryPath,
    ids: ItemIds | undefined,
    value: unknown
): Fields | null {
    if (path[4] === 'nodePositionsById') {
        const [x, y] =
            typeof value === 'string' ? value.split(' ').map(Number) : [];
        return fieldsOf(String(path[5]), { x, y });
    }
    /** Whether a segment at `at` is a place in a stored list. */
    const isItemAt = (at: number): boolean =>
        (at === 5 && DRAWING_LISTS.includes(String(path[4]))) ||
        (at === 7 && path[4] === 'shapes' && path[6] === 'nodes');
    let name = String(path[4]);
    let next = 0;
    for (let at = 5; at < path.length; at += 1) {
        if (isPenPointAt(path, at)) {
            const key = ids?.[next++] ?? null;
            name += `.${penPointKeyWith(path, key, value) ?? path[at]}`;
        } else if (!isItemAt(at)) name += `.${path[at]}`;
        else {
            const id = typeof path[at] === 'number' ? ids?.[next++] : path[at];
            if (!id) return null;
            name = String(id);
        }
    }
    if (!isItemAt(path.length - 1) || !isRecord(value))
        return fieldsOf(name, value, isItemAt(path.length));
    const fields: Fields = new Map();
    addItem(fields, name, value);
    return fields;
}

/** One entry, with the values its replay writes. */
export type ComparedEntry = {
    entry: ChangeLogEntry;
    path: EntryPath;
    oldValue: unknown;
    newValue: unknown;
};

/** The fields that entries of one part say they began or ended with. */
function saidBy(
    entries: ComparedEntry[],
    part: string | null,
    side: 'start' | 'end'
): Fields | null {
    const said: Fields = new Map();
    for (const { entry, path, oldValue, newValue } of entries) {
        const [left, right] = [oldValue, newValue].map((value) =>
            part === null
                ? fieldsOf('', value)
                : entryFields(path, entry.itemIds, value)
        );
        if (!left || !right) return null;
        for (const name of [...left.keys(), ...right.keys()])
            if (side === 'end') said.set(name, right.get(name));
            else if (!said.has(name)) said.set(name, left.get(name));
    }
    return said;
}

/**
 * True when `value` is what entries of one part of a drawing (or, with no
 * part, of one path) say it was at the start or the end of the edit. False
 * too when they don’t say which items they mean.
 */
export function isWhatEntriesSay(
    entries: ComparedEntry[],
    part: string | null,
    side: 'start' | 'end',
    value: unknown
): boolean {
    const said = saidBy(entries, part, side);
    if (!said) return false;
    const held = fieldsOf(part ?? '', value, part !== null);
    // An entry of a whole list of pen points writes all there is in it, so
    // what it doesn’t know of counts as well.
    const lists = [...said.keys()].filter((name) =>
        name.endsWith(`.${PEN_POINTS_KEY}#`)
    );
    const isInList = (name: string): boolean =>
        lists.some((list) => name.startsWith(`${list.slice(0, -1)}.`));
    return (
        [...said].every(
            ([name, field]) =>
                isSame(field, held.get(name)) ||
                (name.endsWith(IDS) && (!field || !held.get(name)))
        ) &&
        (!lists.length ||
            [...held].every(
                ([name, field]) =>
                    said.has(name) ||
                    isSame(field, undefined) ||
                    !isInList(name)
            ))
    );
}

/**
 * True when `value`, a whole glyph, drawing or list, has every field that
 * entries of its path say they changed as they say it was at the start or
 * the end of the edit. A field only one of them has says nothing: an entry
 * may leave out what the documents add.
 */
export function holdsChangedFields(
    entries: ComparedEntry[],
    side: 'start' | 'end',
    value: unknown
): boolean {
    const [start, end] = (['start', 'end'] as const).map((at) =>
        saidBy(entries, null, at)
    );
    if (!start || !end) return false;
    const said = side === 'start' ? start : end;
    const held = fieldsOf('', value);
    return [...said].every(([name, field]) => {
        const other = held.get(name);
        return (
            name.endsWith(IDS) ||
            field === undefined ||
            other === undefined ||
            isSame(start.get(name), end.get(name)) ||
            isSame(field, other)
        );
    });
}

export function holdsSame(left: unknown, right: unknown): boolean {
    const [one, other] = [left, right].map((value) => fieldsOf('', value));
    return [...one.keys(), ...other.keys()].every((name) =>
        isSame(one.get(name), other.get(name))
    );
}

/** A glyph’s drawings by id: their order says nothing. */
const withDrawingsById = (value: unknown): unknown =>
    isRecord(value) && isItemList(value.layers)
        ? {
              ...value,
              layers: Object.fromEntries(
                  value.layers.map((drawing) => [idOf(drawing), drawing])
              )
          }
        : value;

const copyOf = (value: unknown): unknown =>
    Array.isArray(value)
        ? value.map(copyOf)
        : isRecord(value)
          ? Object.fromEntries(
                Object.entries(value).map(([key, held]) => [key, copyOf(held)])
            )
          : value;

/** Where `key` is in `value`: an entry may name a list’s item by its id. */
function keyIn(
    value: unknown,
    key: string | number
): string | number | undefined {
    if (Array.isArray(value)) {
        if (typeof key === 'number') return key;
        const at = value.findIndex((item) => isRecord(item) && item.id === key);
        return at < 0 ? undefined : at;
    }
    return isRecord(value) ? key : undefined;
}

/** A glyph or drawing that an edit’s entries are written into, in place. */
class EditedValue {
    value: unknown;
    /** The nodes of each drawing by id, until its shapes are written. */
    private _nodes = new Map<string, Map<string, Record<string, unknown>>>();

    writeWhole(written: unknown, isPart: boolean): void {
        const whole = withDrawingsById(copyOf(written));
        this.value =
            isPart && isRecord(this.value) && isRecord(whole)
                ? { ...this.value, ...whole }
                : whole;
        this._nodes.clear();
    }
    /** `written` undefined takes out what is at `path`. */
    write(path: EntryPath, written: unknown, isInserted: boolean): void {
        const positions = path.indexOf('nodePositionsById');
        if (positions >= 0) {
            this._moveNode(
                path.slice(0, positions),
                String(path[positions + 1]),
                String(written)
            );
            return;
        }
        this._nodes.clear();
        const parent = this._at(path.slice(0, -1), path[path.length - 1]);
        const last = keyIn(parent, path[path.length - 1]);
        if (Array.isArray(parent)) {
            if (last === undefined) return;
            parent.splice(
                Number(last),
                isInserted && written !== undefined ? 0 : 1,
                ...(written === undefined ? [] : [copyOf(written)])
            );
        } else if (isRecord(parent) && last !== undefined) {
            if (written === undefined) delete parent[last];
            else parent[last] = copyOf(written);
        }
    }
    /** What `path` leads to, made where it isn’t there; `next` is a key in it. */
    private _at(path: EntryPath, next: string | number): unknown {
        let value = this.value;
        for (const [index, segment] of path.entries()) {
            const key = keyIn(value, segment);
            if (key === undefined) return undefined;
            const held = value as Record<string | number, unknown>;
            if (held[key] === undefined || held[key] === null)
                held[key] =
                    typeof (path[index + 1] ?? next) === 'number' ? [] : {};
            value = held[key];
        }
        return value;
    }
    private _moveNode(
        drawingPath: EntryPath,
        id: string,
        position: string
    ): void {
        const key = drawingPath.join('\0');
        let nodes = this._nodes.get(key);
        if (!nodes) {
            const drawing = this._at(drawingPath, 'shapes');
            nodes = new Map();
            const shapes = isRecord(drawing) ? drawing.shapes : null;
            for (const shape of isItemList(shapes) ? shapes : [])
                for (const node of isItemList(shape.nodes) ? shape.nodes : [])
                    nodes.set(idOf(node), node);
            this._nodes.set(key, nodes);
        }
        const node = nodes.get(id);
        if (node) [node.x, node.y] = position.split(' ').map(Number);
    }
}

/**
 * What one edit left of a glyph or drawing it made or deleted (`side` end),
 * or found of it (start). The edit’s entries say it only together: one makes
 * the drawing, the next ones fill it.
 */
function settledValue(
    entries: ComparedEntry[],
    rootLength: number,
    side: 'start' | 'end'
): unknown {
    const isEnd = side === 'end';
    const edited = new EditedValue();
    for (const { entry, path, oldValue, newValue } of isEnd
        ? entries
        : [...entries].reverse()) {
        const written = isEnd ? newValue : oldValue;
        const at = path.slice(rootLength);
        // An entry that sets a drawing may name only some of its fields.
        if (!at.length) edited.writeWhole(written, entry.op === 'set');
        else if (isRecord(edited.value))
            edited.write(at, written, entry.op !== 'set');
    }
    return edited.value;
}

/** Some numbers are stored with 32 bits, and a zero may be left out. */
const isSameField = (left: unknown, right: unknown): boolean =>
    isSame(left, right) ||
    ((typeof left === 'number' || typeof right === 'number') &&
        [left, right].every(
            (value) => value === undefined || typeof value === 'number'
        ) &&
        Math.fround(Number(left ?? 0)) === Math.fround(Number(right ?? 0)));

/** Whether two whole glyphs or drawings have the same in every field. */
function isSameWhole(left: unknown, right: unknown): boolean {
    if (isRecord(left) !== isRecord(right)) return false;
    const [one, other] = [left, right].map((value) =>
        fieldsOf('', withDrawingsById(value))
    );
    return [...new Set([...one.keys(), ...other.keys()])].every((name) => {
        const [a, b] = [one.get(name), other.get(name)];
        return name.endsWith(IDS) ? !a || !b || a === b : isSameField(a, b);
    });
}

/** A glyph as the documents give it, with its drawings in a list. */
const withDrawingList = (value: unknown): unknown =>
    isRecord(value) && isRecord(value.layers)
        ? { ...value, layers: Object.values(value.layers) }
        : value;

/**
 * True when a glyph or drawing that an edit made or deleted was `before` and
 * is `after` an undo or redo of it just as all of the edit’s entries in it
 * say. Undo and redo write all of it, so whatever else is there counts.
 * `rootLength` is the length of its path; `asStored` gives one the form the
 * documents hold it in.
 */
export function isWhatEditSays(
    entries: ComparedEntry[],
    rootLength: number,
    direction: 'undo' | 'redo',
    before: unknown,
    after: unknown,
    asStored: (value: unknown) => unknown
): boolean {
    const [start, end] =
        direction === 'undo' ? [after, before] : [before, after];
    const isSaid = (side: 'start' | 'end', held: unknown): boolean => {
        const said = settledValue(entries, rootLength, side);
        return isSameWhole(
            isRecord(said) ? asStored(withDrawingList(said)) : said,
            isRecord(held) ? asStored(held) : held
        );
    };
    return isSaid('start', start) && isSaid('end', end);
}
