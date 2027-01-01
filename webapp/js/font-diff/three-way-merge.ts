/**
 * What a font holds once somebody’s change (`before` → `after`) is added to
 * the font as it is now (`live`). Conflicts and the result come from the same
 * walk, so what is reported is what would be overwritten.
 */
import { cloneJsonValue, isDeepEqual } from '../babelfont-model';
import { isPlainObject } from '../yjs-prelim';

export type MergePath = readonly (string | number)[];
/** Both sides changed it, and not to the same. `after` is taken. */
export type MergeConflict = {
    path: MergePath;
    before: unknown;
    live: unknown;
    after: unknown;
};

/** A value with parts that only make sense together: half of each is neither. */
const WHOLE_VALUES = new Set(['location', 'master', 'category', 'direction']);
/** Lists whose order says nothing: members join and leave one by one. */
const isMemberList = (path: MergePath): boolean =>
    (path.length === 2 &&
        (path[0] === 'first_kern_groups' ||
            path[0] === 'second_kern_groups')) ||
    (path.length === 3 && path[0] === 'glyphs' && path[2] === 'codepoints');

const isFeatureList = (path: MergePath): boolean =>
    path.length === 2 && path[0] === 'features' && path[1] === 'features';

/** What names the items of `list` at `path`; null where only places do. */
export function keysOfList(
    path: MergePath,
    list: readonly unknown[]
): string[] | null {
    let keys: unknown[];
    if (isFeatureList(path)) {
        // A tag can come several times: its second entry stays its second.
        const counts = new Map<unknown, number>();
        keys = list.map((item) => {
            const tag = Array.isArray(item) ? item[0] : null;
            const count = (counts.get(tag) ?? 0) + 1;
            counts.set(tag, count);
            if (typeof tag !== 'string') return null;
            return count === 1 ? tag : `${tag} (#${count})`;
        });
    } else {
        const isDrawings =
            path.length === 3 && path[0] === 'glyphs' && path[2] === 'layers';
        const field =
            path.length === 1 && path[0] === 'axes'
                ? 'tag'
                : isDrawings ||
                    (path.length === 1 &&
                        (path[0] === 'masters' || path[0] === 'instances'))
                  ? 'id'
                  : null;
        if (!field) return null;
        keys = list.map((item) => (isPlainObject(item) ? item[field] : null));
    }
    const isNamed = keys.every((key) => typeof key === 'string' && key !== '');
    return isNamed && new Set(keys).size === keys.length
        ? (keys as string[])
        : null;
}

/**
 * `live` order with what joined and left from `before` to `after`. Moves in
 * `after` count; an item only the other side has stays behind its neighbor.
 */
export function mergeOrder(
    live: readonly string[],
    before: readonly string[],
    after: readonly string[]
): string[] {
    const was = new Set(before);
    const is = new Set(after);
    const kept = live.filter((key) => is.has(key) || !was.has(key));
    const isMoved = !isDeepEqual(
        before.filter((key) => is.has(key)),
        after.filter((key) => was.has(key))
    );
    const [backbone, other] = isMoved ? [after, kept] : [kept, after];
    const result = [...backbone];
    const placed = new Set(backbone);
    other.forEach((key, index) => {
        if (placed.has(key)) return;
        placed.add(key);
        let at = 0;
        for (let i = index - 1; i >= 0; i -= 1) {
            const place = result.indexOf(other[i]!);
            if (place < 0) continue;
            at = place + 1;
            break;
        }
        result.splice(at, 0, key);
    });
    return result;
}

function mergeKeyedList(
    path: MergePath,
    lists: { live: unknown[]; before: unknown[]; after: unknown[] },
    keys: { live: string[]; before: string[]; after: string[] },
    conflicts: MergeConflict[]
): unknown[] {
    const [live, before, after] = (['live', 'before', 'after'] as const).map(
        (side) =>
            new Map(keys[side].map((key, index) => [key, lists[side][index]]))
    );
    const merged = new Map<string, unknown>();
    for (const key of new Set([...live!.keys(), ...after!.keys()])) {
        const at = [...path, key];
        const [was, is] = [before!.get(key), after!.get(key)];
        const now = live!.get(key);
        if (is === undefined) {
            if (was === undefined) merged.set(key, now);
            else if (!isDeepEqual(now, was))
                conflicts.push({ path: at, before: was, live: now, after: is });
        } else if (now === undefined) {
            if (isDeepEqual(was, is)) continue;
            merged.set(key, cloneJsonValue(is));
            if (was !== undefined)
                conflicts.push({ path: at, before: was, live: now, after: is });
        } else if (isFeatureList(path)) {
            const code = (item: unknown) =>
                Array.isArray(item) ? item[1] : undefined;
            merged.set(key, [
                (is as unknown[])[0],
                mergeValue(at, code(now), code(was), code(is), conflicts)
            ]);
        } else merged.set(key, mergeValue(at, now, was, is, conflicts));
    }
    return mergeOrder(keys.live, keys.before, keys.after)
        .filter((key) => merged.has(key))
        .map((key) => merged.get(key));
}

export function mergeValue(
    path: MergePath,
    live: unknown,
    before: unknown,
    after: unknown,
    conflicts: MergeConflict[]
): unknown {
    if (isDeepEqual(before, after) || isDeepEqual(live, after)) return live;
    if (isDeepEqual(live, before)) return cloneJsonValue(after);
    const sides = [live, before, after];
    if (sides.every(Array.isArray)) {
        const [now, was, is] = sides as unknown[][];
        if (isMemberList(path))
            return [
                ...now!.filter(
                    (item) => is!.includes(item) || !was!.includes(item)
                ),
                ...is!.filter(
                    (item) => !was!.includes(item) && !now!.includes(item)
                )
            ];
        const keys = sides.map((list) => keysOfList(path, list as unknown[]));
        if (keys.every((list) => list !== null))
            return mergeKeyedList(
                path,
                { live: now!, before: was!, after: is! },
                { live: keys[0]!, before: keys[1]!, after: keys[2]! },
                conflicts
            );
    }
    // An absent record is an empty one: both sides may have started it.
    const isRecord =
        sides.filter(isPlainObject).length >= 2 &&
        sides.every((side) => side == null || isPlainObject(side)) &&
        !WHOLE_VALUES.has(String(path[path.length - 1]));
    if (isRecord) {
        const [now, was, is] = sides.map((side) =>
            isPlainObject(side) ? side : {}
        );
        const result: Record<string, unknown> = {};
        for (const key of new Set([
            ...Object.keys(now!),
            ...Object.keys(is!)
        ])) {
            const value = mergeValue(
                [...path, key],
                now![key],
                was![key],
                is![key],
                conflicts
            );
            if (value !== undefined) result[key] = value;
        }
        return after == null && !Object.keys(result).length ? after : result;
    }
    conflicts.push({ path, before, live, after });
    return cloneJsonValue(after);
}
