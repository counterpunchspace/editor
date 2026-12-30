/**
 * What an edit from another window of this user changed here. That window may
 * not have known a collaborator’s latest edit, so the values its history
 * entries carry can be older than the ones the edit met: undoing them would
 * put the collaborator’s node back where it was before. The documents, as
 * they were before and after the edit, say what it really changed.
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
export type RelayedEntry = {
    entry: ChangeLogEntry;
    path: EntryPath;
    oldValue: unknown;
    newValue: unknown;
};

/**
 * False when entries of one part of a drawing (or, with no part, of one path)
 * don’t begin with what it held before them, or don’t end with what it holds
 * after them. `start` is null when only the end counts.
 */
export function describesChange(
    entries: RelayedEntry[],
    part: string | null,
    start: { before: unknown } | null,
    after: unknown
): boolean {
    const first: Fields = new Map();
    const last: Fields = new Map();
    for (const { entry, path, oldValue, newValue } of entries) {
        const [left, right] = [oldValue, newValue].map((value) =>
            part === null
                ? fieldsOf('', value)
                : entryFields(path, entry.itemIds, value)
        );
        if (!left || !right) return false;
        for (const name of [...left.keys(), ...right.keys()]) {
            if (!first.has(name)) first.set(name, left.get(name));
            last.set(name, right.get(name));
        }
    }
    const agrees = (said: Fields, value: unknown) => {
        const held = fieldsOf(part ?? '', value);
        return [...said].every(([name, field]) =>
            isSame(field, held.get(name))
        );
    };
    return (!start || agrees(first, start.before)) && agrees(last, after);
}

export function holdsSame(left: unknown, right: unknown): boolean {
    const [one, other] = [left, right].map((value) => fieldsOf('', value));
    return [...one.keys(), ...other.keys()].every((name) =>
        isSame(one.get(name), other.get(name))
    );
}
