/**
 * Compares what history entries say with what the documents hold. It is done
 * twice. When main takes an edit from another window of this user: that window
 * may not have known a collaborator’s latest edit, so the values its entries
 * carry can be others than the ones the edit met here. And before an undo or
 * redo writes: it may replace only what the edit itself left there.
 */
import type { ChangeLogEntry } from './change-log';
import type { EntryPath, ItemIds } from './history-items';
import { isRecord } from './type-guards';

/** What is known of each field, by the id of the item that has it. */
type Fields = Map<string, unknown>;

const DRAWING_LISTS = ['shapes', 'anchors', 'guides'];

const isItemList = (value: unknown): value is Record<string, unknown>[] =>
    Array.isArray(value) &&
    value.every((item) => isRecord(item) && typeof item.id === 'string');

function addFields(fields: Fields, name: string, value: unknown): void {
    if (value === undefined || value === null) return;
    if (isItemList(value)) {
        fields.set(`${name}#`, value.map(({ id }) => id).join());
        for (const item of value) addFields(fields, String(item.id), item);
    } else if (isRecord(value)) {
        for (const [key, entry] of Object.entries(value))
            if (key !== 'id') addFields(fields, `${name}.${key}`, entry);
    } else if (Array.isArray(value)) {
        fields.set(`${name}#`, value.length);
        for (const [at, entry] of value.entries())
            addFields(fields, `${name}.${at}`, entry);
    } else fields.set(name, value);
}
function fieldsOf(name: string, value: unknown): Fields {
    const fields: Fields = new Map();
    addFields(fields, name, value);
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
    let name = String(path[4]);
    let next = 0;
    for (let at = 5; at < path.length; at += 1) {
        const isItem =
            (at === 5 && DRAWING_LISTS.includes(name)) ||
            (at === 7 && path[4] === 'shapes' && path[6] === 'nodes');
        if (!isItem) name += `.${path[at]}`;
        else {
            const id = typeof path[at] === 'number' ? ids?.[next++] : path[at];
            if (!id) return null;
            name = String(id);
        }
    }
    return fieldsOf(name, value);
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
    const held = fieldsOf(part ?? '', value);
    return [...said].every(([name, field]) => isSame(field, held.get(name)));
}

export function holdsSame(left: unknown, right: unknown): boolean {
    const [one, other] = [left, right].map((value) => fieldsOf('', value));
    return [...one.keys(), ...other.keys()].every((name) =>
        isSame(one.get(name), other.get(name))
    );
}
