/**
 * Zero-copy, ref-counted read-only guard for the live font model.
 *
 * Read-only Python and plugin invocations (glyph overview filters, canvas
 * overlay plugins, writing-script skills, feature generators, and plugin
 * discovery) run inside `withReadOnlyModelGuard` so any accidental or
 * malicious mutation to `window.currentFontModel` fails fast instead of
 * silently corrupting the live font.
 *
 * While an asynchronous call waits, the rest of the app keeps running, and
 * the user keeps editing. From then on only changes made by Python itself
 * are refused.
 */

const readOnlyGuardStack: string[] = [];
/** Asynchronous calls still running; they end in any order. */
const waitingGuards = new Set<{ reason: string }>();

/** Whether Python is on the call stack, so the change comes from its code. */
function isCalledFromPython(): boolean {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = Infinity;
    const stack = new Error().stack ?? '';
    Error.stackTraceLimit = limit;
    return stack.includes('pyodide.asm');
}

/** Why the font may not be changed by the code running now, or `null`. */
export function getActiveReadOnlyModelGuardReason(): string | null {
    if (readOnlyGuardStack.length > 0)
        return readOnlyGuardStack[readOnlyGuardStack.length - 1];
    if (waitingGuards.size === 0 || !isCalledFromPython()) return null;
    return [...waitingGuards][waitingGuards.size - 1].reason;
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
    const waiting = { reason };
    waitingGuards.add(waiting);
    try {
        return await withReadOnlyModelGuard(reason, fn);
    } finally {
        waitingGuards.delete(waiting);
    }
}
