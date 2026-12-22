/**
 * Python Post-Execution Hooks
 *
 * Sets up hooks that run after Python code execution to translate snapshot
 * diffs into bridge operations. The shared committed-change funnel owns worker
 * sync, compilation, and overview refresh after the resulting Yjs commit.
 */

import { Logger } from './logger';
import type { WorkerReplayTarget } from './change-log';
import { normalizeWorkerReplayTargets } from './change-log';
import { getCommittedChangeRefreshPromise } from './change-bridge-init';
import {
    isAssistantPythonExecutionActive,
    setActiveAssistantPythonExecutionCommit
} from './assistant-execution-context';
import {
    diffFontDataToPatchPairs,
    type FontDataPatchPair
} from './font-data-diff';
import { serializeFontCoreWithoutGlyphs } from './python-utils';
import {
    closeRustDoc,
    createRustDocRootView,
    getRustDocBackend,
    getRustDocHandle,
    getRustDocMetaRevision,
    getRustDocRevision
} from './rust-doc-store';

const console = new Logger('PythonPostExecution');

export type SyntheticChangeOperation = {
    op: 'set' | 'add' | 'remove';
    path: (string | number)[];
    oldValue: unknown;
    newValue: unknown;
    replayOldValue?: unknown;
    replayNewValue?: unknown;
    editSource?: string | null;
    workerReplayTargets?: WorkerReplayTarget[];
};

type PythonExecutionCommitContext = {
    beforeFontDataJson: string | null;
    beforeCoreJson?: string | null;
    beforeGlyphJsonByName?: Map<string, string> | null;
    beforeRustDocHandle?: number | null;
    beforeRustDocRevision?: number | null;
    beforeRustDocMetaRevision?: number | null;
    code?: string | null;
    label?: string | null;
    transactionStarted?: boolean;
    releaseRecordingSuppression?: (() => void) | null;
    font?: PythonExecutionCommitFont | null;
    bridge?: PythonExecutionCommitBridge | null;
};

type PythonExecutionCommitFont = {
    babelfontJson?: string | null;
    babelfontData?: unknown;
    fontModel?: { invalidateReverseComponentIndex?: () => void } | null;
    syncJsonFromModel: () => void;
};

type PythonExecutionCommitBridge = {
    setRecordingSuppressed?: (suppressed: boolean) => void;
    captureYDocFontJson?: () => Record<string, unknown>;
    applySyntheticChangeSet: (
        label: string,
        operations: SyntheticChangeOperation[],
        options?: {
            ignoreRecordingSuppression?: boolean;
            compileChangeSource?: string | null;
            compileEditType?: string | null;
        }
    ) => void;
    endTransaction: () => { changeLogEntries: unknown[] } | null;
    abortTransaction?: () => void;
};

export type PythonExecutionOutcome = {
    succeeded: boolean;
};

/**
 * Turn the snapshot diff into bridge operations. The diff already names
 * glyphs and drawings (`['glyphs', name, 'layers', id, …]`), so its paths
 * are used as they are. They never pass through a JSON pointer, whose
 * segments read back as array indices: a glyph named “1” would become the
 * second glyph of the snapshot.
 */
function patchPairsToSyntheticOperations(
    pairs: FontDataPatchPair[]
): SyntheticChangeOperation[] {
    return pairs.map(({ forward, inverse }) => {
        const path = [...forward.path];
        const oldValue = inverse.op === 'remove' ? undefined : inverse.value;
        const newValue = forward.op === 'remove' ? undefined : forward.value;
        const glyphName =
            path[0] === 'glyphs' && path.length >= 2 ? String(path[1]) : null;
        const drawingId =
            glyphName !== null && path[2] === 'layers' && path.length >= 4
                ? String(path[3])
                : null;
        return {
            op:
                forward.op === 'replace'
                    ? 'set'
                    : forward.op === 'add'
                      ? 'add'
                      : 'remove',
            path,
            oldValue,
            newValue,
            replayOldValue: oldValue,
            replayNewValue: newValue,
            workerReplayTargets: normalizeWorkerReplayTargets(
                glyphName !== null && drawingId !== null
                    ? [{ glyphName, layerId: drawingId }]
                    : []
            )
        };
    });
}

function createSyntheticOperationsFromJsonSnapshots(
    beforeSnapshot: Record<string, unknown>,
    afterSnapshot: Record<string, unknown>
): SyntheticChangeOperation[] {
    return patchPairsToSyntheticOperations(
        diffFontDataToPatchPairs(beforeSnapshot, afterSnapshot)
    );
}

/**
 * Diff only changed font-core fields and changed/added/removed glyphs using
 * per-glyph string equality before parsing, avoiding full-font JSON parse on
 * large local fonts.
 */
function createSyntheticOperationsFromScopedSnapshots(
    beforeCoreJson: string,
    beforeGlyphJsonByName: Map<string, string>,
    afterData: Record<string, unknown>
): SyntheticChangeOperation[] {
    const patchPairs: FontDataPatchPair[] = [];

    const afterCoreJson = serializeFontCoreWithoutGlyphs(afterData);
    if (afterCoreJson !== beforeCoreJson) {
        const beforeCore = JSON.parse(beforeCoreJson) as Record<
            string,
            unknown
        >;
        const afterCore = JSON.parse(afterCoreJson) as Record<string, unknown>;
        diffFontDataToPatchPairs(beforeCore, afterCore, [], null, patchPairs);
    }

    const afterGlyphs = Array.isArray(afterData.glyphs) ? afterData.glyphs : [];
    const seenAfterNames = new Set<string>();
    for (const glyph of afterGlyphs) {
        if (!glyph || typeof glyph !== 'object') {
            continue;
        }
        const name = (glyph as { name?: unknown }).name;
        if (typeof name !== 'string' || !name.length) {
            continue;
        }
        seenAfterNames.add(name);
        const afterGlyphJson = JSON.stringify(glyph);
        const beforeGlyphJson = beforeGlyphJsonByName.get(name);
        if (beforeGlyphJson === afterGlyphJson) {
            continue;
        }
        const beforeGlyph =
            beforeGlyphJson !== undefined
                ? (JSON.parse(beforeGlyphJson) as Record<string, unknown>)
                : undefined;
        const afterGlyph = JSON.parse(afterGlyphJson) as Record<
            string,
            unknown
        >;
        diffFontDataToPatchPairs(
            beforeGlyph,
            afterGlyph,
            ['glyphs', name],
            null,
            patchPairs
        );
    }

    for (const [name, beforeGlyphJson] of beforeGlyphJsonByName) {
        if (seenAfterNames.has(name)) {
            continue;
        }
        const beforeGlyph = JSON.parse(beforeGlyphJson) as Record<
            string,
            unknown
        >;
        diffFontDataToPatchPairs(
            beforeGlyph,
            undefined,
            ['glyphs', name],
            null,
            patchPairs
        );
    }

    return patchPairsToSyntheticOperations(patchPairs);
}

export function createSyntheticOperationsFromRustDocHandles(
    beforeHandle: number,
    afterHandle: number,
    beforeMetaRevision: number | null | undefined,
    afterData: Record<string, unknown>
): SyntheticChangeOperation[] {
    const patchPairs: FontDataPatchPair[] = [];
    const backend = getRustDocBackend();
    const metaChanged =
        beforeMetaRevision == null ||
        getRustDocMetaRevision(afterHandle) !== beforeMetaRevision;
    if (metaChanged) {
        const beforeCoreJson = serializeFontCoreWithoutGlyphs(
            createRustDocRootView(beforeHandle)
        );
        const afterCoreJson = serializeFontCoreWithoutGlyphs(afterData);
        if (beforeCoreJson !== afterCoreJson) {
            const beforeCore = JSON.parse(beforeCoreJson) as Record<
                string,
                unknown
            >;
            const afterCore = JSON.parse(afterCoreJson) as Record<
                string,
                unknown
            >;
            diffFontDataToPatchPairs(
                beforeCore,
                afterCore,
                [],
                null,
                patchPairs
            );
        }
    }

    const readGlyphNames = (handle: number): string[] => {
        if (typeof backend.doc_glyph_names_json === 'function') {
            const raw = backend.doc_glyph_names_json(handle);
            if (typeof raw === 'string') {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) {
                    return parsed.map((name) =>
                        typeof name === 'string' ? name : ''
                    );
                }
            }
        }
        const root = createRustDocRootView(handle);
        const glyphs = Array.isArray(root.glyphs) ? root.glyphs : [];
        return glyphs.map((g) =>
            g && typeof g === 'object'
                ? String((g as { name?: unknown }).name ?? '')
                : ''
        );
    };

    const readGlyphJsonAt = (handle: number, index: number): string | null => {
        if (typeof backend.doc_get_path_json === 'function') {
            const raw = backend.doc_get_path_json(
                handle,
                JSON.stringify(['glyphs', index])
            );
            return typeof raw === 'string' ? raw : null;
        }
        const root = createRustDocRootView(handle);
        const glyphs = Array.isArray(root.glyphs) ? root.glyphs : [];
        const g = glyphs[index];
        return g !== undefined ? JSON.stringify(g) : null;
    };

    const diffChangedGlyphNamesFn = (
        backend as unknown as {
            doc_diff_changed_glyph_names?: (
                before: number,
                after: number
            ) => unknown;
        }
    ).doc_diff_changed_glyph_names;
    let fastDiffEntries: Array<{
        name: string;
        beforeIndex: number | null;
        afterIndex: number | null;
    }> | null = null;
    if (typeof diffChangedGlyphNamesFn === 'function') {
        try {
            const raw = diffChangedGlyphNamesFn.call(
                backend,
                beforeHandle,
                afterHandle
            );
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (Array.isArray(parsed)) {
                fastDiffEntries = parsed
                    .filter(
                        (entry): entry is Record<string, unknown> =>
                            Boolean(entry) &&
                            typeof entry === 'object' &&
                            typeof (entry as { name?: unknown }).name ===
                                'string' &&
                            (entry as { name: string }).name.length > 0
                    )
                    .map((entry) => {
                        const rawBefore =
                            entry.beforeIndex ?? entry.before_index;
                        const rawAfter = entry.afterIndex ?? entry.after_index;
                        return {
                            name: String(entry.name),
                            beforeIndex:
                                typeof rawBefore === 'number' &&
                                Number.isInteger(rawBefore) &&
                                rawBefore >= 0
                                    ? rawBefore
                                    : null,
                            afterIndex:
                                typeof rawAfter === 'number' &&
                                Number.isInteger(rawAfter) &&
                                rawAfter >= 0
                                    ? rawAfter
                                    : null
                        };
                    });
            }
        } catch {
            fastDiffEntries = null;
        }
    }

    if (fastDiffEntries !== null) {
        for (const entry of fastDiffEntries) {
            const beforeGlyphJson =
                entry.beforeIndex !== null
                    ? readGlyphJsonAt(beforeHandle, entry.beforeIndex)
                    : null;
            const afterGlyphJson =
                entry.afterIndex !== null
                    ? readGlyphJsonAt(afterHandle, entry.afterIndex)
                    : null;
            if (beforeGlyphJson === afterGlyphJson) continue;
            const beforeGlyph =
                beforeGlyphJson !== null
                    ? (JSON.parse(beforeGlyphJson) as Record<string, unknown>)
                    : undefined;
            const afterGlyph =
                afterGlyphJson !== null
                    ? (JSON.parse(afterGlyphJson) as Record<string, unknown>)
                    : undefined;
            diffFontDataToPatchPairs(
                beforeGlyph,
                afterGlyph,
                ['glyphs', entry.name],
                null,
                patchPairs
            );
        }
    } else {
        const beforeNames = readGlyphNames(beforeHandle);
        const afterNames = readGlyphNames(afterHandle);
        const beforeIndexByName = new Map<string, number>();
        for (let i = 0; i < beforeNames.length; i += 1) {
            const name = beforeNames[i];
            if (name) beforeIndexByName.set(name, i);
        }

        const seenAfterNames = new Set<string>();
        for (let i = 0; i < afterNames.length; i += 1) {
            const name = afterNames[i];
            if (!name) continue;
            seenAfterNames.add(name);
            const afterGlyphJson = readGlyphJsonAt(afterHandle, i);
            if (afterGlyphJson === null) continue;
            const beforeIdx = beforeIndexByName.get(name);
            const beforeGlyphJson =
                beforeIdx !== undefined
                    ? readGlyphJsonAt(beforeHandle, beforeIdx)
                    : null;
            if (beforeGlyphJson === afterGlyphJson) continue;
            const beforeGlyph =
                beforeGlyphJson !== null
                    ? (JSON.parse(beforeGlyphJson) as Record<string, unknown>)
                    : undefined;
            const afterGlyph = JSON.parse(afterGlyphJson) as Record<
                string,
                unknown
            >;
            diffFontDataToPatchPairs(
                beforeGlyph,
                afterGlyph,
                ['glyphs', name],
                null,
                patchPairs
            );
        }

        for (const [name, beforeIdx] of beforeIndexByName) {
            if (seenAfterNames.has(name)) continue;
            const beforeGlyphJson = readGlyphJsonAt(beforeHandle, beforeIdx);
            if (beforeGlyphJson === null) continue;
            const beforeGlyph = JSON.parse(beforeGlyphJson) as Record<
                string,
                unknown
            >;
            diffFontDataToPatchPairs(
                beforeGlyph,
                undefined,
                ['glyphs', name],
                null,
                patchPairs
            );
        }
    }

    return patchPairsToSyntheticOperations(patchPairs);
}

function createCanonicalSerializedFontSnapshot(
    currentFont: PythonExecutionCommitFont | null | undefined,
    cachedJson?: string | null
): Record<string, unknown> | null {
    const json = cachedJson ?? currentFont?.babelfontJson;
    if (!json) {
        return null;
    }

    return JSON.parse(json) as Record<string, unknown>;
}

function restoreCurrentFontFromYDocOrSnapshot(
    currentFont: PythonExecutionCommitFont,
    bridge: PythonExecutionCommitBridge,
    historyContext: PythonExecutionCommitContext | null | undefined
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
    currentFont: PythonExecutionCommitFont | null | undefined,
    historyContext: PythonExecutionCommitContext | null | undefined,
    bridge: PythonExecutionCommitBridge | null | undefined,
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

        // Python mutates the live wrapper/model graph directly. Canonicalize that
        // already-committed state in place, refresh the serialized snapshot, then
        // derive the authoritative synthetic diff from that post-sync serialization.
        currentFont.syncJsonFromModel();

        if (!bridge) {
            return;
        }

        let directOperations: SyntheticChangeOperation[];
        const beforeRustDocHandle = historyContext?.beforeRustDocHandle;
        const afterRustDocHandle =
            currentFont.babelfontData &&
            typeof currentFont.babelfontData === 'object'
                ? getRustDocHandle(currentFont.babelfontData)
                : null;
        const beforeCoreJson = historyContext?.beforeCoreJson;
        const beforeGlyphJsonByName = historyContext?.beforeGlyphJsonByName;
        if (
            beforeRustDocHandle != null &&
            afterRustDocHandle !== null &&
            currentFont.babelfontData &&
            typeof currentFont.babelfontData === 'object'
        ) {
            if (
                historyContext?.beforeRustDocRevision != null &&
                getRustDocRevision(afterRustDocHandle) ===
                    historyContext.beforeRustDocRevision
            ) {
                return;
            }
            directOperations = createSyntheticOperationsFromRustDocHandles(
                beforeRustDocHandle,
                afterRustDocHandle,
                historyContext?.beforeRustDocMetaRevision,
                currentFont.babelfontData as Record<string, unknown>
            );
        } else if (
            beforeCoreJson != null &&
            beforeGlyphJsonByName &&
            currentFont.babelfontData &&
            typeof currentFont.babelfontData === 'object'
        ) {
            directOperations = createSyntheticOperationsFromScopedSnapshots(
                beforeCoreJson,
                beforeGlyphJsonByName,
                currentFont.babelfontData as Record<string, unknown>
            );
        } else {
            const beforeFontDataJson = historyContext?.beforeFontDataJson;
            if (!beforeFontDataJson) {
                return;
            }
            // PM-288: Cache `currentFont.babelfontJson` once on the legacy
            // fallback path instead of invoking the getter 3×.
            const afterFontDataJson = currentFont.babelfontJson;
            if (
                !afterFontDataJson ||
                afterFontDataJson === beforeFontDataJson
            ) {
                return;
            }
            const afterSnapshot = createCanonicalSerializedFontSnapshot(
                currentFont,
                afterFontDataJson
            );
            if (!afterSnapshot) {
                return;
            }
            const beforeSnapshot = JSON.parse(beforeFontDataJson) as Record<
                string,
                unknown
            >;
            directOperations = createSyntheticOperationsFromJsonSnapshots(
                beforeSnapshot,
                afterSnapshot
            );
        }

        const readOnly =
            window.cloudPlugin?.canMutateCurrentAsset?.() === false;
        const hostPython = /_cp_/.test(historyContext?.code || '');
        if (directOperations.length && readOnly) {
            // Host calls such as compile filters snapshot the font and then
            // wait. A remote update in that gap is not a script edit. A real
            // script on a read-only font is reverted and told it was not saved.
            if (!hostPython) {
                revertCurrentFontOnce();
                window.alert(
                    'This cloud font is read-only. The Python edit was not saved.'
                );
            }
        } else if (directOperations.length) {
            // Live Python setters remain suppressed, but the canonical diff is
            // the one intentional bridge operation that must be recorded.
            releaseRecordingSuppression();
            const editSource = isAssistantPythonExecutionActive()
                ? 'assistant'
                : 'python';
            try {
                bridge.applySyntheticChangeSet(
                    historyContext?.label ?? 'Python script',
                    directOperations.map((operation) => ({
                        ...operation,
                        editSource
                    })),
                    {
                        ignoreRecordingSuppression: true,
                        compileChangeSource: editSource,
                        compileEditType: null
                    }
                );
            } catch (error) {
                revertCurrentFontOnce();
                throw error;
            }
            didApplyOperations = true;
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
                        if (didApplyOperations) {
                            revertCurrentFontOnce();
                        }
                        throw error;
                    }
                    if (didApplyOperations && commitResult) {
                        window.dispatchEvent(new CustomEvent('fontModelSync'));
                    }
                    if (
                        didApplyOperations &&
                        commitResult &&
                        isAssistantPythonExecutionActive()
                    ) {
                        setActiveAssistantPythonExecutionCommit(
                            outcome.succeeded ? 'committed' : 'partial',
                            getCommittedChangeRefreshPromise()
                        );
                    }
                }
            }
        } finally {
            if (historyContext?.beforeRustDocHandle != null) {
                closeRustDoc(historyContext.beforeRustDocHandle);
                historyContext.beforeRustDocHandle = null;
            }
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
