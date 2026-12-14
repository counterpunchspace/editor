/**
 * Helpers for reading Rust-backed YrsMap / YrsArray values (both prelim and
 * attached) and distinguishing plain JS objects from Yrs types.
 */

import * as Y from './rust-yrs';

export function yMapGet(map: Y.Map<unknown>, key: string): unknown {
    return map.get(key);
}

export function yMapHas(map: Y.Map<unknown>, key: string): boolean {
    return map.has(key);
}

export function yMapKeys(map: Y.Map<unknown>): string[] {
    return Array.from(map.keys());
}

export function yMapSize(map: Y.Map<unknown>): number {
    return map.size;
}

export function yMapForEach(
    map: Y.Map<unknown>,
    fn: (value: unknown, key: string, map: Y.Map<unknown>) => void
): void {
    map.forEach(fn);
}

export function yArrayToArray(arr: Y.Array<unknown>): unknown[] {
    return arr.toArray();
}

export function isYMap(v: unknown): v is Y.Map<unknown> {
    return (
        v instanceof Y.Map ||
        (!!v &&
            typeof (v as { get?: unknown }).get === 'function' &&
            typeof (v as { forEach?: unknown }).forEach === 'function' &&
            typeof (v as { set?: unknown }).set === 'function' &&
            typeof (v as { insert?: unknown }).insert !== 'function')
    );
}

export function isYArray(v: unknown): v is Y.Array<unknown> {
    return (
        v instanceof Y.Array ||
        (!!v &&
            typeof (v as { insert?: unknown }).insert === 'function' &&
            typeof (v as { push?: unknown }).push === 'function' &&
            typeof (v as { toArray?: unknown }).toArray === 'function')
    );
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
    return (
        v !== null &&
        typeof v === 'object' &&
        !Array.isArray(v) &&
        !(v instanceof Y.Map) &&
        !(v instanceof Y.Array) &&
        !(v instanceof Y.Text) &&
        !(v instanceof Y.Doc)
    );
}
