/**
 * Carrying edits over from the rooms a rebase moved away from.
 *
 * Delegates snapshot diffing and untouched-seed detection to canonical Rust
 * `counterpunch_core::room_move` via `rust-yrs.ts`.
 */

import * as Y from '../rust-yrs';

/** What a rebase stores about one room it copied. */
export type MovedRoomRecord = { at: number; snapshot: string };
/** What a rebase stores about one room it filled. */
export type SeededRoomRecord = { at: number; client: number; clock: number };

/**
 * Keys of `root` that changed after `snapshot` was taken: a value set or
 * edited inside, or deleted, by any client.
 */
export function keysChangedSinceSnapshot(
    doc: Y.Doc,
    root: Y.Map<unknown>,
    snapshot: Y.Snapshot
): Set<string> {
    const rootName = root._parentSub ?? '';
    return new Set(doc.keysChangedSinceSnapshot(rootName, snapshot));
}

/**
 * True when a root map entry is still exactly what the move copied: the
 * entry's item and everything inside it are the seed's, none deleted.
 */
export function isUntouchedSeedEntry(
    doc: Y.Doc,
    root: Y.Map<unknown>,
    key: string,
    seed: SeededRoomRecord
): boolean {
    const rootName = root._parentSub ?? '';
    return doc.isUntouchedSeedEntry(rootName, key, seed.client, seed.clock);
}

/** A Y value as JSON; undefined when absent. */
export function yValueJson(value: unknown): unknown {
    return value instanceof Y.AbstractType ? value.toJSON() : value;
}

/** JSON with sorted keys, so equal values compare equal. */
export function stableJson(value: unknown): string {
    if (value === undefined) {
        return 'undefined';
    }
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map(stableJson).join(',')}]`;
    }
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
        .sort()
        .filter((key) => record[key] !== undefined)
        .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
        .join(',')}}`;
}

/** A forwarded value as stored in the `forwarded` map. */
export type ForwardedValue = { value?: unknown; deleted?: true };

export function forwardedValueOf(value: unknown): ForwardedValue {
    return value === undefined ? { deleted: true } : { value };
}

export function forwardedValueMatches(
    stored: unknown,
    current: unknown
): boolean {
    if (!stored || typeof stored !== 'object') {
        return false;
    }
    const record = stored as ForwardedValue;
    if (record.deleted) {
        return current === undefined;
    }
    return stableJson(record.value) === stableJson(current);
}
