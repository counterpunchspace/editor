/**
 * What names a pen point while collaborators add and remove others. Those of
 * a pen stroke have an id. Those of a node have none in any font or room;
 * a node has one at most at each `t`, so that names them.
 */
import { PEN_POINTS_KEY } from './path-stroke';
import { isRecord } from './type-guards';

type Path = readonly (string | number)[];

/** Whether segment `at` of a history path names a contour’s or node’s pen point. */
export const isPenPointAt = (path: Path, at: number): boolean =>
    at > 6 &&
    path[at - 1] === PEN_POINTS_KEY &&
    path[0] === 'glyphs' &&
    path[4] === 'shapes';

const keyAt = (t: unknown): string => `t:${String(t)}`;
export const isKeyOfPlace = (key: string): boolean => key.startsWith('t:');

/** The key of each pen point, null for one that has none of its own. */
export function penPointKeys(points: readonly unknown[]): (string | null)[] {
    const keys = points.map((point) => {
        if (!isRecord(point)) return null;
        if (typeof point.id === 'string' && point.id) return point.id;
        return typeof point.t === 'number' ? keyAt(point.t) : null;
    });
    const seen = new Set<string>();
    const repeated = new Set<string>();
    for (const key of keys) if (key) (seen.has(key) ? repeated : seen).add(key);
    return keys.map((key) => (key && repeated.has(key) ? null : key));
}

/** Pen points by key, or null when one has none. */
export function penPointsByKey(
    points: readonly unknown[]
): Map<string, unknown> | null {
    const byKey = new Map<string, unknown>();
    for (const [place, key] of penPointKeys(points).entries()) {
        if (!key) return null;
        byKey.set(key, points[place]);
    }
    return byKey;
}

/**
 * The key a pen point has while `value` is at `path`: an entry that moves
 * one along its segment changes the key.
 */
export function penPointKeyWith(
    path: Path,
    key: string | null,
    value: unknown
): string | null {
    const movesIt =
        key !== null &&
        isKeyOfPlace(key) &&
        path[path.length - 1] === 't' &&
        isPenPointAt(path, path.length - 2);
    return movesIt && typeof value === 'number' ? keyAt(value) : key;
}

/**
 * Whether the list has to be written whole: a place in it has another pen
 * point than before, or has one without a key.
 */
export function penPointsMoved(
    before: readonly unknown[],
    after: readonly unknown[]
): boolean {
    const were = penPointKeys(before);
    const are = penPointKeys(after);
    if (were.includes(null) || are.includes(null)) return true;
    return are.some(
        (key, place) =>
            key !== were[place] && (!isKeyOfPlace(key!) || were.includes(key))
    );
}
