/**
 * Python calls made by the editor itself.
 *
 * `pyodide.runPython` is wrapped as a user script: it opens a transaction,
 * snapshots the font, and logs the source. Calling that wrapper from a commit
 * finalizer starts another transaction and re-enters the commit.
 */

import {
    withReadOnlyModelGuard,
    withReadOnlyModelGuardAsync
} from '../read-only-model-guard';

type HostPyodide = {
    runPython(code: string, options?: unknown): unknown;
    runPythonAsync(code: string, options?: unknown): Promise<unknown>;
    _originalRunPython?(code: string, options?: unknown): unknown;
    _originalRunPythonAsync?(code: string, options?: unknown): Promise<unknown>;
};

export type HostPythonOptions = {
    /** Allow mutations to the live font model (default `false` — fail-closed read-only). */
    allowModelMutation?: boolean;
    /** Optional reason shown if a read-only call attempts a font mutation. */
    readOnlyReason?: string;
};

function hostPyodide(): HostPyodide {
    return window.pyodide as HostPyodide;
}

export function runHostPython(
    code: string,
    options?: HostPythonOptions
): unknown {
    const pyodide = hostPyodide();
    const run = pyodide._originalRunPython ?? pyodide.runPython;
    if (options?.allowModelMutation) {
        return run.call(pyodide, code);
    }
    return withReadOnlyModelGuard(
        options?.readOnlyReason ?? 'read-only plugin or skill execution',
        () => run.call(pyodide, code)
    );
}

export function runHostPythonAsync(
    code: string,
    options?: HostPythonOptions
): Promise<unknown> {
    const pyodide = hostPyodide();
    const run = pyodide._originalRunPythonAsync ?? pyodide.runPythonAsync;
    if (options?.allowModelMutation) {
        return run.call(pyodide, code);
    }
    return withReadOnlyModelGuardAsync(
        options?.readOnlyReason ?? 'read-only plugin or skill execution',
        () => run.call(pyodide, code)
    );
}

/**
 * Convert a Pyodide PyProxy to a plain JS value (mapping Python dicts via
 * `Object.fromEntries`) and always destroy the outer proxy.
 */
export function pyProxyToJs<T>(
    value: unknown,
    options?: {
        createPyProxies?: boolean;
        fallback?: T;
        passThrough?: boolean;
    }
): T {
    const proxy = value as {
        toJs?: (opts: Record<string, unknown>) => unknown;
        destroy?: () => void;
    } | null;
    try {
        const raw =
            typeof proxy?.toJs === 'function'
                ? proxy.toJs({
                      dict_converter: Object.fromEntries,
                      ...(options?.createPyProxies !== undefined
                          ? { create_pyproxies: options.createPyProxies }
                          : {})
                  })
                : options?.passThrough
                  ? value
                  : options?.fallback;
        return (raw instanceof Map ? Object.fromEntries(raw) : raw) as T;
    } finally {
        proxy?.destroy?.();
    }
}

/**
 * True when Pyodide is loaded and—when the app's boot initializer is
 * installed—its bundled wheels and `fonteditor.py` have finished loading.
 * Synchronous callers must check this rather than `Boolean(window.pyodide)`
 * so they never cache empty `entry_points()` results while wheels are still
 * installing.
 */
export function isPyodideEnvironmentReady(): boolean {
    if (!window.pyodide) {
        return false;
    }
    if (typeof window.ensurePyodideReady === 'function') {
        return window.__pyodideEnvironmentReady === true;
    }
    return true;
}

export async function waitForPyodide(
    timeoutMs = 30_000,
    timeoutMessage = 'Timed out waiting for Python.'
): Promise<void> {
    if (typeof window.ensurePyodideReady === 'function') {
        await window.ensurePyodideReady();
    }
    const started = performance.now();
    while (!window.pyodide) {
        if (performance.now() - started > timeoutMs) {
            throw new Error(timeoutMessage);
        }
        await new Promise((resolve) => window.setTimeout(resolve, 50));
    }
}
