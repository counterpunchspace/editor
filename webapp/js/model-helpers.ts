import { getRustDocHandle, snapshotRustDocProxy } from './rust-doc-store';

let suppressAutomaticKerningGroupsDepth = 0;

/**
 * Defer automatic composite kerning-group assignment until a batch of
 * component additions finishes (avoids orphan single-member groups on ligatures).
 */
export function withDeferredAutomaticKerningGroups<T>(fn: () => T): T {
    suppressAutomaticKerningGroupsDepth++;
    try {
        return fn();
    } finally {
        suppressAutomaticKerningGroupsDepth--;
    }
}

export function isAutomaticKerningGroupsDeferred(): boolean {
    return suppressAutomaticKerningGroupsDepth > 0;
}

let suppressModelRecordingDepth = 0;

export function withSuppressedModelRecording<T>(fn: () => T): T {
    suppressModelRecordingDepth++;
    try {
        return fn();
    } finally {
        suppressModelRecordingDepth--;
    }
}

export function isGlobalModelRecordingSuppressed(): boolean {
    return suppressModelRecordingDepth > 0;
}

export const CLONE_FALLBACK = Symbol('cloneFallback');

export function clonePlainJsonFast(
    value: unknown,
    active: Set<object>,
    key = '',
    allowToJson = true
): unknown {
    if (
        value === null ||
        value === undefined ||
        typeof value === 'boolean' ||
        typeof value === 'string'
    )
        return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'function' || typeof value === 'symbol')
        return undefined;
    if (typeof value !== 'object') {
        // bigint or other non-JSON primitive: let caller fall back.
        return CLONE_FALLBACK;
    }
    if (getRustDocHandle(value) !== null) return snapshotRustDocProxy(value);
    if (active.has(value)) return CLONE_FALLBACK;
    if (
        allowToJson &&
        typeof (value as { toJSON?: unknown }).toJSON === 'function'
    ) {
        active.add(value);
        let serialized: unknown;
        try {
            serialized = (value as { toJSON: (k: string) => unknown }).toJSON(
                key
            );
        } catch {
            active.delete(value);
            return CLONE_FALLBACK;
        }
        const cloned =
            serialized === value
                ? CLONE_FALLBACK
                : clonePlainJsonFast(serialized, active, key, false);
        active.delete(value);
        return cloned;
    }
    if (Array.isArray(value)) {
        active.add(value);
        const len = value.length;
        const out = new Array<unknown>(len);
        for (let i = 0; i < len; i += 1) {
            const item = clonePlainJsonFast(value[i], active, String(i));
            if (item === CLONE_FALLBACK) {
                active.delete(value);
                return CLONE_FALLBACK;
            }
            out[i] = item === undefined ? null : item;
        }
        active.delete(value);
        return out;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return CLONE_FALLBACK;
    active.add(value);
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    const out: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i += 1) {
        const propKey = keys[i];
        const cloned = clonePlainJsonFast(record[propKey], active, propKey);
        if (cloned === CLONE_FALLBACK) {
            active.delete(value);
            return CLONE_FALLBACK;
        }
        if (cloned !== undefined) out[propKey] = cloned;
    }
    active.delete(value);
    return out;
}

export function cloneJsonValue<T>(value: T): T {
    if (
        value === null ||
        value === undefined ||
        typeof value === 'boolean' ||
        typeof value === 'string'
    )
        return value;
    if (typeof value === 'number')
        return (Number.isFinite(value) ? value : null) as T;
    if (typeof value === 'object' && getRustDocHandle(value) !== null) {
        return snapshotRustDocProxy(value);
    }
    const fast = clonePlainJsonFast(value, new Set<object>());
    if (fast !== CLONE_FALLBACK && fast !== undefined) return fast as T;
    return JSON.parse(JSON.stringify(value)) as T;
}
