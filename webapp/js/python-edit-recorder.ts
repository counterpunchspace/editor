/**
 * What a running script changed. Python writes straight into the font model,
 * unrecorded, so its edits are found by comparing the model with a snapshot
 * (the baseline) of what is recorded or came in. That happens when the script
 * ends and, while it waits, each time the documents are about to change the
 * model: what the script did so far is committed first, then the change
 * applies, and the baseline becomes the model as it is after that. So a
 * collaborator’s change is never taken for the script’s.
 */

import { isAssistantPythonExecutionActive } from './assistant-execution-context';
import type { WorkerReplayTarget } from './change-log';
import { normalizeWorkerReplayTargets } from './change-log';
import {
    diffFontDataToPatchPairs,
    type FontDataPatchPair
} from './font-data-diff';
import { watchItemMoves } from './item-moves';
import type { OpenTransactionParticipant } from './patch-sync-engine';
import { serializeFontCoreWithoutGlyphs } from './python-utils';
import { renamesIn } from './storable-operations';
import {
    closeRustDoc,
    copyRustDoc,
    createRustDocRootView,
    getRustDocBackend,
    getRustDocHandle,
    getRustDocMetaRevision,
    getRustDocRevision,
    readChangedGlyphs
} from './rust-doc-store';

export type SyntheticChangeOperation = {
    op: 'set' | 'add' | 'remove';
    path: (string | number)[];
    oldValue: unknown;
    newValue: unknown;
    replayOldValue?: unknown;
    replayNewValue?: unknown;
    editSource?: string | null;
    workerReplayTargets?: WorkerReplayTarget[];
    /** Finds the glyph where it has another name by now. */
    glyphId?: string;
    /** Finds the feature where the list has changed by now. */
    featureKey?: string;
};

/** The font as last recorded, in whichever form is cheapest for it. */
export type PythonEditBaseline = {
    beforeFontDataJson: string | null;
    beforeCoreJson?: string | null;
    beforeGlyphJsonByName?: Map<string, string> | null;
    beforeRustDocHandle?: number | null;
    beforeRustDocRevision?: number | null;
    beforeRustDocMetaRevision?: number | null;
};

export type PythonEditFont = {
    babelfontJson?: string | null;
    babelfontData?: unknown;
    fontModel?: { invalidateReverseComponentIndex?: () => void } | null;
    syncJsonFromModel: () => void;
};

export type PythonEditBridge = {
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
    joinOpenTransaction?: (
        participant: OpenTransactionParticipant
    ) => () => void;
    endTransaction: () => { changeLogEntries: unknown[] } | null;
    abortTransaction?: () => void;
};

/** One script’s edit of one font, from its start to its end. */
export type PythonEditContext = PythonEditBaseline & {
    code?: string | null;
    label?: string | null;
    transactionStarted?: boolean;
    releaseRecordingSuppression?: (() => void) | null;
    font?: PythonEditFont | null;
    bridge?: PythonEditBridge | null;
    /** Some of it was recorded in the transaction. */
    isRecorded?: boolean;
    /** Some of it was committed while the script waited. */
    isPartCommitted?: boolean;
    /** It changed a font that can’t be changed. */
    isRefused?: boolean;
};

export function snapshotResidentGlyphsByName(
    glyphs: unknown
): Map<string, string> {
    const snapshots = new Map<string, string>();
    if (!Array.isArray(glyphs)) {
        return snapshots;
    }
    for (const glyph of glyphs) {
        if (!glyph || typeof glyph !== 'object') {
            continue;
        }
        const name = (glyph as { name?: unknown }).name;
        if (typeof name === 'string' && name.length > 0) {
            snapshots.set(name, JSON.stringify(glyph));
        }
    }
    return snapshots;
}

function isCloudFontActive(): boolean {
    const cloudPlugin = window.cloudPlugin as
        { activeAssetId?: string | null } | undefined;
    const currentFont = window.fontManager?.currentFont as
        { isCloudBacked?: () => boolean } | undefined;
    return Boolean(
        cloudPlugin?.activeAssetId ||
        currentFont?.isCloudBacked?.() ||
        window.windowRole?.isLinkedWindow?.()
    );
}

function createScopedOrFullFontSnapshot(): PythonEditBaseline {
    const currentFont = window.fontManager?.currentFont;
    if (!currentFont) {
        return {
            beforeFontDataJson: null,
            beforeCoreJson: null,
            beforeGlyphJsonByName: null,
            beforeRustDocHandle: null,
            beforeRustDocRevision: null,
            beforeRustDocMetaRevision: null
        };
    }

    currentFont.syncJsonFromModel();

    const fontData = currentFont.babelfontData as
        Record<string, unknown> | undefined;
    // PM-288: On RustDoc-backed fonts (local, cloud, or linked), take an O(1)
    // CoW RustDoc handle snapshot instead of serializing the entire font to
    // JSON strings before Python runs.
    const rustDocHandle = fontData ? getRustDocHandle(fontData) : null;
    if (rustDocHandle !== null) {
        return {
            beforeFontDataJson: null,
            beforeCoreJson: null,
            beforeGlyphJsonByName: null,
            beforeRustDocHandle: copyRustDoc(rustDocHandle),
            beforeRustDocRevision: getRustDocRevision(rustDocHandle),
            beforeRustDocMetaRevision: getRustDocMetaRevision(rustDocHandle)
        };
    }

    // For large or sparse local fonts with structured `babelfontData`, snapshot
    // font-core + per-glyph JSON strings separately so we never allocate a
    // single 100 MB concatenated string or JSON.parse untouched glyphs after
    // Python runs. Small fonts keep `beforeFontDataJson` directly.
    const manager = window.fontManager as
        | {
              isLocalSparseFont?: () => boolean;
              usesLocalSparseHydration?: () => boolean;
          }
        | undefined;
    const isSparseLocal = Boolean(
        manager?.usesLocalSparseHydration?.() ?? manager?.isLocalSparseFont?.()
    );
    if (
        !isCloudFontActive() &&
        fontData &&
        typeof fontData === 'object' &&
        Array.isArray(fontData.glyphs) &&
        (isSparseLocal || fontData.glyphs.length > 64)
    ) {
        return {
            beforeFontDataJson: null,
            beforeCoreJson: serializeFontCoreWithoutGlyphs(fontData),
            beforeGlyphJsonByName: snapshotResidentGlyphsByName(
                fontData.glyphs
            ),
            beforeRustDocHandle: null,
            beforeRustDocRevision: null,
            beforeRustDocMetaRevision: null
        };
    }

    return {
        beforeFontDataJson: currentFont.babelfontJson || null,
        beforeCoreJson: null,
        beforeGlyphJsonByName: null,
        beforeRustDocHandle: null,
        beforeRustDocRevision: null,
        beforeRustDocMetaRevision: null
    };
}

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
 * What changed in the glyph that has `name`. Another id is another glyph,
 * which took the name: a renamed one, or one made after the first was deleted.
 */
function diffGlyph(
    before: Record<string, unknown> | undefined,
    after: Record<string, unknown> | undefined,
    name: string,
    patchPairs: FontDataPatchPair[]
): void {
    const path = ['glyphs', name];
    if (before?.id && after?.id && before.id !== after.id) {
        diffFontDataToPatchPairs(before, undefined, path, null, patchPairs);
        diffFontDataToPatchPairs(undefined, after, path, null, patchPairs);
    } else diffFontDataToPatchPairs(before, after, path, null, patchPairs);
}

/**
 * The new glyph order, where it isn’t what the other operations come to: the
 * old one with new glyphs at its end.
 */
function glyphOrderChange(
    before: readonly string[],
    after: readonly string[],
    operations: readonly SyntheticChangeOperation[]
): SyntheticChangeOperation[] {
    const isSame = (order: readonly string[]) =>
        order.length === after.length &&
        order.every((name, index) => name === after[index]);
    const newNames = new Map(
        renamesIn(operations).map(({ oldName, newName }) => [oldName, newName])
    );
    const isThere = new Set(after);
    const taken = new Set(newNames.values());
    const kept = new Set<string>();
    for (const name of before) {
        const newName = newNames.get(name);
        if (newName !== undefined) kept.add(newName);
        // Deleted and made again, it stays where it was.
        else if (isThere.has(name) && !taken.has(name)) kept.add(name);
    }
    if (isSame([...kept, ...after.filter((name) => !kept.has(name))]))
        return [];
    return patchPairsToSyntheticOperations([
        {
            forward: { op: 'replace', path: ['glyphOrder'], value: [...after] },
            inverse: { op: 'replace', path: ['glyphOrder'], value: [...before] }
        }
    ]);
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
        diffGlyph(beforeGlyph, afterGlyph, name, patchPairs);
    }

    for (const [name, beforeGlyphJson] of beforeGlyphJsonByName) {
        if (seenAfterNames.has(name)) {
            continue;
        }
        const beforeGlyph = JSON.parse(beforeGlyphJson) as Record<
            string,
            unknown
        >;
        diffGlyph(beforeGlyph, undefined, name, patchPairs);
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

    const beforeNames = readGlyphNames(beforeHandle);
    const afterNames = readGlyphNames(afterHandle);
    const fastDiffEntries = readChangedGlyphs(beforeHandle, afterHandle);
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
            diffGlyph(beforeGlyph, afterGlyph, entry.name, patchPairs);
        }
    } else {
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
            diffGlyph(beforeGlyph, afterGlyph, name, patchPairs);
        }

        for (const [name, beforeIdx] of beforeIndexByName) {
            if (seenAfterNames.has(name)) continue;
            const beforeGlyphJson = readGlyphJsonAt(beforeHandle, beforeIdx);
            if (beforeGlyphJson === null) continue;
            const beforeGlyph = JSON.parse(beforeGlyphJson) as Record<
                string,
                unknown
            >;
            diffGlyph(beforeGlyph, undefined, name, patchPairs);
        }
    }

    const operations = patchPairsToSyntheticOperations(patchPairs);
    return [
        ...operations,
        ...glyphOrderChange(beforeNames, afterNames, operations)
    ];
}

/**
 * The contexts open in this window, oldest first. All baselines of a font
 * are renewed together, so the oldest one says what isn’t recorded yet.
 */
const openContexts = new Set<PythonEditContext>();

function contextsOf(
    font: PythonEditFont,
    bridge: PythonEditBridge
): PythonEditContext[] {
    return [...openContexts].filter(
        (context) => context.font === font && context.bridge === bridge
    );
}

export function takeBaseline(): PythonEditBaseline {
    return createScopedOrFullFontSnapshot();
}

export function closeBaseline(baseline: PythonEditBaseline): void {
    if (baseline.beforeRustDocHandle == null) return;
    closeRustDoc(baseline.beforeRustDocHandle);
    baseline.beforeRustDocHandle = null;
}

/**
 * Everything the model shows now is recorded, or isn’t any script’s. `ended`
 * is a script that needs no baseline any more.
 */
export function renewBaselines(ended?: PythonEditContext): void {
    const font = window.fontManager?.currentFont;
    for (const context of openContexts) {
        if (context === ended) continue;
        if (context.font !== font || context.bridge !== window.patchSyncEngine)
            continue;
        if (!hasModelChanged(context)) continue;
        closeBaseline(context);
        Object.assign(context, takeBaseline());
    }
}

function hasModelChanged(context: PythonEditContext): boolean {
    const data = context.font?.babelfontData;
    const handle =
        data && typeof data === 'object' ? getRustDocHandle(data) : null;
    return (
        context.beforeRustDocHandle == null ||
        context.beforeRustDocRevision == null ||
        handle === null ||
        getRustDocRevision(handle) !== context.beforeRustDocRevision
    );
}

/** The script’s changes since the baseline. */
function changesSince(
    baseline: PythonEditBaseline,
    font: PythonEditFont
): SyntheticChangeOperation[] {
    const data =
        font.babelfontData && typeof font.babelfontData === 'object'
            ? (font.babelfontData as Record<string, unknown>)
            : null;
    const handle = data ? getRustDocHandle(data) : null;
    if (data && baseline.beforeRustDocHandle != null && handle !== null)
        return createSyntheticOperationsFromRustDocHandles(
            baseline.beforeRustDocHandle,
            handle,
            baseline.beforeRustDocMetaRevision,
            data
        );
    if (
        data &&
        baseline.beforeCoreJson != null &&
        baseline.beforeGlyphJsonByName
    )
        return createSyntheticOperationsFromScopedSnapshots(
            baseline.beforeCoreJson,
            baseline.beforeGlyphJsonByName,
            data
        );
    const before = baseline.beforeFontDataJson;
    if (!before) return [];
    const after = font.babelfontJson;
    if (!after || after === before) return [];
    return createSyntheticOperationsFromJsonSnapshots(
        JSON.parse(before) as Record<string, unknown>,
        JSON.parse(after) as Record<string, unknown>
    );
}

/**
 * Record in the open transaction what scripts changed and no one recorded
 * yet. Returns whether there was anything; on a font that can’t be changed
 * nothing is recorded, and the context says so.
 */
export function recordPythonEdits(
    context: PythonEditContext,
    font: PythonEditFont,
    bridge: PythonEditBridge
): boolean {
    const [oldest = context] = contextsOf(font, bridge);
    if (!hasModelChanged({ ...oldest, font })) return false;
    // Python mutates the live model directly: canonicalize it in place, then
    // compare.
    font.syncJsonFromModel();
    const operations = changesSince(oldest, font);
    if (!operations.length) return false;
    if (window.cloudPlugin?.canMutateCurrentAsset?.() === false) {
        // Host code (a compile filter) edits no font: a difference would be
        // somebody else’s.
        if (!/_cp_/.test(context.code || '')) context.isRefused = true;
        return false;
    }
    const editSource = isAssistantPythonExecutionActive()
        ? 'assistant'
        : 'python';
    // Live Python setters stay suppressed; this is the one operation of the
    // script that is recorded.
    bridge.applySyntheticChangeSet(
        context.label ?? 'Python script',
        operations.map((operation) => ({ ...operation, editSource })),
        {
            ignoreRecordingSuppression: true,
            compileChangeSource: editSource,
            compileEditType: null
        }
    );
    context.isRecorded = true;
    return true;
}

/** Tells what the scripts hold where their items went. */
let followItems: (() => void) | null = null;
function followHeldItems(): void {
    const follow = followItems;
    followItems = null;
    follow?.();
}
function watchHeldItems(): void {
    const handle = getRustDocHandle(
        window.fontManager?.currentFont?.babelfontData
    );
    followItems = handle === null ? null : watchItemMoves(handle);
}

/** One for all scripts of the window: a transaction has it once. */
const participant: OpenTransactionParticipant = {
    recordPending: () => {
        const font = window.fontManager?.currentFont as
            PythonEditFont | null | undefined;
        const bridge = window.patchSyncEngine as
            PythonEditBridge | null | undefined;
        if (!font || !bridge) return;
        const [context] = contextsOf(font, bridge);
        if (context) recordPythonEdits(context, font, bridge);
    },
    partsCommitted: (isAny) => {
        for (const context of openContexts)
            if (context.isRecorded && context.bridge === window.patchSyncEngine)
                context.isPartCommitted = isAny;
    },
    beforeModelRewrite: watchHeldItems,
    // Listeners can still change the model.
    afterModelRewrite: () => {
        followHeldItems();
        watchHeldItems();
    },
    modelSettled: () => {
        followHeldItems();
        renewBaselines();
    }
};

/** The context’s transaction is open and its baseline taken. */
export function openPythonEdit(context: PythonEditContext): void {
    openContexts.add(context);
    context.bridge?.joinOpenTransaction?.(participant);
}

export function closePythonEdit(context: PythonEditContext): void {
    openContexts.delete(context);
    closeBaseline(context);
}
