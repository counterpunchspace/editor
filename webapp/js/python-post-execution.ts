/**
 * Python Post-Execution Hooks
 *
 * Sets up hooks that run after Python code execution to translate snapshot
 * diffs into bridge operations. The shared committed-change funnel owns worker
 * sync, compilation, and overview refresh after the resulting Yjs commit.
 */

import { Logger } from './logger';
import { getCommittedChangeRefreshPromise } from './change-bridge-init';
import {
    isAssistantPythonExecutionActive,
    setActiveAssistantPythonExecutionCommit
} from './assistant-execution-context';
import {
    closePythonEdit,
    recordPythonEdits,
    renewBaselines,
    type PythonEditBridge,
    type PythonEditContext,
    type PythonEditFont
} from './python-edit-recorder';
export {
    createSyntheticOperationsFromRustDocHandles,
    type SyntheticChangeOperation
} from './python-edit-recorder';

const console = new Logger('PythonPostExecution');

export type PythonExecutionOutcome = {
    succeeded: boolean;
};

function restoreCurrentFontFromYDocOrSnapshot(
    currentFont: PythonEditFont,
    bridge: PythonEditBridge,
    historyContext: PythonEditContext | null | undefined
): void {
    let restored: Record<string, unknown> | null = null;
    try {
        if (typeof bridge.captureYDocFontJson === 'function') {
            restored = bridge.captureYDocFontJson();
        } else if (historyContext?.beforeFontDataJson) {
            restored = JSON.parse(historyContext.beforeFontDataJson) as Record<
                string,
                unknown
            >;
        }
    } catch {
        restored = null;
    }
    if (
        restored &&
        typeof restored === 'object' &&
        currentFont.babelfontData &&
        typeof currentFont.babelfontData === 'object'
    ) {
        const target = currentFont.babelfontData as Record<string, unknown>;
        for (const key of Object.keys(target)) {
            if (!Object.prototype.hasOwnProperty.call(restored, key)) {
                delete target[key];
            }
        }
        Object.assign(target, restored);
        currentFont.fontModel?.invalidateReverseComponentIndex?.();
        currentFont.syncJsonFromModel();
        window.dispatchEvent(new CustomEvent('fontModelSync'));
    }
}

export function commitPythonExecutionSyntheticChanges(
    currentFont: PythonEditFont | null | undefined,
    historyContext: PythonEditContext | null | undefined,
    bridge: PythonEditBridge | null | undefined,
    outcome: PythonExecutionOutcome = { succeeded: true }
): void {
    let didApplyOperations = false;
    let revertedCurrentFont = false;
    const staleContext =
        (historyContext?.font !== undefined &&
            historyContext.font !== currentFont) ||
        (historyContext?.bridge !== undefined &&
            historyContext.bridge !== bridge);
    const suppressionBridge = staleContext ? historyContext?.bridge : bridge;
    const releaseRecordingSuppression = () => {
        if (historyContext?.releaseRecordingSuppression) {
            historyContext.releaseRecordingSuppression();
        } else {
            suppressionBridge?.setRecordingSuppressed?.(false);
        }
    };
    const revertCurrentFontOnce = () => {
        if (revertedCurrentFont || !currentFont || !bridge) {
            return;
        }
        revertedCurrentFont = true;
        restoreCurrentFontFromYDocOrSnapshot(
            currentFont,
            bridge,
            historyContext
        );
    };
    try {
        if (staleContext) {
            return;
        }
        if (!currentFont) {
            return;
        }

        if (!bridge || !historyContext) {
            currentFont.syncJsonFromModel();
            return;
        }
        try {
            didApplyOperations = recordPythonEdits(
                historyContext,
                currentFont,
                bridge
            );
        } catch (error) {
            revertCurrentFontOnce();
            throw error;
        }
        // A script that still waits must not record this again.
        if (didApplyOperations) renewBaselines(historyContext);
        if (historyContext.isRefused) {
            revertCurrentFontOnce();
            window.alert(
                'This cloud font is read-only. The Python edit was not saved.'
            );
        }
    } finally {
        try {
            if (historyContext?.transactionStarted) {
                releaseRecordingSuppression();
                if (staleContext) {
                    const originalBridge = historyContext.bridge;
                    if (
                        typeof originalBridge?.abortTransaction === 'function'
                    ) {
                        originalBridge.abortTransaction();
                    } else {
                        originalBridge?.endTransaction();
                    }
                } else {
                    let commitResult: { changeLogEntries: unknown[] } | null =
                        null;
                    try {
                        commitResult = bridge?.endTransaction() ?? null;
                    } catch (error) {
                        if (historyContext.isRecorded) {
                            revertCurrentFontOnce();
                        }
                        throw error;
                    }
                    const isCommitted =
                        (historyContext.isRecorded === true &&
                            commitResult !== null) ||
                        historyContext.isPartCommitted === true;
                    if (isCommitted) {
                        window.dispatchEvent(new CustomEvent('fontModelSync'));
                    }
                    if (isCommitted && isAssistantPythonExecutionActive()) {
                        setActiveAssistantPythonExecutionCommit(
                            outcome.succeeded ? 'committed' : 'partial',
                            getCommittedChangeRefreshPromise()
                        );
                    }
                }
            }
        } finally {
            if (historyContext) closePythonEdit(historyContext);
        }
    }
}

console.log('🔧 Module loaded, setting up post-execution hooks...');

// Wait for required globals to be available
function setupHooks() {
    if ((window as any).__counterpunchPythonPostExecutionHookInstalled) {
        return;
    }

    // Save any existing hook so we can call it too (chaining). Do not wait
    // for autoCompileManager: the committed-change funnel owns compile, and
    // delaying this wrap lets python-ui-sync stay as the only after-hook.
    const existingHook = window.afterPythonExecution;

    /**
     * Hook that runs after every Python code execution
     * Triggers font recompilation
     */
    window.afterPythonExecution = async function (
        outcome: PythonExecutionOutcome = { succeeded: true },
        historyContext?: Window['pythonExecutionHistoryContext']
    ) {
        const executionContext =
            historyContext ?? window.pythonExecutionHistoryContext;
        try {
            commitPythonExecutionSyntheticChanges(
                window.fontManager?.currentFont,
                executionContext,
                window.patchSyncEngine,
                outcome
            );
        } finally {
            executionContext?.releaseRecordingSuppression?.();
            if (window.pythonExecutionHistoryContext === executionContext) {
                window.pythonExecutionHistoryContext = null;
            }
        }

        if (typeof existingHook === 'function') {
            await existingHook(outcome, executionContext);
        }
    };
    (window as any).__counterpunchPythonPostExecutionHookInstalled = true;

    console.log(
        '[PythonPostExec]',
        '✅ Post-execution hooks installed successfully'
    );
    console.log(
        '[PythonPostExec]',
        'window.afterPythonExecution is now:',
        typeof window.afterPythonExecution
    );
}

// Start setup when DOM is ready
console.log('[PythonPostExec]', 'Document ready state:', document.readyState);
if (document.readyState === 'loading') {
    console.log('[PythonPostExec]', 'Adding DOMContentLoaded listener...');
    document.addEventListener('DOMContentLoaded', setupHooks);
} else {
    console.log(
        '[PythonPostExec]',
        'DOM already ready, calling setupHooks immediately...'
    );
    setupHooks();
}

console.log('[PythonPostExec]', '📦 Module initialization complete');

// Immediately invoke setup to ensure this code runs
// (prevents webpack from tree-shaking this module)
(function () {
    console.log('[PythonPostExec]', '🚀 IIFE executing...');
})();
