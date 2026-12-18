/**
 * Runtime type guard for non-null, non-array plain object records.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
