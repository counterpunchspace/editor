// Auto-Compile Manager
// Automatically recompiles the font when data changes (using DIRTY_COMPILE flag)
// Uses an explicit state machine to schedule and drain compilations without overlap.
import fontManager from './font-manager';

export type CompileRunnerState =
    | { kind: 'idle' }
    | {
          kind: 'scheduled';
          timerId: ReturnType<typeof setTimeout> | null;
          viaMicrotask: boolean;
      }
    | { kind: 'compiling'; rerunRequested: boolean }
    | { kind: 'failed-latched'; font: unknown; version: number };

type InternalCompileRunnerState =
    | Exclude<CompileRunnerState, { kind: 'failed-latched' }>
    | {
          kind: 'failed-latched';
          fontRef: WeakRef<object> | null;
          version: number;
      };

let enabled = true;
let startupBlocked = false;
let state: InternalCompileRunnerState = { kind: 'idle' };

function getCurrentState(): InternalCompileRunnerState {
    return state;
}

function transitionTo(next: InternalCompileRunnerState): void {
    if (state.kind === 'scheduled' && state.timerId !== null) {
        clearTimeout(state.timerId);
    }
    state = next;
}

const TRANSIENT_COMPILE_ERROR_PATTERN =
    /\b(not initialized|not ready|worker\b.*(terminat\w*|restart\w*|crash\w*|abort\w*|cancell?\w*|not ready|unavailable)|timed?\s*out|timeout|aborted|cancell?ed|sparse\s+hydrat\w*|hydrat\w*\s+fail\w*|network\s*error|failed to fetch|load failed|offline|websocket|connection\s*(lost|closed|reset|refused)|room\s+unavailable)\b/i;

function isTransientCompileError(err: unknown): boolean {
    const message =
        err instanceof Error
            ? err.message
            : typeof err === 'string'
              ? err
              : err &&
                  typeof err === 'object' &&
                  typeof (err as { message?: unknown }).message === 'string'
                ? ((err as { message: string }).message ?? '')
                : '';
    return TRANSIENT_COMPILE_ERROR_PATTERN.test(message);
}

function getCurrentCompileRequestVersion(): number | null {
    return fontManager.currentFont?.compileRequestVersion ?? null;
}

function isCurrentRequestFailureLatched(): boolean {
    if (state.kind !== 'failed-latched') {
        return false;
    }
    const latchedFont = state.fontRef?.deref() ?? null;
    if (latchedFont === null || latchedFont !== fontManager.currentFont) {
        return false;
    }
    return state.version === getCurrentCompileRequestVersion();
}

/**
 * Return a read-only snapshot of the current compile runner state (for tests).
 */
export function getCompileRunnerState(): Readonly<CompileRunnerState> {
    if (state.kind === 'failed-latched') {
        return Object.freeze({
            kind: 'failed-latched' as const,
            font: state.fontRef?.deref() ?? null,
            version: state.version
        });
    }
    return Object.freeze({ ...state });
}

function enterScheduledMicrotask(): void {
    const scheduledState: Extract<CompileRunnerState, { kind: 'scheduled' }> = {
        kind: 'scheduled',
        timerId: null,
        viaMicrotask: true
    };
    transitionTo(scheduledState);
    queueMicrotask(() => {
        if (state !== scheduledState) {
            return;
        }
        runScheduledCheck();
    });
}

function scheduleMicrotaskCheck(): void {
    if (!enabled || startupBlocked) {
        return;
    }
    if (state.kind === 'compiling') {
        transitionTo({ kind: 'compiling', rerunRequested: true });
        return;
    }
    if (state.kind === 'scheduled' && state.viaMicrotask) {
        return;
    }
    if (isCurrentRequestFailureLatched()) {
        return;
    }
    enterScheduledMicrotask();
}

/**
 * Schedule a deferred one-shot check (used on startup / enable / unblock).
 */
function scheduleDeferredCheck(): void {
    if (!enabled || startupBlocked) {
        return;
    }
    if (state.kind === 'scheduled') {
        return;
    }
    if (state.kind === 'compiling') {
        transitionTo({ kind: 'compiling', rerunRequested: true });
        return;
    }
    if (isCurrentRequestFailureLatched()) {
        return;
    }

    const scheduledState: Extract<CompileRunnerState, { kind: 'scheduled' }> = {
        kind: 'scheduled',
        timerId: null,
        viaMicrotask: false
    };
    transitionTo(scheduledState);
    scheduledState.timerId = setTimeout(() => {
        if (state !== scheduledState) {
            return;
        }
        runScheduledCheck();
    }, 0);
}

/**
 * Cancel any scheduled check or pending mid-flight rerun.
 */
function cancelScheduledOrPendingRerun(): void {
    if (state.kind === 'scheduled') {
        transitionTo({ kind: 'idle' });
    } else if (state.kind === 'compiling' && state.rerunRequested) {
        transitionTo({ kind: 'compiling', rerunRequested: false });
    }
}

/**
 * Execute a previously scheduled check (from either microtask or timer).
 */
function runScheduledCheck(): void {
    if (!enabled || startupBlocked) {
        transitionTo({ kind: 'idle' });
        return;
    }

    if (
        fontManager.currentFont?.needsRecompile &&
        !isCurrentRequestFailureLatched()
    ) {
        triggerCompilation().catch((err) => {
            console.error('Compilation error:', err);
        });
    } else {
        transitionTo({ kind: 'idle' });
    }
}

/**
 * Check if font needs compilation and trigger it.
 * Keeps compiling in a loop while data changes during compilation,
 * ensuring only one compilation is in flight at a time.
 */
async function triggerCompilation(): Promise<void> {
    if (!enabled || startupBlocked) {
        if (state.kind === 'scheduled') {
            transitionTo({ kind: 'idle' });
        }
        return;
    }

    if (state.kind === 'compiling') {
        transitionTo({ kind: 'compiling', rerunRequested: true });
        return;
    }

    if (isCurrentRequestFailureLatched()) {
        return;
    }

    if (!fontManager.currentFont?.needsRecompile) {
        if (state.kind === 'scheduled' || state.kind === 'failed-latched') {
            transitionTo({ kind: 'idle' });
        }
        return;
    }

    transitionTo({ kind: 'compiling', rerunRequested: false });

    let latchedFailure: {
        fontRef: WeakRef<object> | null;
        version: number;
    } | null = null;

    try {
        // Keep compiling in a loop while data changes during compilation
        let needsRecompile = true;

        while (
            enabled &&
            !startupBlocked &&
            needsRecompile &&
            fontManager.currentFont?.needsRecompile
        ) {
            // Clear any rerun request before starting this pass; a trigger
            // arriving during the await below will set it back to true.
            transitionTo({ kind: 'compiling', rerunRequested: false });

            // Trigger recompilation - returns true if data changed and needs another compile.
            // The initial editing compile is the operation that makes
            // the manager ready. Requiring an existing result here
            // turns a transient startup failure into a permanent one.
            const startedFont: unknown = fontManager.currentFont;
            const startedVersion = getCurrentCompileRequestVersion();
            try {
                needsRecompile = await fontManager.recompileEditingFont();
                latchedFailure = null;
            } catch (err) {
                console.error('Compilation error:', err);
                const sameRequest =
                    fontManager.currentFont === startedFont &&
                    getCurrentCompileRequestVersion() === startedVersion;
                if (!sameRequest) {
                    // A newer compile request or font switch arrived
                    // while this one failed; do not latch failure on it.
                    latchedFailure = null;
                    needsRecompile = true;
                } else if (startupBlocked || isTransientCompileError(err)) {
                    // CW-21: Infrastructure / transient failures (worker not
                    // ready/terminated/timed out, sparse hydration/network
                    // errors, or startupBlocked turning true mid-compile) must
                    // not latch the font into failed-latched. Return to idle
                    // while preserving needsRecompile so the next readiness or
                    // unblock event retries automatically.
                    latchedFailure = null;
                    if (fontManager.currentFont) {
                        fontManager.currentFont.needsRecompile = true;
                    }
                    needsRecompile = false;
                } else {
                    if (
                        startedVersion !== null &&
                        startedFont !== null &&
                        typeof startedFont === 'object'
                    ) {
                        latchedFailure = {
                            fontRef: new WeakRef(startedFont),
                            version: startedVersion
                        };
                    } else {
                        latchedFailure = null;
                    }
                    if (fontManager.currentFont) {
                        fontManager.currentFont.needsRecompile = false;
                    }
                    needsRecompile = false;
                }
            }
        }
    } finally {
        const current = getCurrentState();
        const shouldRerun =
            current.kind === 'compiling' && current.rerunRequested;
        if (latchedFailure !== null) {
            transitionTo({
                kind: 'failed-latched',
                fontRef: latchedFailure.fontRef,
                version: latchedFailure.version
            });
        } else if (
            shouldRerun &&
            enabled &&
            !startupBlocked &&
            fontManager.currentFont?.needsRecompile
        ) {
            enterScheduledMicrotask();
        } else {
            transitionTo({ kind: 'idle' });
        }
    }
}

/**
 * Called when data changes to trigger compilation via a microtask.
 */
function checkAndSchedule(): void {
    scheduleMicrotaskCheck();
}

/**
 * Enable or disable auto-compilation.
 */
function setEnabled(nextEnabled: boolean): void {
    enabled = nextEnabled;
    if (!nextEnabled) {
        cancelScheduledOrPendingRerun();
    } else {
        scheduleDeferredCheck();
    }
}

function setStartupBlocked(blocked: boolean): void {
    startupBlocked = blocked;
    if (blocked) {
        cancelScheduledOrPendingRerun();
    } else {
        scheduleDeferredCheck();
    }
}

/**
 * Manual test function to check compile-pending state without waiting.
 */
async function testDirtyCheck() {
    return fontManager.currentFont?.needsRecompile;
}

/**
 * Force trigger a compilation check immediately (for testing).
 */
async function forceTrigger(): Promise<void> {
    await triggerCompilation();
}

/**
 * Clear a stale `failed-latched` state when an external caller (such as cloud
 * visible rebaseline) runs `fontManager.recompileEditingFont()` directly and
 * succeeds (CT-19).
 */
function notifyCompileSucceeded(): void {
    if (state.kind === 'failed-latched') {
        transitionTo({ kind: 'idle' });
    }
}

// Export API
window.autoCompileManager = {
    checkAndSchedule,
    setEnabled,
    setStartupBlocked,
    testDirtyCheck,
    forceTrigger,
    notifyCompileSucceeded,
    getStatus: () => ({
        isEnabled: enabled,
        isCompiling: state.kind === 'compiling',
        loopRunning: state.kind === 'scheduled',
        isStartupBlocked: startupBlocked,
        isCurrentRequestFailureLatched: isCurrentRequestFailureLatched()
    })
};

// Start the initial deferred check
scheduleDeferredCheck();
