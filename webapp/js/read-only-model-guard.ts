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
 * are refused, and not even those while a script of the user’s runs: nothing
 * tells which of the two is on the stack, and the user’s must not fail.
 */

const readOnlyGuardStack: string[] = [];
/** Asynchronous calls still running; they end in any order. */
const waitingGuards = new Set<{ reason: string }>();
let runningUserScripts = 0;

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
    if (
        waitingGuards.size === 0 ||
        runningUserScripts > 0 ||
        !isCalledFromPython()
    )
        return null;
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

/** A script of the user’s starts; call the result once it has ended. */
export function beginUserScript(): () => void {
    runningUserScripts++;
    return () => {
        runningUserScripts--;
    };
}
