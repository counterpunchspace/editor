/**
 * Runtime type guard for non-null, non-array plain object records.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Extract a human-readable message from an unknown thrown value.
 */
export function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * LRU cache lookup on a JS Map (refreshes recency on hit).
 */
export function lruGet<K, V>(cache: Map<K, V>, key: K): V | undefined {
    const value = cache.get(key);
    if (value !== undefined) {
        cache.delete(key);
        cache.set(key, value);
    }
    return value;
}

/**
 * LRU cache insert on a JS Map bounded to `maxEntries`.
 */
export function lruSet<K, V>(
    cache: Map<K, V>,
    key: K,
    value: V,
    maxEntries: number
): void {
    if (cache.has(key)) {
        cache.delete(key);
    } else if (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, value);
}

/**
 * True only when `?test=true` automated session mode is active.
 */
export function isAutomatedSession(): boolean {
    return typeof window !== 'undefined' && !!window.isTestMode?.();
}

/**
 * True when `?screenshot=1` (or `?screenshot=true` / `?screenshot`) is set in
 * the URL to capture clean screenshots without initial onboarding dialogs.
 */
export function isScreenshotMode(): boolean {
    if (typeof window === 'undefined') return false;
    try {
        const params = new URLSearchParams(window.location.search);
        if (!params.has('screenshot')) return false;
        const value = (params.get('screenshot') || '').trim().toLowerCase();
        return value === '' || value === '1' || value === 'true';
    } catch {
        return false;
    }
}
