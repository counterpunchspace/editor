/**
 * Helpers for reading Rust-backed YrsMap / YrsArray values (both prelim and
 * attached) and distinguishing plain JS objects from Yrs types.
 */

import * as Y from './rust-yrs';
import { getRustDocBackend } from './rust-doc-store';

export function yMapGet(map: Y.Map<unknown>, key: string): unknown {
    return map.get(key);
}

export function yMapHas(map: Y.Map<unknown>, key: string): boolean {
    return map.has(key);
}

export function yMapKeys(map: Y.Map<unknown>): string[] {
    return Array.from(map.keys());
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

export function clonePrelim(v: unknown): unknown {
    if (v instanceof Y.Map) {
        const c = new Y.Map<unknown>();
        v.forEach((x, k) => c.set(k, clonePrelim(x)));
        return c;
    }
    if (v instanceof Y.Array) {
        const c = new Y.Array<unknown>();
        c.push(v.toArray().map(clonePrelim));
        return c;
    }
    return v;
}

export function prelimFromJson(v: unknown): unknown {
    if (!isPlainObject(v)) return v;
    if ('__ym' in v && isPlainObject(v.__ym)) {
        const m = new Y.Map<unknown>();
        for (const [k, val] of Object.entries(v.__ym))
            m.set(k, prelimFromJson(val));
        return m;
    }
    if ('__ya' in v && Array.isArray(v.__ya)) {
        const a = new Y.Array<unknown>();
        a.push(v.__ya.map(prelimFromJson));
        return a;
    }
    return v;
}

export const generateStableId = (): string =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

export function ensureShapeIds(shapes: unknown[]): void {
    const seenShapeIds = new Set<string>();
    const seenNodeIds = new Set<string>();
    for (const s of shapes) {
        if (!isPlainObject(s)) continue;
        if (typeof s.id !== 'string' || !s.id || seenShapeIds.has(s.id)) {
            s.id = generateStableId();
        }
        seenShapeIds.add(s.id as string);
        if (Array.isArray(s.nodes)) {
            for (const n of s.nodes) {
                if (!isPlainObject(n)) continue;
                if (
                    typeof n.id !== 'string' ||
                    !n.id ||
                    seenNodeIds.has(n.id)
                ) {
                    n.id = generateStableId();
                }
                seenNodeIds.add(n.id as string);
            }
        }
    }
}

export function fromYDrawingWithoutFormatSpecific(
    drawingMap: Y.Map<unknown>,
    fallback: (v: unknown) => unknown
): unknown {
    const doc = drawingMap.doc;
    const refId = drawingMap.rustRefId;
    if (doc && !doc._isDestroyed && refId) {
        const backend = getRustDocBackend() as unknown as {
            yrs_map_drawing_to_json_without_fs?: (
                docHandle: number,
                mapRefId: number
            ) => string;
        };
        if (typeof backend.yrs_map_drawing_to_json_without_fs === 'function') {
            const raw = backend.yrs_map_drawing_to_json_without_fs(
                doc.handle,
                refId
            );
            return raw ? JSON.parse(raw) : null;
        }
    }
    return fallback(drawingMap);
}
