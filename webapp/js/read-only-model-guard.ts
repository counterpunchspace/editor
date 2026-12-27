/**
 * Zero-copy, ref-counted read-only guard for the live font model.
 *
 * Read-only Python and plugin invocations (glyph overview filters, canvas
 * overlay plugins, writing-script skills, feature generators, and plugin
 * discovery) run inside `withReadOnlyModelGuard` so any accidental or
 * malicious mutation to `window.currentFontModel` fails fast instead of
 * silently corrupting the live font.
 */

const readOnlyGuardStack: string[] = [];

export function getActiveReadOnlyModelGuardReason(): string | null {
    return readOnlyGuardStack.length > 0
        ? readOnlyGuardStack[readOnlyGuardStack.length - 1]
        : null;
}

export function withReadOnlyModelGuard<T>(reason: string, fn: () => T): T {
    readOnlyGuardStack.push(reason);
    try {
        return fn();
    } finally {
        readOnlyGuardStack.pop();
    }
}

export async function withReadOnlyModelGuardAsync<T>(
    reason: string,
    fn: () => Promise<T>
): Promise<T> {
    readOnlyGuardStack.push(reason);
    try {
        return await fn();
    } finally {
        readOnlyGuardStack.pop();
    }
}
