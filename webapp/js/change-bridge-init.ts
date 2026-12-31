import { ensureRustKernelReady } from './rust-kernel';
import {
    consumePendingCloudBridgeBootstrap,
    markBridgeSkipRebindMerge
} from './cloud-bridge-bootstrap';
import { isOutlineEditorInteractiveEditActive } from './glyph-canvas/interactive-edit-state';
import { endLoadingCursor } from './loading-cursor';
import { NON_COMPILING_EDIT_TYPES } from './compiled-edit-funnel';
import {
    getRustDocHandle,
    isRustDocReady,
    runRustRecomposeCascadeWithDiff
} from './rust-doc-store';
import { BrokenDocumentError, onDocumentBroken } from './yjs-update-integrity';
import {
    CATCH_UP_COMPILE_SOURCE,
    FONT_DEPS_ENTRY_PATH,
    PatchSyncEngine,
    type CommittedChangeOrigin,
    type CommittedUiBatch
} from './patch-sync-engine';
import { DRAWING_SHAPE_DATA_KEY } from './change-bridge-ydoc';
import {
    FONT_DEPS_DOCUMENT_ID,
    isGlyphRevisionPath
} from './filesystem-plugins/cloud-document-set';
import { catalogBucketOfDocument } from './filesystem-plugins/cloud-room-layout';
import { listOverviewGlyphRecords } from './filesystem-plugins/cloud-glyph-catalog';
import {
    cloneJsonValue,
    Font,
    isDeepEqual,
    parseFeatureVariationGlyphName,
    withSuppressedModelRecording
} from './babelfont-model';
import {
    WindowSync,
    createWindowSyncChannelName,
    isLinkedPeerSnapshotSearch,
    linkedWindowSyncChannel
} from './window-sync';
import type { FilesystemPlugin } from './filesystem-plugins';
import {
    LinkedLivePreviewReceiver,
    type LinkedPreviewHost
} from './linked-live-preview';
import {
    RemoteCascadePreview,
    type CascadeDrawingTarget,
    type CascadeSource,
    type RemoteCascadePreviewHost
} from './remote-cascade-preview';
import { fontCompilation, fullFontCompilation } from './font-compilation';
import { timelineSpanEnd, timelineSpanStart } from './perf-timeline';
import { Logger } from './logger';
import { resetUndoRedoContextStickyState } from './undo-redo-context';
import { featureGeneratorEngine } from './skills/feature-generator-engine';
import { buildDerivedKerningGroupOperations } from './skills/managed-kerning-groups';
import { processCommittedEdit } from './compiled-edit-funnel';
import { readCommittedCompileStamp } from './edit-intent';
import {
    addsComponentReferences,
    changesComponentReferences,
    collectAddedComponentReferencesForSparseTopology,
    collectCascadeTriggerSourceTargets,
    collectChangedGlyphNamesFromEntries,
    collectNonGlyphChangeHints,
    collectWorkerDrawingTargetsFromChangeLogEntries,
    committedEntriesTouchAxes,
    committedPacketLocksKerningPair,
    drawingSnapshotTouchesCascade,
    entriesTouchMasterLocationOrTopology,
    entriesTouchMasters,
    entriesTouchOnlyBackgroundDrawings,
    entryChangesGlyphListIdentity,
    flattenCommittedSemanticEntries,
    hasLocalLiveAdvancePreview,
    hasSidebearingVisualAnchor,
    isAnchorPath,
    isDirectSidebearingUndoRedo,
    isEditorTabsFormatSpecificPath,
    isIdleSidebearingLockEntry,
    isOverviewOutlineUnaffectedEntry,
    isUndoRedoCommittedPacket,
    isWidthPath,
    operationCarriesCompleteGuiReplayTargets,
    operationsIncludeSnapshotsForClaimedCascade,
    packetMixesKerningAndGlyphEdits,
    pathTouchesRtlKerningFormatSpecific,
    shouldApplyCommittedLiveAdvanceRefresh,
    shouldInvalidateLayoutClosureForCommittedEntries,
    syncedEntriesTouchGlyphTopology,
    type CommittedCompileEditType
} from './committed-change-policy';
export {
    addsComponentReferences,
    changesComponentReferences,
    collectWorkerDrawingTargetsFromChangeLogEntries,
    committedEntriesTouchAxes,
    entriesTouchOnlyBackgroundDrawings,
    isOverviewOutlineUnaffectedEntry,
    shouldInvalidateLayoutClosureForCommittedEntries,
    syncedEntriesTouchGlyphTopology
};
import {
    computeDrawingRecompositionClosure,
    deriveEditKindsFromOperations,
    listAutomaticLigatureGlyphNames
} from './recomposition-closure';
import { sidebarErrorDisplay } from './sidebar-error-display';
import { reportRefusedEdit } from './glyph-canvas/edit-refusal-notice';
import { markQaGlyphsChanged } from './auto-qa/auto-qa-matcher';
import {
    drawingFingerprint,
    isCollabTraceOn,
    recordCollabTrace
} from './collab-trace';
import {
    deriveGlyphNamesFromPaths,
    deriveGlyphName,
    deriveGlyphNameFromPath,
    deriveDrawingId,
    deriveDrawingIdFromPath,
    getDrawingTouchKey,
    getPathSegments,
    isSidebearingKeyMetadataPath,
    isStationKerningPath,
    joinPathWithGlyphSeparator,
    normalizeWorkerReplayTargets,
    unpackReplayValue,
    type ChangeLogEntry,
    type HistoryStackItem,
    type HistoryUndoSurface,
    type WorkerReplayTarget
} from './change-log';
import { recordLiveTextDiagnostic } from './live-text-diagnostics';
import type { TransactionBufferedOperation } from './patch-sync-engine';
const console = new Logger('ChangeBridgeInit');
export type UndoRedoLifecycleState =
    | { kind: 'idle' }
    | {
          kind: 'running';
          context: LocalUndoRedoVisualContext | null;
      };

export type CatchUpRefreshState =
    | { kind: 'idle' }
    | {
          kind: 'coalescing';
          entries: ChangeLogEntry[];
          workerForwards: Promise<void>[];
      };

type PendingUndoRedoRequest = {
    action: 'undo' | 'redo';
    glyphName?: string;
    refreshRootGlyphName?: string;
    drawingId?: string | null;
    historyTargetKey?: string | null;
    surface?: HistoryUndoSurface | null;
    resolve: () => void;
};

const MAX_PENDING_UNDO_REDO_QUEUE = 16;

let bridgeSyncQueue: Promise<void> = Promise.resolve();
let committedChangeRefreshQueue: Promise<void> = Promise.resolve();
let committedChangeRefreshGeneration = 0;
let pendingOverviewFilterEntries: ChangeLogEntry[] = [];
let overviewFilterFlushScheduled = false;
let overviewFilterFlushInFlight = false;
let overviewFilterRafId: number | null = null;
let overviewFilterTimeoutId: number | null = null;
let overviewFilterGeneration = 0;
let undoRedoLifecycleState: UndoRedoLifecycleState = { kind: 'idle' };
let catchUpRefreshState: CatchUpRefreshState = { kind: 'idle' };
let pendingUndoRedoQueue: PendingUndoRedoRequest[] = [];

export function getUndoRedoLifecycleState(): UndoRedoLifecycleState {
    return undoRedoLifecycleState;
}

export function getCatchUpRefreshState(): CatchUpRefreshState {
    return catchUpRefreshState;
}

function clearPendingUndoRedoQueue(): void {
    if (pendingUndoRedoQueue.length === 0) return;
    const queued = pendingUndoRedoQueue;
    pendingUndoRedoQueue = [];
    for (const item of queued) item.resolve();
}

function resetOverviewFilterCoalescer(): void {
    overviewFilterGeneration += 1;
    pendingOverviewFilterEntries = [];
    overviewFilterFlushScheduled = false;
    overviewFilterFlushInFlight = false;
    if (
        overviewFilterRafId !== null &&
        typeof cancelAnimationFrame === 'function'
    ) {
        cancelAnimationFrame(overviewFilterRafId);
    }
    overviewFilterRafId = null;
    if (overviewFilterTimeoutId !== null) {
        window.clearTimeout(overviewFilterTimeoutId);
    }
    overviewFilterTimeoutId = null;
}

function armOverviewFilterFlush(): void {
    overviewFilterFlushScheduled = true;
    const generation = overviewFilterGeneration;
    const runWhenIdle = () => {
        overviewFilterTimeoutId = null;
        if (generation !== overviewFilterGeneration) return;
        if (window.autoCompileManager?.getStatus?.()?.isCompiling === true) {
            overviewFilterTimeoutId = window.setTimeout(runWhenIdle, 16);
            return;
        }
        overviewFilterFlushScheduled = false;
        if (pendingOverviewFilterEntries.length === 0) return;
        const filterManager = window.glyphOverviewFilterManager;
        if (typeof filterManager?.handleCommittedChangeEntries !== 'function') {
            pendingOverviewFilterEntries = [];
            return;
        }
        const batch = pendingOverviewFilterEntries;
        pendingOverviewFilterEntries = [];
        overviewFilterFlushInFlight = true;
        void Promise.resolve()
            .then(() => filterManager.handleCommittedChangeEntries(batch))
            .catch(() => undefined)
            .finally(() => {
                if (generation !== overviewFilterGeneration) return;
                overviewFilterFlushInFlight = false;
                if (
                    pendingOverviewFilterEntries.length > 0 &&
                    !overviewFilterFlushScheduled
                ) {
                    armOverviewFilterFlush();
                }
            });
    };
    const scheduleFilterRun = () => {
        overviewFilterRafId = null;
        if (generation !== overviewFilterGeneration) return;
        overviewFilterTimeoutId = window.setTimeout(runWhenIdle, 0);
    };
    if (typeof requestAnimationFrame === 'function') {
        overviewFilterRafId = requestAnimationFrame(scheduleFilterRun);
    } else {
        scheduleFilterRun();
    }
}

function scheduleOverviewFilterCommittedEntries(
    entries: ChangeLogEntry[]
): void {
    if (entries.length === 0) return;
    for (let i = 0; i < entries.length; i++) {
        pendingOverviewFilterEntries.push(entries[i]);
    }
    if (overviewFilterFlushScheduled || overviewFilterFlushInFlight) return;
    armOverviewFilterFlush();
}

function resetBridgeLifecycleStates(): void {
    undoRedoLifecycleState = { kind: 'idle' };
    catchUpRefreshState = { kind: 'idle' };
    clearPendingUndoRedoQueue();
    resetOverviewFilterCoalescer();
}

type Unsafe = ReturnType<typeof JSON.parse>;

function enqueueBridgeSync(task: () => Promise<void>): Promise<void> {
    bridgeSyncQueue = bridgeSyncQueue.then(task, task);
    return bridgeSyncQueue;
}

function enqueueCommittedChangeRefresh(
    task: () => Promise<void>
): Promise<void> {
    // Any non-catch-up refresh breaks the coalescing window so later catch-ups
    // cannot merge into an earlier pending catch-up and execute out of order.
    catchUpRefreshState = { kind: 'idle' };
    committedChangeRefreshGeneration += 1;
    committedChangeRefreshQueue = committedChangeRefreshQueue.then(task, task);
    return committedChangeRefreshQueue;
}

function isCatchUpOnlyCommittedPacket(entries: ChangeLogEntry[]): boolean {
    return (
        entries.length > 0 &&
        entries.every(
            (entry) => entry.compileChangeSource === CATCH_UP_COMPILE_SOURCE
        )
    );
}

function enqueueCatchUpRefresh(
    entries: ChangeLogEntry[],
    workerForwards: Promise<void>[]
): void {
    if (catchUpRefreshState.kind === 'coalescing') {
        catchUpRefreshState.entries.push(...entries);
        catchUpRefreshState.workerForwards.push(...workerForwards);
        return;
    }
    const pending: Extract<CatchUpRefreshState, { kind: 'coalescing' }> = {
        kind: 'coalescing',
        entries: [...entries],
        workerForwards: [...workerForwards]
    };
    enqueueCommittedChangeRefresh(() => {
        if (catchUpRefreshState === pending)
            catchUpRefreshState = { kind: 'idle' };
        return handleCommittedChangeRefresh(pending.entries, 'remote', {
            awaitWorkerSync: () =>
                awaitWorkerReadyForRefresh(pending.workerForwards)
        });
    }).catch(logRefreshFailure);
    catchUpRefreshState = pending;
}

async function awaitWorkerReadyForRefresh(
    workerForwards: Promise<void>[]
): Promise<void> {
    await Promise.all(workerForwards);
    await fontCompilation.awaitWorkerDocumentReadyForCompile();
}

export function logRefreshFailure(error: unknown): void {
    // A worker failure the refresh awaited was shown when it happened.
    if (wasWorkerFailureReported(error)) return;
    console.error('[ChangeBridge] Committed change refresh failed', error);
    sidebarErrorDisplay.showError(error, 'editing', { sticky: true });
}

// A document that refused an update stays refused until the font is
// reloaded; say so where errors stay visible, not only in the console.
onDocumentBroken((documentId, error) => {
    sidebarErrorDisplay.showError(
        new BrokenDocumentError(documentId, error),
        'editing',
        { sticky: true }
    );
});

// Worker failures already shown, so a refresh or cache wait that sees the
// same rejection again does not show it a second time.
const reportedWorkerFailures = new WeakSet<object>();

function wasWorkerFailureReported(error: unknown): boolean {
    return (
        typeof error === 'object' &&
        error !== null &&
        reportedWorkerFailures.has(error)
    );
}

function reportWorkerDocumentFailure(message: string, error: unknown): void {
    if (wasWorkerFailureReported(error)) return;
    if (typeof error === 'object' && error !== null)
        reportedWorkerFailures.add(error);
    console.error(`[ChangeBridge] ${message}`, error);
    sidebarErrorDisplay.showError(error, 'editing', { sticky: true });
}

/**
 * Wait for the font manager's worker cache update. A failure is shown and
 * thrown on, so the caller stops instead of compiling from a stale cache.
 */
async function awaitWorkerCacheUpdateOrReport(
    awaitWorkerCacheUpdate: (() => Promise<void>) | undefined
): Promise<void> {
    if (!awaitWorkerCacheUpdate) return;
    try {
        await awaitWorkerCacheUpdate();
    } catch (error) {
        reportWorkerDocumentFailure(
            'Failed to update the compile worker cache',
            error
        );
        throw error;
    }
}

/**
 * Keep a worker packet's completion for later refreshes to wait on, and
 * show its failure at once: a refresh that awaits it still sees the
 * rejection, and one that never does leaves no unhandled rejection.
 */
export function trackWorkerForward(
    forwarded: Promise<unknown>,
    message: string
): Promise<void> {
    const settled = forwarded.then(
        () => undefined,
        (error: unknown) => {
            // An object, so the refresh that awaits it can tell it was
            // shown already (reportWorkerDocumentFailure).
            const failure =
                typeof error === 'object' && error !== null
                    ? error
                    : new Error(String(error));
            fullFontCompilation.setWorkerCacheDocumentReady(false);
            reportWorkerDocumentFailure(message, failure);
            throw failure;
        }
    );
    // Shown above; a refresh that awaits it still sees the rejection.
    settled.catch(() => undefined);
    return settled;
}

/** Return the completion promise for all packets enqueued so far. */
export function getCommittedChangeRefreshPromise(): Promise<void> {
    return committedChangeRefreshQueue;
}

/**
 * PM-355: True when every entry in a committed batch touches only glyph paths
 * (`glyphs.<name>...`) or `glyphOrder` (with no glyph renames), so off-subset
 * glyph-add / glyph-delete commits can set `skipLayerDataFetch: true` when
 * unrelated to the active edited/root glyph.
 */
export function entriesTouchOnlyGlyphsOrGlyphOrder(
    entries: ChangeLogEntry[]
): boolean {
    if (entries.length === 0) return false;
    return entries.every((entry) => {
        if (entry.glyphRenames?.length) return false;
        if (entry.semanticChangeLogEntries?.length) {
            return entriesTouchOnlyGlyphsOrGlyphOrder(
                entry.semanticChangeLogEntries
            );
        }
        const path = entry.path ?? '';
        if (path === 'glyphOrder' || path.startsWith('glyphOrder.')) {
            return true;
        }
        const segments = getPathSegments(path);
        return segments.length >= 2 && segments[0] === 'glyphs';
    });
}

/**
 * PM-350: Decide whether a worker Yjs update must bump `sparseTopologyVersion`.
 * When the only reason is `invalidateLayoutClosure` on a pure `glyph:*` shard
 * (no renames, no topology non-glyph hints), check whether every added
 * component reference is already resident; if so, skip the bump so subsequent
 * compiles do not re-run sparse hydration / topology rebuild.
 */
export function shouldBumpSparseTopologyVersionForWorkerUpdate(params: {
    bridge: {
        hasSparseWorkingSet?: () => boolean;
        glyphDocumentIdForName?: (glyphName: string) => string | null;
        hasResidentGlyphDocument?: (documentId: string) => boolean;
        isSparseWorkingGlyphName?: (glyphName: string) => boolean;
    };
    documentId: string | undefined;
    changeLogEntries: ChangeLogEntry[];
    invalidateLayoutClosure: boolean;
    glyphRenamesLength: number;
    hasTopologyNonGlyphHint: boolean;
    origin?: CommittedChangeOrigin;
    nonGlyphChangeHints?: readonly string[];
}): boolean {
    const {
        bridge,
        documentId,
        changeLogEntries,
        invalidateLayoutClosure,
        glyphRenamesLength,
        hasTopologyNonGlyphHint,
        origin,
        nonGlyphChangeHints
    } = params;
    const hasUnloadedAddedComponentRefs = (): boolean => {
        const addedRefs =
            collectAddedComponentReferencesForSparseTopology(changeLogEntries);
        if (addedRefs === null) return true;
        const isSparse = bridge.hasSparseWorkingSet?.() === true;
        for (const ref of addedRefs) {
            if (isSparse) {
                const docId = bridge.glyphDocumentIdForName?.(ref);
                const resident =
                    typeof docId === 'string' &&
                    bridge.hasResidentGlyphDocument?.(docId) === true &&
                    bridge.isSparseWorkingGlyphName?.(ref) !== false;
                if (!resident) return true;
            } else if (!window.currentFontModel?.findGlyph?.(ref)) {
                return true;
            }
        }
        return false;
    };
    if (glyphRenamesLength > 0) return true;
    if (hasTopologyNonGlyphHint) {
        // PM-353 / PM-17: Local pure glyph-delete or glyph-add (+ glyphOrder)
        // with no unloaded component references cannot expand sparse
        // dependencies, so skip bumping sparseTopologyVersion (preventing a
        // phantom sparse-hydration storm). Remote deletes/adds, renames,
        // feature edits, and catalog/font-deps changes still bump.
        const isPureLocalGlyphAddOrDeleteAndOrder =
            origin === 'local' &&
            !invalidateLayoutClosure &&
            Array.isArray(nonGlyphChangeHints) &&
            nonGlyphChangeHints.length > 0 &&
            nonGlyphChangeHints.every(
                (h) => h === 'top-level:glyphOrder' || h === 'cache-neutral'
            ) &&
            changeLogEntries.length > 0 &&
            changeLogEntries.every((entry) => {
                if (entry.glyphRenames?.length) return false;
                const path = typeof entry.path === 'string' ? entry.path : '';
                if (!path || path === FONT_DEPS_ENTRY_PATH) return false;
                if (path === 'glyphOrder' || path.startsWith('glyphOrder.')) {
                    return true;
                }
                const segments = getPathSegments(path);
                return (
                    segments.length === 2 &&
                    segments[0] === 'glyphs' &&
                    (entry.op === 'remove' || entry.op === 'add')
                );
            });
        if (!isPureLocalGlyphAddOrDeleteAndOrder) return true;
        const hasGlyphAdd = changeLogEntries.some((entry) => {
            const path = typeof entry.path === 'string' ? entry.path : '';
            const segments = getPathSegments(path);
            return (
                segments.length === 2 &&
                segments[0] === 'glyphs' &&
                entry.op === 'add'
            );
        });
        if (hasGlyphAdd && hasUnloadedAddedComponentRefs()) return true;
    }
    if (!invalidateLayoutClosure) return false;
    if (typeof documentId !== 'string' || !documentId.startsWith('glyph:')) {
        return true;
    }
    return hasUnloadedAddedComponentRefs();
}

export function buildCascadingRecompositionOperations(
    bridge: PatchSyncEngine,
    operations: TransactionBufferedOperation[]
): TransactionBufferedOperation[] {
    const sourceTargets = collectCascadeTriggerSourceTargets(operations);
    if (!sourceTargets.length) return [];
    // Drawing-snapshot writes are the authoritative producer output. A bare
    // width/anchor property `set` for a (glyph, drawing) that also has a
    // drawing snapshot in the same transaction is a by-product of the producer's
    // own model mutation, not an independent cascade trigger — it must not
    // defeat the Rule 18 skip and cause a second recomposition pass.
    const snapshotCoveredDrawings = new Set<string>();
    for (const op of operations) {
        const applyPath = op.applyPath ?? op.path ?? [];
        if (
            op.applyMode === 'drawing-snapshot' &&
            applyPath.length === 4 &&
            applyPath[0] === 'glyphs' &&
            applyPath[2] === 'layers'
        ) {
            const touchKey = getDrawingTouchKey(
                String(applyPath[1]),
                String(applyPath[3])
            );
            if (touchKey) snapshotCoveredDrawings.add(touchKey);
        }
    }
    // Check if every cascade-triggering operation already carries complete
    // GUI replay targets. If so, the producer already recomposed and
    // included the downstream drawing snapshots — skip duplicate recomposition.
    const allOperationsComplete = operations.every((op) => {
        const applyPath = op.applyPath ?? op.path;
        const isDrawingSnapshot =
            op.applyMode === 'drawing-snapshot' &&
            applyPath.length === 4 &&
            applyPath[0] === 'glyphs' &&
            applyPath[2] === 'layers';
        if (
            !isDrawingSnapshot &&
            (isWidthPath(applyPath) || isAnchorPath(applyPath))
        ) {
            const glyphName = deriveGlyphName(applyPath);
            const drawingId = deriveDrawingId(applyPath);
            const touchKey = getDrawingTouchKey(glyphName, drawingId);
            if (touchKey && snapshotCoveredDrawings.has(touchKey)) return true;
        }
        // Only check operations that are cascade triggers
        if (
            !isWidthPath(applyPath) &&
            !isAnchorPath(applyPath) &&
            !(
                isDrawingSnapshot &&
                (drawingSnapshotTouchesCascade(op.applyOldValue) ||
                    drawingSnapshotTouchesCascade(op.applyNewValue))
            ) &&
            !(
                op.applyMode === 'glyph-snapshot' &&
                applyPath.length === 2 &&
                applyPath[0] === 'glyphs'
            )
        ) {
            // Non-cascade-triggering operations don't affect completeness
            return true;
        }
        return operationCarriesCompleteGuiReplayTargets(op);
    });
    if (allOperationsComplete) {
        if (!operationsIncludeSnapshotsForClaimedCascade(operations)) {
            // Fall through to finalizer recomposition — producer stamped
            // multi-target replay metadata without writing layer snapshots.
        } else return [];
    }
    // Use the shared recomposition closure. Infer edit kinds from the actual
    // buffered ops — never a universal outline+anchor+sidebearing+component
    // hammer — and only write cascade drawing snapshots for recomposeTargets.
    const fontModel = window.fontManager?.currentFont?.fontModel ?? null;
    if (!fontModel) return [];
    const activeDrawingId = sourceTargets[0]?.layerId ?? null;
    const sourceGlyphName = sourceTargets[0]?.glyphName ?? null;
    const editKinds = deriveEditKindsFromOperations(operations);
    if (editKinds.size === 0) {
        // Cascade triggers are path-shaped (width/anchors); default to the
        // kinds those paths imply when inference finds nothing else.
        if (operations.some((op) => isWidthPath(op.applyPath ?? op.path ?? [])))
            editKinds.add('sidebearing');
        if (
            operations.some((op) => isAnchorPath(op.applyPath ?? op.path ?? []))
        )
            editKinds.add('anchor');
    }
    if (editKinds.size === 0) return [];
    // Fast path: run cascading recomposition directly in Rust (`counterpunch-core`)
    // and emit granular Yjs ops (width / component transform / node / anchor)
    // instead of serializing and diffing full drawing-snapshot JSONs in JS.
    const docHandle =
        (fontModel as unknown as { _docHandle?: number })._docHandle ??
        getRustDocHandle(fontModel.toJSON?.());
    if (typeof docHandle === 'number' && docHandle > 0) {
        const seedNames = Array.from(
            new Set(
                sourceTargets
                    .map((t) => t.glyphName)
                    .filter(
                        (n): n is string =>
                            typeof n === 'string' && n.length > 0
                    )
            )
        );
        const uniqueLayerIds = new Set(
            sourceTargets
                .map((t) => t.layerId)
                .filter(
                    (id): id is string =>
                        typeof id === 'string' && id.length > 0
                )
        );
        const stationId =
            uniqueLayerIds.size === 1 && sourceGlyphName && activeDrawingId
                ? (fontModel
                      .findGlyph(sourceGlyphName)
                      ?.findDrawingById(activeDrawingId)
                      ?.getStation?.()?.id ?? undefined)
                : undefined;
        // PM-334: Skip re-running Rust cascade recomposition on targets that
        // `flushDeferredMetricsKeyRecomputes()` just recomposed at transaction
        // close.
        const flushedTargets =
            (
                fontModel as unknown as {
                    consumeLastFlushedMetricsKeyTargets?: () => Set<string> | null;
                }
            ).consumeLastFlushedMetricsKeyTargets?.() ?? null;
        const remainingSeedNames = flushedTargets
            ? seedNames.filter((name) => {
                  if (flushedTargets.has(`${name}\0*`)) return false;
                  if (
                      stationId &&
                      flushedTargets.has(`${name}\0${stationId}`)
                  ) {
                      return false;
                  }
                  return true;
              })
            : seedNames;
        if (remainingSeedNames.length === 0) return [];
        const rustRes = runRustRecomposeCascadeWithDiff(
            docHandle,
            remainingSeedNames,
            stationId,
            0
        );
        if (rustRes) {
            for (const name of rustRes.mutated) {
                const g = fontModel.findGlyph(name);
                if (g) {
                    for (const d of g.drawings || []) d.invalidateLayoutCache();
                }
            }
            const derived: TransactionBufferedOperation[] = [];
            for (const diff of rustRes.diffs) {
                const gName = (diff as { glyphName?: string }).glyphName;
                const dId = (diff as { layerId?: string }).layerId;
                if (!gName || !dId) continue;
                const basePath: (string | number)[] = [
                    'glyphs',
                    gName,
                    'layers',
                    dId
                ];
                const replay = [{ glyphName: gName, layerId: dId }];
                if (diff.oldWidth !== null && diff.newWidth !== null) {
                    derived.push({
                        op: 'set',
                        path: [...basePath, 'width'],
                        oldValue: diff.oldWidth,
                        newValue: diff.newWidth,
                        workerReplayTargets: replay,
                        originatingGlyphName: sourceGlyphName ?? undefined,
                        originatingLayerId: activeDrawingId ?? undefined
                    });
                }
                if (
                    diff.oldOffset !== undefined &&
                    diff.oldOffset !== null &&
                    diff.newOffset !== undefined &&
                    diff.newOffset !== null
                ) {
                    derived.push({
                        op: 'set',
                        path: [...basePath, 'offset'],
                        oldValue: diff.oldOffset,
                        newValue: diff.newOffset,
                        workerReplayTargets: replay,
                        originatingGlyphName: sourceGlyphName ?? undefined,
                        originatingLayerId: activeDrawingId ?? undefined
                    });
                }
                for (const [shapeIdx, oldT, newT] of diff.compDiffs) {
                    derived.push({
                        op: 'set',
                        path: [...basePath, 'shapes', shapeIdx, 'transform'],
                        oldValue: oldT,
                        newValue: newT,
                        workerReplayTargets: replay,
                        originatingGlyphName: sourceGlyphName ?? undefined,
                        originatingLayerId: activeDrawingId ?? undefined
                    });
                }
                for (const [nodeId, oldXY, newXY] of diff.nodeDiffs) {
                    derived.push({
                        op: 'set',
                        path: [...basePath, 'nodePositionsById', nodeId],
                        oldValue: oldXY,
                        newValue: newXY,
                        workerReplayTargets: replay,
                        originatingGlyphName: sourceGlyphName ?? undefined,
                        originatingLayerId: activeDrawingId ?? undefined
                    });
                }
                for (const [
                    anchorIdx,
                    oldX,
                    oldY,
                    newX,
                    newY
                ] of diff.anchorDiffs) {
                    if (oldX !== newX) {
                        derived.push({
                            op: 'set',
                            path: [...basePath, 'anchors', anchorIdx, 'x'],
                            oldValue: oldX,
                            newValue: newX,
                            workerReplayTargets: replay,
                            originatingGlyphName: sourceGlyphName ?? undefined,
                            originatingLayerId: activeDrawingId ?? undefined
                        });
                    }
                    if (oldY !== newY) {
                        derived.push({
                            op: 'set',
                            path: [...basePath, 'anchors', anchorIdx, 'y'],
                            oldValue: oldY,
                            newValue: newY,
                            workerReplayTargets: replay,
                            originatingGlyphName: sourceGlyphName ?? undefined,
                            originatingLayerId: activeDrawingId ?? undefined
                        });
                    }
                }
            }
            return derived;
        }
    }
    return [];
}

/**
 * Infer the original edit type from committed change log entries,
 * so every window can use the matching compilation fast path
 * (anchor-only / outline-only) instead of always falling back to
 * a full compile after the Yjs commit lands.
 */
function readStampForOrigin(
    entries: ChangeLogEntry[],
    origin: CommittedChangeOrigin
): {
    editType: CommittedCompileEditType;
    changeSource: string;
} {
    const fallback =
        origin === 'remote' ? 'remote-change' : 'change-bridge-local';
    const stamp = readCommittedCompileStamp(entries, fallback);
    if (stamp.unstamped && entries.length > 0) {
        console.warn(
            'Committed packet has no compileChangeSource; compiling full',
            { origin, paths: entries.map((entry) => entry.path).slice(0, 4) }
        );
    }
    if (stamp.unknownStamp) {
        console.warn(
            'Committed packet has an unknown compileEditType; compiling full',
            { origin, changeSource: stamp.changeSource }
        );
    }
    const touchesFeatures = entries.some((entry) => {
        const path = entry.path ?? '';
        return path === 'features' || path.startsWith('features.');
    });
    if (touchesFeatures)
        return { editType: null, changeSource: 'feature-code' };
    const editType = packetMixesKerningAndGlyphEdits(entries)
        ? null
        : stamp.editType;
    return { editType, changeSource: stamp.changeSource };
}

/**
 * Collect all workerReplayTargets from remote change log entries,
 * so the linked window can do incremental drawing updates to its
 * WASM worker cache instead of a full JSON resync.
 */
function collectReplayTargetsFromEntries(
    entries: ChangeLogEntry[]
): WorkerReplayTarget[] {
    const targets: WorkerReplayTarget[] = [];
    for (const entry of entries) {
        if (entry.workerReplayTargets?.length) {
            targets.push(...entry.workerReplayTargets);
            const glyphName = deriveGlyphNameFromPath(entry.path);
            const drawingId = deriveDrawingIdFromPath(entry.path);
            if (glyphName && drawingId)
                targets.push({ glyphName, layerId: drawingId });
        }
    }
    return normalizeWorkerReplayTargets(targets);
}

function getEntryWidth(
    value: unknown,
    allowScalarWidth: boolean = false
): number | null {
    if (allowScalarWidth && typeof value === 'number' && Number.isFinite(value))
        return value;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const width = Number((value as Record<string, unknown>).width);
        return Number.isFinite(width) ? width : null;
    }
    return null;
}

export function collectLiveAdvanceDeltas(
    entries: ChangeLogEntry[],
    visibleDrawingId?: string | null,
    visibleGlyphName?: string | null
): Record<string, number> {
    if (!visibleDrawingId || !visibleGlyphName) return {};
    const fontModel = window.fontManager?.currentFont?.fontModel;
    const findGlyph =
        fontModel && typeof fontModel.findGlyph === 'function'
            ? fontModel.findGlyph.bind(fontModel)
            : null;
    const visibleDrawing = findGlyph
        ?.call(null, visibleGlyphName)
        ?.findDrawingById(visibleDrawingId);
    const deltas: Record<string, number> = {};
    for (const outerEntry of entries) {
        for (const entry of flattenCommittedSemanticEntries([outerEntry])) {
            const path = entry.path;
            if (!path) continue;
            const pathSegments = getPathSegments(path);
            const glyphName = deriveGlyphName(pathSegments);
            if (!glyphName) continue;
            const targetDrawingId =
                glyphName === visibleGlyphName
                    ? visibleDrawingId
                    : visibleDrawing?.getMatchingDrawingOnGlyph?.(glyphName)
                          ?.id ||
                      findGlyph
                          ?.call(null, glyphName)
                          ?.findDrawingById(visibleDrawingId)?.id;
            if (
                !targetDrawingId ||
                deriveDrawingId(pathSegments) !== targetDrawingId
            )
                continue;
            const oldValue = unpackReplayValue(
                entry.replayOldValue ?? entry.oldValue
            );
            const newValue = unpackReplayValue(
                entry.replayNewValue ?? entry.newValue
            );
            const isUndo =
                (entry.historyAction ?? outerEntry.historyAction) === 'undo';
            const allowScalarWidth = isWidthPath(pathSegments);
            const previousWidth = getEntryWidth(
                isUndo ? newValue : oldValue,
                allowScalarWidth
            );
            const nextWidth = getEntryWidth(
                isUndo ? oldValue : newValue,
                allowScalarWidth
            );
            if (
                previousWidth === null ||
                nextWidth === null ||
                Math.abs(nextWidth - previousWidth) <= 0.01
            )
                continue;
            deltas[glyphName] =
                (deltas[glyphName] ?? 0) + nextWidth - previousWidth;
        }
    }
    return deltas;
}

function refreshLiveTextRunAdvances(
    glyphAdvanceDeltas: Record<string, number>,
    options?: {
        compensatePanX?: boolean;
    }
): void {
    const gc = window.glyphCanvas;
    const textRunEditor = gc?.textRunEditor;
    if (!textRunEditor) return;
    const glyphAdvances: Record<string, number> = {};
    for (const [glyphName, advanceDelta] of Object.entries(
        glyphAdvanceDeltas
    )) {
        if (!Number.isFinite(advanceDelta) || Math.abs(advanceDelta) <= 0.01)
            continue;
        const previousAdvance =
            textRunEditor.intrinsicGlyphAdvances?.get(glyphName);
        if (
            typeof previousAdvance !== 'number' ||
            !Number.isFinite(previousAdvance)
        )
            continue;
        glyphAdvances[glyphName] = previousAdvance + advanceDelta;
    }
    if (Object.keys(glyphAdvances).length === 0) return;
    // Snapshot the preceding-advance delta BEFORE refreshing so we can
    // compensate panX for cascade-width changes in glyphs that precede
    // the active glyph in the buffer (e.g. 'a'/'n' reverted on undo of 'l').
    let precedingDelta = 0;
    if (options?.compensatePanX) {
        precedingDelta =
            textRunEditor.computePrecedingAdvanceDelta?.(glyphAdvances) ?? 0;
    }
    recordLiveTextDiagnostic('bridge.advance-refresh', textRunEditor, {
        glyphAdvanceDeltas: { ...glyphAdvanceDeltas },
        glyphAdvances: { ...glyphAdvances },
        precedingDelta,
        compensatePanX: options?.compensatePanX === true
    });
    textRunEditor.refreshGlyphAdvanceDeltasLive(glyphAdvanceDeltas, {
        render: false
    });
    if (options?.compensatePanX && Math.abs(precedingDelta) > 0.01) {
        const vm = gc?.viewportManager;
        if (vm) vm.panX -= precedingDelta * vm.scale;
    }
}

function unwrapAuthoringGlyphName(
    name: string | null | undefined
): string | null {
    if (!name || name === 'undefined') return null;
    return parseFeatureVariationGlyphName(name)?.baseName ?? name;
}

function getActiveEditedGlyphName(): string | null {
    const gc = window.glyphCanvas;
    const stackGlyphName = gc?.outlineEditor?.active
        ? gc.outlineEditor.parseGlyphStack()?.slice(-1)[0]?.glyphName
        : null;
    const currentGlyphName = gc?.getCurrentGlyphName?.();
    if (stackGlyphName) return unwrapAuthoringGlyphName(stackGlyphName);
    if (currentGlyphName && currentGlyphName !== 'undefined')
        return unwrapAuthoringGlyphName(currentGlyphName);
    return unwrapAuthoringGlyphName(stackGlyphName);
}

/**
 * Wait for the already-forwarded authoritative worker Yjs update to settle.
 * Does not encode or submit whole-drawing repair traffic — the bridge packet is
 * the only steady-state worker mutation (COMPILATION_EDIT_POLICY §19).
 */
async function refreshRustWorkerCache(): Promise<void> {
    if (!window.fontManager?.currentFont || !fontCompilation?.isInitialized)
        return;
    // A failed worker sync is an error, not something a later compile
    // papers over.
    await fontCompilation.awaitWorkerDocumentSync();
    await awaitWorkerCacheUpdateOrReport(
        window.fontManager.awaitWorkerCacheUpdate?.bind(window.fontManager)
    );
}

export async function syncRustCacheAndRefreshCanvas(
    rootGlyphName?: string,
    editedGlyphName?: string,
    options?: {
        skipDeferredCanvasRepaint?: boolean;
        workerReplayTargets?: WorkerReplayTarget[];
        allowSelectedDrawingFallback?: boolean;
    }
): Promise<void> {
    const gc = window.glyphCanvas;
    const oe = gc?.outlineEditor;
    const parsedStack = oe?.parseGlyphStack?.() || [];
    const refreshRootGlyphName =
        unwrapAuthoringGlyphName(rootGlyphName ?? parsedStack[0]?.glyphName) ??
        undefined;
    await refreshRustWorkerCache();
    await refreshCanvasFromCommittedModelSync(
        refreshRootGlyphName,
        editedGlyphName,
        options
    );
}

async function refreshCanvasFromCommittedModelSync(
    rootGlyphName?: string,
    editedGlyphName?: string,
    options?: {
        skipDeferredCanvasRepaint?: boolean;
        skipLayerDataFetch?: boolean;
        preferExactDrawingDataRefresh?: boolean;
        workerReplayTargets?: WorkerReplayTarget[];
        liveAdvanceDeltas?: Record<string, number>;
        beforeWorkerFetch?: () => Promise<void>;
        renderGenerationBeforeCompile?: number | null;
    }
): Promise<void> {
    const gc = window.glyphCanvas;
    const oe = gc?.outlineEditor;
    const parsedStack = oe?.parseGlyphStack?.() || [];
    const refreshRootGlyphName =
        unwrapAuthoringGlyphName(rootGlyphName ?? parsedStack[0]?.glyphName) ??
        undefined;
    let selectedDrawingId = oe?.selectedDrawingId ?? undefined;
    if (gc) {
        // If an interactive edit (pointer drag, in-flight drag commit, or
        // pending/committing keyboard preview) is active, loading drawing data
        // from the model would reset layerData to the pre-edit state,
        // corrupting the baseline and producing wrong undo history. Defer the
        // refresh until the interactive edit finishes.
        const deferIfInteractiveEditActive = (): boolean => {
            if (!isOutlineEditorInteractiveEditActive(oe)) return false;
            if (oe?.draggingSomething || oe?.isDragCommitInFlight) {
                oe.pendingRemoteRefreshAfterDrag = true;
            } else {
                oe?._markRefreshAfterPreviewCommit?.();
            }
            return true;
        };
        if (deferIfInteractiveEditActive()) return;
        const reconcileResult = oe?.reconcileSelectionAfterModelSync?.({
            skipRender: true
        });
        const selectionReconciled =
            (typeof reconcileResult === 'boolean'
                ? reconcileResult
                : await reconcileResult) === true;
        if (deferIfInteractiveEditActive()) return;
        selectedDrawingId = oe?.selectedDrawingId ?? undefined;
        let didRefreshDrawingData = selectionReconciled;
        const refreshOutlineEditor = async () => {
            if (deferIfInteractiveEditActive()) return;
            const shouldInterpolateActiveGlyph =
                gc.outlineEditor?.active && !selectedDrawingId;
            if (shouldInterpolateActiveGlyph) {
                await options?.beforeWorkerFetch?.();
                if (deferIfInteractiveEditActive()) return;
                await gc.outlineEditor?.interpolateCurrentGlyph(true);
                didRefreshDrawingData = true;
                return;
            }
            const refreshedExactDrawingData =
                !options?.skipLayerDataFetch &&
                !selectionReconciled &&
                options?.preferExactDrawingDataRefresh === true &&
                gc.outlineEditor?.canRefreshSelectedDrawingFromModelExactly?.() ===
                    true &&
                gc.outlineEditor?.refreshSelectedDrawingFromModel?.() === true;
            if (refreshedExactDrawingData) {
                didRefreshDrawingData = true;
            }
            if (
                !refreshedExactDrawingData &&
                (!options?.skipLayerDataFetch || selectionReconciled) &&
                typeof gc.outlineEditor?.fetchDrawingData === 'function'
            ) {
                await options?.beforeWorkerFetch?.();
                if (deferIfInteractiveEditActive()) return;
                await gc.outlineEditor.fetchDrawingData(
                    true,
                    refreshRootGlyphName
                );
                didRefreshDrawingData = true;
            }
            refreshLiveTextRunAdvances(options?.liveAdvanceDeltas || {});
        };
        if (gc.outlineEditor?.runDeterministicRefresh) {
            await gc.outlineEditor.runDeterministicRefresh(
                refreshOutlineEditor
            );
        } else await refreshOutlineEditor();
        const compiledPaintedBeforeDrawingRefresh =
            options?.skipDeferredCanvasRepaint === true &&
            didRefreshDrawingData &&
            typeof options?.renderGenerationBeforeCompile === 'number' &&
            typeof gc.renderGeneration === 'number' &&
            gc.renderGeneration > options.renderGenerationBeforeCompile;
        if (
            !options?.skipDeferredCanvasRepaint ||
            compiledPaintedBeforeDrawingRefresh
        ) {
            if (typeof gc.requestRepaintAfterCompile === 'function')
                gc.requestRepaintAfterCompile();
            else if (typeof gc.render === 'function') gc.render();
        }
        oe?.syncEditToolAvailability?.();
    }
}

/**
 * Compile with the worker’s preview overlay, for drawings this window shows
 * ahead of its documents (a linked window’s live preview, a collaborator’s
 * cascade).
 */
function requestPreviewOverlayCompile(compile: {
    changeSource: string;
    editType: string | null;
}): void {
    if (
        fontCompilation?.isInitialized &&
        !fontCompilation.hasWorkerCacheDocument?.()
    )
        return;
    const fm = window.fontManager;
    const currentFont = fm?.currentFont;
    if (!fm || !currentFont) return;
    // The editing window patches advances live during a sidebearing drag and
    // compiles outlines only. This window has no such patch, so it compiles
    // the way anchor previews do: the font includes layout and the text
    // reshapes to the new widths.
    const editType = (
        compile.editType === 'sidebearing' ? 'anchor' : compile.editType
    ) as typeof fm.lastEditType;
    fm.setEditingCompileContext(compile.changeSource, editType);
    currentFont.requestRecompileWithoutDataChange({
        compileContext: {
            changeSource: compile.changeSource,
            editType,
            dataFreshnessMode: 'live-drag-worker-preview'
        }
    });
    window.autoCompileManager?.checkAndSchedule?.();
    if (
        fm.lastChangeSource === compile.changeSource &&
        fm.lastEditType === editType
    )
        fm.clearEditingCompileContext();
}

function isBusyWithOwnEdit(): boolean {
    return isOutlineEditorInteractiveEditActive(
        window.glyphCanvas?.outlineEditor
    );
}

function cascadeTargetKey(target: CascadeDrawingTarget): string {
    return `${target.glyphName}\u0000${target.layerId}`;
}

/**
 * Recompose what a collaborator’s edit changes in other glyphs, the way the
 * sender did, in this window’s model and without recording. Returns the
 * resident drawings whose data changed: those now run ahead of the documents.
 */
function isGlyphResidentInBridge(
    bridge: PatchSyncEngine,
    glyphName: string
): boolean {
    const documentId = bridge.glyphDocumentIdForName(glyphName);
    return !!documentId && bridge.hasResidentGlyphDocument(documentId);
}

function collectDependentGlyphNames(
    fontModel:
        | {
              collectComponentDependentGlyphs?: (
                  names: Set<string>
              ) => string[];
              collectMetricsKeyDependentGlyphs?: (
                  names: Set<string>
              ) => string[];
          }
        | null
        | undefined,
    seeds: Set<string>
): Set<string> {
    return new Set<string>([
        ...(fontModel?.collectComponentDependentGlyphs?.(seeds) ?? []),
        ...(fontModel?.collectMetricsKeyDependentGlyphs?.(seeds) ?? [])
    ]);
}

export function recomposeCollaboratorCascade(
    bridge: PatchSyncEngine,
    sources: CascadeSource[]
): CascadeDrawingTarget[] {
    const fontModel = window.fontManager?.currentFont?.fontModel as any;
    if (!fontModel || !sources.length) return [];
    const sourceKeys = new Set(sources.map(cascadeTargetKey));
    const sourceGlyphNames = new Set(sources.map((s) => s.glyphName));
    // What the cascade may change, as it is now.
    const candidates = collectDependentGlyphNames(fontModel, sourceGlyphNames);
    // PM-299: Zero-clone, coordinate-exact streaming dual FNV-1a digest over
    // the drawing's mutable fields (width, shapes/transforms/nodes, anchors,
    // guides, format_specific). Avoids `cloneJsonValue(drawing.toJSON())` deep
    // clones while catching coordinate/transform shifts that topology-only
    // fingerprints miss.
    const hashCascadeDrawing = (drawing: unknown): string => {
        let h1 = 0x811c9dc5;
        let h2 = 0x9e3779b9;
        const mix = (s: string): void => {
            for (let i = 0; i < s.length; i++) {
                const c = s.charCodeAt(i);
                h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
                h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
            }
            h1 = Math.imul(h1 ^ 0x1f, 0x01000193) >>> 0;
            h2 = Math.imul(h2 ^ 0x1f, 0x85ebca6b) >>> 0;
        };
        const visit = (v: unknown, depth: number): void => {
            if (depth > 8) return;
            if (v === null) {
                mix('N');
                return;
            }
            const t = typeof v;
            if (t === 'undefined') {
                mix('U');
                return;
            }
            if (t === 'number') {
                mix(`#${Object.is(v, -0) ? '0' : String(v)}`);
                return;
            }
            if (t === 'boolean') {
                mix(v ? 'T' : 'F');
                return;
            }
            if (t === 'string') {
                mix(`S:${v}`);
                return;
            }
            if (Array.isArray(v)) {
                mix(`[${v.length}`);
                for (let i = 0; i < v.length; i++) visit(v[i], depth + 1);
                mix(']');
                return;
            }
            if (t === 'object') {
                const obj = v as Record<string, unknown>;
                const keys = Object.keys(obj).sort();
                mix(`{${keys.length}`);
                for (let i = 0; i < keys.length; i++) {
                    const k = keys[i];
                    if (k === '_parent' || k === '_font') continue;
                    mix(k);
                    visit(obj[k], depth + 1);
                }
                mix('}');
            }
        };
        const d = drawing as Record<string, unknown> | null | undefined;
        if (!d || typeof d !== 'object') return 'null';
        const hasDirectData =
            (d as { data?: Record<string, unknown> }).data &&
            typeof (d as { data?: Record<string, unknown> }).data === 'object';
        const hasDirectFields =
            d.width !== undefined ||
            d.shapes !== undefined ||
            d.anchors !== undefined ||
            d.guides !== undefined ||
            d.format_specific !== undefined;
        const raw = hasDirectData
            ? (d as { data: Record<string, unknown> }).data
            : hasDirectFields
              ? d
              : typeof (d as { toJSON?: () => unknown }).toJSON === 'function'
                ? ((d as { toJSON: () => Record<string, unknown> }).toJSON() ??
                  d)
                : d;
        visit(raw.width ?? d.width, 0);
        visit(raw.shapes ?? d.shapes, 0);
        visit(raw.anchors ?? d.anchors, 0);
        visit(raw.guides ?? d.guides, 0);
        visit(raw.format_specific ?? d.format_specific, 0);
        return `${h1.toString(16)}:${h2.toString(16)}`;
    };
    const beforeDigests = new Map<
        string,
        { target: CascadeDrawingTarget; digest: string }
    >();
    for (const glyphName of candidates) {
        if (
            sourceGlyphNames.has(glyphName) ||
            !isGlyphResidentInBridge(bridge, glyphName)
        )
            continue;
        for (const drawing of fontModel.findGlyph?.(glyphName)?.drawings ??
            []) {
            const drawingId = (drawing as { id?: string })?.id;
            if (!drawingId) continue;
            const target: CascadeDrawingTarget = {
                glyphName,
                layerId: drawingId
            };
            beforeDigests.set(cascadeTargetKey(target), {
                target,
                digest: hashCascadeDrawing(drawing)
            });
        }
    }
    const tracing = isCollabTraceOn();
    const sourceDrawingsBefore = tracing
        ? sourceDrawingFingerprints(fontModel, sourceGlyphNames)
        : null;
    const recomposed = new Map<string, CascadeDrawingTarget>();
    for (const source of sources) {
        const closure = computeDrawingRecompositionClosure({
            sourceTargets: [
                { glyphName: source.glyphName, layerId: source.layerId }
            ],
            editKinds: source.editKinds,
            scope: 'all',
            fontModel,
            activeDrawingId: source.layerId,
            sourceGlyphName: source.glyphName,
            suppressor: bridge,
            // The collaborator’s drawings arrived from the documents and are
            // the authority. Recomposing them from this window’s other
            // glyphs, which may not have arrived yet, would put back older
            // data that nothing reverts.
            preserveGlyphNames: sourceGlyphNames
        });
        for (const target of closure.recomposeTargets) {
            const key = cascadeTargetKey(target);
            if (
                !sourceKeys.has(key) &&
                !sourceGlyphNames.has(target.glyphName)
            ) {
                recomposed.set(key, {
                    glyphName: target.glyphName,
                    layerId: target.layerId
                });
            }
        }
    }
    // CT-147: `rebuildAutomaticCompositesForGlyphs` / `recomputeMetricsKeys`
    // can rebuild other stations of a dependent glyph (e.g. `a_o/M1` while
    // previewing `a/M2`) using stale sibling components before those siblings
    // catch up, without including those off-station drawings in
    // `closure.recomposeTargets`. Revert any such untracked mutation back to
    // the Y.Doc immediately so it can never strand as permanent model drift.
    const strayMutated: CascadeDrawingTarget[] = [];
    for (const [key, entry] of beforeDigests) {
        if (recomposed.has(key)) continue;
        const afterDrawing = fontModel
            .findGlyph?.(entry.target.glyphName)
            ?.findDrawingById?.(entry.target.layerId);
        if (hashCascadeDrawing(afterDrawing) !== entry.digest) {
            strayMutated.push(entry.target);
        }
    }
    if (strayMutated.length) {
        bridge.revertLivePreviewDrawings?.(strayMutated);
    }
    const changed = [...recomposed.values()].filter((target) => {
        if (!isGlyphResidentInBridge(bridge, target.glyphName)) return false;
        const key = cascadeTargetKey(target);
        const afterDrawing = fontModel
            .findGlyph?.(target.glyphName)
            ?.findDrawingById?.(target.layerId);
        // A drawing the snapshot missed is kept: better a preview that
        // reverts to the documents than a change nobody tracks.
        const beforeEntry = beforeDigests.get(key);
        if (!beforeEntry) return true;
        return beforeEntry.digest !== hashCascadeDrawing(afterDrawing);
    });
    if (sourceDrawingsBefore) {
        // A source drawing that changed here was rewritten from this
        // window's other glyphs: the documents no longer back it.
        const sourceDrawingsAfter = sourceDrawingFingerprints(
            fontModel,
            sourceGlyphNames
        );
        recordCollabTrace(
            'cascade-recompose',
            [...sourceGlyphNames, ...changed.map((t) => t.glyphName)],
            {
                sources: sources.map(
                    (source) =>
                        `${source.glyphName}/${source.layerId} [${[...source.editKinds].join(',')}]`
                ),
                sourcesRewritten: Object.fromEntries(
                    [...sourceDrawingsAfter]
                        .filter(
                            ([key, after]) =>
                                sourceDrawingsBefore.get(key) !== after
                        )
                        .map(([key, after]) => [
                            key,
                            `${sourceDrawingsBefore.get(key)} -> ${after}`
                        ])
                ),
                previewed: Object.fromEntries(
                    changed.map((target) => [
                        `${target.glyphName}/${target.layerId}`,
                        drawingFingerprint(
                            fontModel
                                .findGlyph?.(target.glyphName)
                                ?.findDrawingById?.(target.layerId)
                        )
                    ])
                )
            }
        );
    }
    return changed;
}

/**
 * Put these previewed drawings back to their documents, then run the cascade
 * of `sources` (the collaborator's edits that recomposed them) again from
 * the current base. Returns the drawings to write: the targets whose
 * recomposed data differs from their documents, and what the cascade
 * rebuilt on top of them, so a composite is never stored on an older version
 * of its component. Other drawings the cascade changes are put back to their
 * documents, except previews in `stillPending`, which stay previews.
 */
export function recomposeForSettle(
    bridge: PatchSyncEngine,
    targets: CascadeDrawingTarget[],
    sources: CascadeSource[],
    stillPending: CascadeDrawingTarget[] = []
): CascadeDrawingTarget[] {
    bridge.revertLivePreviewDrawings(targets);
    if (!targets.length || !sources.length) return [];
    // A cascade that cannot be recomposed is an error; it is not settled
    // by leaving the drawings as they were.
    const changed = recomposeCollaboratorCascade(bridge, sources);
    const targetKeys = new Set(targets.map(cascadeTargetKey));
    const pendingKeys = new Set(stillPending.map(cascadeTargetKey));
    const writtenTargets = changed.filter((target) =>
        targetKeys.has(cascadeTargetKey(target))
    );
    const fontModel = window.fontManager?.currentFont?.fontModel as any;
    const writtenGlyphNames = new Set(writtenTargets.map((t) => t.glyphName));
    const builtOnWritten = collectDependentGlyphNames(
        fontModel,
        writtenGlyphNames
    );
    const write: CascadeDrawingTarget[] = [];
    const putBack: CascadeDrawingTarget[] = [];
    for (const target of changed) {
        const key = cascadeTargetKey(target);
        if (targetKeys.has(key) || builtOnWritten.has(target.glyphName))
            write.push(target);
        else if (!pendingKeys.has(key)) putBack.push(target);
    }
    if (putBack.length) bridge.revertLivePreviewDrawings(putBack);
    return write;
}

/**
 * Recompose the automatically aligned drawings and metrics-keyed drawings
 * among these glyphs, and those built on them, from their components and
 * referenced glyphs as the model holds them now, components first, the way
 * the editor recomposes them. Returns the drawings whose recomposed data
 * differs from their documents; the model shows that data, the others are
 * put back to their documents. Previews in `stillPending`, and drawings
 * built on one, are left alone.
 */
export function recomposeStaleComposites(
    bridge: PatchSyncEngine,
    glyphNames: string[],
    stillPending: CascadeDrawingTarget[] = []
): CascadeDrawingTarget[] {
    const fontModel = window.fontManager?.currentFont?.fontModel as any;
    if (!fontModel || !glyphNames.length) return [];
    // Held here. A document can never wait for updates it did not
    // receive: the integrity gate refuses such an update and marks the
    // document broken instead of applying part of it.
    const references = (drawing: any): string[] =>
        ((drawing?.components ?? []) as Array<{ reference?: unknown }>)
            .map((component) => component?.reference)
            .filter(
                (reference): reference is string =>
                    typeof reference === 'string'
            );
    // CT-143: A glyph whose collaborator revision catch-up is still in flight
    // is not ready to serve as a composite/metrics source or target.
    const isGlyphReadyForRecompose = (glyphName: string): boolean =>
        isGlyphResidentInBridge(bridge, glyphName) &&
        bridge?.hasPendingCollaboratorGlyphRevisionOrCatchUp?.(glyphName) !==
            true;
    // Single memoized DFS computing both component-nesting depth (components
    // before composites) and transitive residency closure.
    const graphInfo = new Map<
        string,
        { depth: number; allResident: boolean }
    >();
    const inspectInner = (
        glyphName: string,
        seen: Set<string>
    ): { depth: number; allResident: boolean; cyclic: boolean } => {
        const known = graphInfo.get(glyphName);
        if (known !== undefined) return { ...known, cyclic: false };
        if (seen.has(glyphName))
            return { depth: 0, allResident: true, cyclic: true };
        seen.add(glyphName);
        let depth = 0;
        let allResident = isGlyphReadyForRecompose(glyphName);
        let cyclic = false;
        for (const drawing of fontModel.findGlyph?.(glyphName)?.drawings ??
            []) {
            for (const reference of references(drawing)) {
                const sub = inspectInner(reference, seen);
                depth = Math.max(depth, sub.depth + 1);
                if (!sub.allResident) allResident = false;
                if (sub.cyclic) cyclic = true;
            }
        }
        seen.delete(glyphName);
        if (!cyclic) graphInfo.set(glyphName, { depth, allResident });
        return { depth, allResident, cyclic };
    };
    const skippedKeys = new Set(stillPending.map(cascadeTargetKey));
    const rebuilt: CascadeDrawingTarget[] = [];
    const rebuiltKeys = new Set<string>();
    const addRebuiltTarget = (target: CascadeDrawingTarget): void => {
        if (!target.layerId) return;
        const key = cascadeTargetKey(target);
        if (skippedKeys.has(key) || rebuiltKeys.has(key)) return;
        rebuiltKeys.add(key);
        rebuilt.push(target);
    };
    const sourceDataCache = new WeakMap<object, unknown>();
    const repairAutomaticComposites = (
        seedGlyphNames: Iterable<string>
    ): Set<string> => {
        const mutatedGlyphs = new Set<string>();
        const names = new Set(seedGlyphNames);
        if (names.size === 0) return mutatedGlyphs;
        for (const dependent of fontModel.collectComponentDependentGlyphs?.(
            names
        ) ?? [])
            names.add(dependent);
        const candidateInfos: Array<{ glyphName: string; depth: number }> = [];
        for (const glyphName of names) {
            const info = inspectInner(glyphName, new Set<string>());
            if (info.allResident && info.depth > 0)
                candidateInfos.push({ glyphName, depth: info.depth });
        }
        candidateInfos.sort((left, right) => left.depth - right.depth);
        for (const { glyphName } of candidateInfos) {
            for (const drawing of fontModel.findGlyph?.(glyphName)?.drawings ??
                []) {
                const target = {
                    glyphName,
                    layerId: String(drawing?.id ?? '')
                };
                if (!target.layerId) continue;
                const key = cascadeTargetKey(target);
                if (skippedKeys.has(key)) continue;
                // Each component drawing as composition resolves it: by
                // location, else the glyph's first drawing.
                const componentDrawings = references(drawing).map(
                    (reference) => ({
                        reference,
                        drawing:
                            drawing.getMatchingDrawingOnGlyph?.(reference) ??
                            fontModel.findGlyph?.(reference)?.drawings?.[0]
                    })
                );
                // Not from a component the model only previews (directly or
                // transitively): once that settles, its stored change brings this
                // composite back here.
                if (
                    componentDrawings.some(
                        ({ reference, drawing: componentDrawing }) =>
                            !componentDrawing ||
                            skippedKeys.has(
                                cascadeTargetKey({
                                    glyphName: reference,
                                    layerId: String(componentDrawing.id ?? '')
                                })
                            )
                    )
                ) {
                    skippedKeys.add(key);
                    continue;
                }
                if (!drawing.isAutomaticAlignedDrawing?.()) continue;
                let mutated = false;
                withSuppressedModelRecording(() => {
                    drawing.invalidateContentCaches?.();
                    drawing.invalidateLayoutCache?.();
                    mutated =
                        drawing.rebuildAutomaticComposition?.(
                            sourceDataCache
                        ) === true;
                });
                if (mutated) {
                    const cacheKey =
                        drawing.getAutomaticCompositionSourceCacheKey?.();
                    if (cacheKey && typeof cacheKey === 'object')
                        sourceDataCache.delete(cacheKey);
                    addRebuiltTarget(target);
                    mutatedGlyphs.add(glyphName);
                }
            }
        }
        return mutatedGlyphs;
    };
    const pendingGlyphNames = new Set(
        stillPending.map((target) => target.glyphName)
    );
    const repairMetricsKeys = (
        seedGlyphNames: Iterable<string>
    ): Set<string> => {
        if (typeof fontModel.recomputeMetricsKeys !== 'function')
            return new Set<string>();
        const metricsSeeds = new Set<string>(seedGlyphNames);
        if (metricsSeeds.size === 0) return new Set<string>();
        const metricsCandidates = new Set<string>([
            ...metricsSeeds,
            ...(fontModel.collectMetricsKeyDependentGlyphs?.(metricsSeeds) ??
                [])
        ]);
        const eligibleMetricsGlyphs = new Set<string>();
        for (const glyphName of metricsCandidates) {
            if (
                !isGlyphReadyForRecompose(glyphName) ||
                pendingGlyphNames.has(glyphName)
            )
                continue;
            const prerequisites =
                fontModel.collectMetricsKeyPrerequisiteGlyphs?.(
                    new Set([glyphName])
                ) ?? [];
            let allPrerequisitesReady = true;
            for (const prereq of prerequisites) {
                if (
                    !isGlyphReadyForRecompose(prereq) ||
                    pendingGlyphNames.has(prereq)
                ) {
                    allPrerequisitesReady = false;
                    break;
                }
            }
            if (allPrerequisitesReady) eligibleMetricsGlyphs.add(glyphName);
        }
        if (eligibleMetricsGlyphs.size === 0) return new Set<string>();
        const allowedMetricsGlyphs = new Set<string>(eligibleMetricsGlyphs);
        for (const seedGlyphName of metricsSeeds) {
            if (isGlyphResidentInBridge(bridge, seedGlyphName))
                allowedMetricsGlyphs.add(seedGlyphName);
        }
        const preserveMetricsGlyphs = new Set<string>();
        for (const glyphName of allowedMetricsGlyphs) {
            if (!eligibleMetricsGlyphs.has(glyphName))
                preserveMetricsGlyphs.add(glyphName);
        }
        let recomputedMetricsGlyphs = new Set<string>();
        withSuppressedModelRecording(() => {
            recomputedMetricsGlyphs =
                fontModel.recomputeMetricsKeys(metricsSeeds, {
                    allowedGlyphNames: allowedMetricsGlyphs,
                    preserveGlyphNames: preserveMetricsGlyphs,
                    skipAutomaticCompositeRebuild: true,
                    skipInitialAutomaticCompositeRebuild: true
                }) ?? new Set<string>();
        });
        for (const glyphName of recomputedMetricsGlyphs) {
            for (const drawing of fontModel.findGlyph?.(glyphName)?.drawings ??
                []) {
                const cacheKey =
                    drawing?.getAutomaticCompositionSourceCacheKey?.();
                if (cacheKey && typeof cacheKey === 'object')
                    sourceDataCache.delete(cacheKey);
                addRebuiltTarget({
                    glyphName,
                    layerId: String(drawing?.id ?? '')
                });
                if (
                    typeof drawing?.background_drawing_id === 'string' &&
                    drawing.background_drawing_id
                ) {
                    addRebuiltTarget({
                        glyphName,
                        layerId: drawing.background_drawing_id
                    });
                }
            }
        }
        return recomputedMetricsGlyphs;
    };
    const maxPasses = 8;
    const rebuiltComposites = repairAutomaticComposites(glyphNames);
    let nextMetricsSeeds = new Set<string>([
        ...glyphNames,
        ...rebuiltComposites
    ]);
    for (let pass = 0; pass < maxPasses; pass++) {
        const recomputedMetrics = repairMetricsKeys(nextMetricsSeeds);
        if (recomputedMetrics.size === 0) break;
        const chainedComposites = repairAutomaticComposites(recomputedMetrics);
        if (chainedComposites.size === 0) break;
        nextMetricsSeeds = chainedComposites;
    }
    const stale = rebuilt.filter((target) =>
        bridge.livePreviewDrawingDiffers(target)
    );
    const staleKeys = new Set(stale.map(cascadeTargetKey));
    const unchanged = rebuilt.filter(
        (target) => !staleKeys.has(cascadeTargetKey(target))
    );
    if (unchanged.length) bridge.revertLivePreviewDrawings(unchanged);
    return stale;
}

/** What the collaboration trace reads from the font model. */
type TraceFontModel = {
    findGlyph?: (name: string) =>
        | {
              drawings?: Array<{ id?: string }>;
              findDrawingById?: (id: string) => unknown;
          }
        | null
        | undefined;
};

/** Fingerprints of every drawing of these glyphs, keyed `glyph/drawing`. */
function sourceDrawingFingerprints(
    fontModel: TraceFontModel,
    glyphNames: Set<string>
): Map<string, string> {
    const out = new Map<string, string>();
    for (const glyphName of glyphNames) {
        for (const drawing of fontModel.findGlyph?.(glyphName)?.drawings ?? [])
            out.set(`${glyphName}/${drawing.id}`, drawingFingerprint(drawing));
    }
    return out;
}

/**
 * Trace a committed local change, unless it is a `localOnly` notice: that
 * wrote nothing and sent no packet (it only refreshes compile and caches in
 * this window), so there is no local change to record. True when traced.
 */
export function traceCommittedLocalChange(
    entries: ChangeLogEntry[],
    context: { documentId?: string; localOnly?: boolean }
): boolean {
    if (context.localOnly || !isCollabTraceOn()) return false;
    traceLocalCommit(entries, context.documentId);
    return true;
}

/** A committed local change, undo or redo, with what the model holds after it. */
function traceLocalCommit(entries: ChangeLogEntry[], documentId?: string) {
    const fontModel = window.fontManager?.currentFont?.fontModel as
        TraceFontModel | undefined;
    const drawings: Record<string, string> = {};
    const glyphNames = new Set<string>();
    for (const entry of entries) {
        const [glyphName] = deriveGlyphNamesFromPaths([entry.path]);
        if (!glyphName) continue;
        glyphNames.add(glyphName);
        const drawingId = deriveDrawingIdFromPath(entry.path);
        if (drawingId) {
            drawings[`${glyphName}/${drawingId}`] = drawingFingerprint(
                fontModel?.findGlyph?.(glyphName)?.findDrawingById?.(drawingId)
            );
        }
    }
    recordCollabTrace(
        `local-${entries[0]?.historyAction ?? 'change'}`,
        glyphNames,
        {
            label: entries[0]?.transactionLabel ?? null,
            document: documentId ?? null,
            paths: [
                ...new Set(
                    entries.map((entry) =>
                        String(entry.path || '')
                            .split(':')
                            .slice(0, 2)
                            .join(':')
                    )
                )
            ],
            model: drawings
        }
    );
}

/**
 * What a window does to show a collaborator’s cascade ahead of its
 * documents (see remote-cascade-preview.ts).
 */
function expandGlyphNamesWithComponentDependents(
    glyphNames: string[]
): string[] {
    const expanded = new Set<string>(glyphNames);
    const fontModel =
        window.fontManager?.currentFont?.fontModel ?? window.currentFontModel;
    if (fontModel?.collectComponentDependentGlyphs && expanded.size > 0) {
        for (const dependentGlyphName of fontModel.collectComponentDependentGlyphs(
            expanded
        ))
            expanded.add(dependentGlyphName);
    }
    return [...expanded];
}

export function createRemoteCascadePreviewHost(
    bridge: PatchSyncEngine,
    /**
     * A linked window's live drag or key burst shows in this window's model
     * without a commit: nothing is settled or repaired from it meanwhile.
     */
    isLinkedPreviewActive: () => boolean = () => false
): RemoteCascadePreviewHost & { dispose: () => void } {
    const notifyGlyphs = (glyphNames: string[]) => {
        if (!glyphNames.length) return;
        const expandedNames =
            expandGlyphNamesWithComponentDependents(glyphNames);
        window.dispatchEvent(
            new CustomEvent('glyphChanged', {
                detail: {
                    glyphName: expandedNames[0],
                    glyphNames: expandedNames
                }
            })
        );
    };
    const revert = (targets: CascadeDrawingTarget[]) => {
        bridge.revertLivePreviewDrawings(targets);
        const recompile = () => {
            window.fontManager?.currentFont?.requestRecompileWithoutDataChange();
            window.autoCompileManager?.checkAndSchedule?.();
            notifyGlyphs([...new Set(targets.map((t) => t.glyphName))]);
        };
        // The documents did not change, so the worker would keep compiling
        // the preview; previews still pending are staged again after this.
        const cleared =
            window.fontManager?.clearRemoteCascadePreviewOverlay?.();
        if (cleared) void cleared.then(recompile);
        else recompile();
    };
    let cachedLigatureFontModel: unknown = null;
    let cachedLigatureGlyphCount = -1;
    let cachedLigatureNames: string[] | null = null;
    const invalidateLigatureCache = () => {
        cachedLigatureNames = null;
    };
    const entryMayAffectAutomaticLigatures = (
        entry: ChangeLogEntry
    ): boolean => {
        if (entry.glyphRenames?.length) return true;
        const semantic = entry.semanticChangeLogEntries;
        if (semantic?.length)
            return semantic.some(entryMayAffectAutomaticLigatures);
        const segments = getPathSegments(entry.path);
        if (segments[0] === 'glyphs') {
            if (segments.length <= 4) return true;
            const drawingField = segments[4];
            return (
                drawingField === 'shapes' ||
                drawingField === DRAWING_SHAPE_DATA_KEY ||
                drawingField === 'format_specific' ||
                drawingField === 'is_background' ||
                drawingField === 'master'
            );
        }
        return segments[0] === 'glyphOrder';
    };
    const unsubRebuilt = bridge.onGlyphModelRebuilt?.((event) => {
        if (event.glyphs === null || event.glyphs.length > 0)
            invalidateLigatureCache();
    });
    const unsubCommitted = bridge.onCommittedChange?.((entries) => {
        if (entries.some(entryMayAffectAutomaticLigatures))
            invalidateLigatureCache();
    });
    return {
        dispose: () => {
            unsubRebuilt?.();
            unsubCommitted?.();
            invalidateLigatureCache();
        },
        isBusyLocally: () => isBusyWithOwnEdit() || isLinkedPreviewActive(),
        recompose: (sources) => recomposeCollaboratorCascade(bridge, sources),
        stageOverlay: (targets, shouldCommit) =>
            window.fontManager?.stageRemoteCascadePreview(targets, {
                shouldCommit
            }) ?? Promise.resolve(false),
        clearOverlay: () =>
            window.fontManager?.clearRemoteCascadePreviewOverlay?.(),
        requestCompile: () =>
            requestPreviewOverlayCompile({
                changeSource: 'remote-cascade-preview',
                editType: 'anchor'
            }),
        repaint: notifyGlyphs,
        settle: (targets, sources, stillPending) => {
            if (
                bridge.isReadOnly?.() === true ||
                window.cloudPlugin?.canMutateCurrentAsset?.() === false ||
                window.windowRole?.isLinkedWindow?.() === true
            ) {
                revert(targets);
                return [];
            }
            // The preview was recomposed from the base as this window had it
            // then; the base may have changed since without recomposing it.
            // Write what the cascade makes now, not the old preview.
            const toWrite = recomposeForSettle(
                bridge,
                targets,
                sources,
                stillPending
            );
            const written = bridge.writeLivePreviewDrawings(toWrite);
            // CT-151: Revert every drawing touched during preview or settle
            // recomposition (deduplicated union of `targets` and `toWrite`)
            // that was not written and is not still pending, so skipped
            // `builtOnWritten` drawings never strand model drift.
            const writtenKeys = new Set(written.map(cascadeTargetKey));
            const stillPendingKeys = new Set(
                stillPending.map(cascadeTargetKey)
            );
            const seenUnchangedKeys = new Set<string>();
            const unchanged: CascadeDrawingTarget[] = [];
            for (const candidate of [...targets, ...toWrite]) {
                const key = cascadeTargetKey(candidate);
                if (
                    writtenKeys.has(key) ||
                    stillPendingKeys.has(key) ||
                    seenUnchangedKeys.has(key)
                )
                    continue;
                seenUnchangedKeys.add(key);
                unchanged.push(candidate);
            }
            if (unchanged.length) revert(unchanged);
            return written;
        },
        repairComposites: (glyphNames, stillPending) => {
            if (
                bridge.isReadOnly?.() === true ||
                window.cloudPlugin?.canMutateCurrentAsset?.() === false ||
                window.windowRole?.isLinkedWindow?.() === true
            )
                return [];
            const stale = recomposeStaleComposites(
                bridge,
                glyphNames,
                stillPending
            );
            if (!stale.length) return [];
            const written = bridge.writeLivePreviewDrawings(stale, {
                knownDiffering: true
            });
            const unchanged = stale.filter(
                (target) =>
                    !written.some(
                        (done) =>
                            done.glyphName === target.glyphName &&
                            done.layerId === target.layerId
                    )
            );
            if (unchanged.length) revert(unchanged);
            return written;
        },
        listAutomaticLigatureGlyphNames: () => {
            const fontModel = window.currentFontModel;
            if (!fontModel?.glyphs?.length) {
                cachedLigatureFontModel = fontModel ?? null;
                cachedLigatureGlyphCount = 0;
                cachedLigatureNames = [];
                return [];
            }
            if (
                cachedLigatureNames !== null &&
                cachedLigatureFontModel === fontModel &&
                cachedLigatureGlyphCount === fontModel.glyphs.length
            )
                return cachedLigatureNames;
            const names = listAutomaticLigatureGlyphNames(fontModel);
            cachedLigatureFontModel = fontModel;
            cachedLigatureGlyphCount = fontModel.glyphs.length;
            cachedLigatureNames = names;
            return names;
        },
        isCatchUpInFlight: (glyphName) =>
            (
                window as Window & {
                    cloudPlugin?: {
                        isGlyphCatchUpInFlight?: (name: string) => boolean;
                    };
                }
            ).cloudPlugin?.isGlyphCatchUpInFlight?.(glyphName) === true
    };
}

/**
 * What a linked window does with the live previews another window posts
 * (see linked-live-preview.ts): the same steps the editing window takes for
 * its own live drag, minus recording or committing anything.
 */
export function createLinkedPreviewHost(
    bridge: PatchSyncEngine
): LinkedPreviewHost {
    return {
        isBusyLocally: isBusyWithOwnEdit,
        applyModelDrawings: (records) =>
            bridge.applyLivePreviewDrawings(records),
        revertModelDrawings: (targets) =>
            bridge.revertLivePreviewDrawings(targets),
        stageOverlay: (records) =>
            window.fontManager?.stageLinkedLivePreviewOverlay(records) ??
            Promise.resolve(false),
        requestCompile: (compile) => requestPreviewOverlayCompile(compile),
        repaint: async (glyphNames) => {
            const expandedNames =
                expandGlyphNamesWithComponentDependents(glyphNames);
            window.dispatchEvent(
                new CustomEvent('glyphChanged', {
                    detail: {
                        glyphName: expandedNames[0],
                        glyphNames: expandedNames
                    }
                })
            );
            await refreshCanvasFromCommittedModelSync(undefined, undefined, {
                preferExactDrawingDataRefresh: true
            });
        },
        clearOverlay: () =>
            window.fontManager?.clearLiveDragPreview({ notifyPeers: false }),
        recompile: () => {
            window.fontManager?.currentFont?.requestRecompileWithoutDataChange();
            window.autoCompileManager?.checkAndSchedule?.();
        }
    };
}

function syncImmediateUndoOutlineDrawingFromModel(
    glyphName: string | null,
    drawingId: string | null,
    deferRender: boolean = false
): boolean {
    const gc = window.glyphCanvas;
    const outlineEditor = gc?.outlineEditor as unknown as {
        cancelPendingDrawingSwitchAnimation?: () => void;
        canRefreshSelectedDrawingFromModelExactly?: () => boolean;
        refreshSelectedDrawingFromModel?: () => boolean;
        performHitDetection?: (event: MouseEvent | null) => void;
    } | null;
    if (!gc || !outlineEditor || !glyphName || !drawingId) return false;
    const drawing = window.fontManager?.currentFont?.fontModel
        ?.findGlyph(glyphName)
        ?.findDrawingById(drawingId);
    if (drawing?.is_background === true || drawingId.startsWith('background-'))
        return false;
    outlineEditor?.cancelPendingDrawingSwitchAnimation?.();
    if (!outlineEditor.canRefreshSelectedDrawingFromModelExactly?.())
        return false;
    if (!outlineEditor.refreshSelectedDrawingFromModel?.()) return false;
    if (!deferRender) {
        gc.updatePropertyPanel?.();
        outlineEditor?.performHitDetection?.(null);
        gc.render?.();
    }
    return true;
}

/**
 * Route a committed edit through the single post-commit funnel.
 *
 * Delegates to CompiledEditFunnel.processCommittedEdit() which owns:
 *   - compile context management
 *   - editing compile wakeup
 *   - funnel-owned deferred full-compile timer
 *
 * The guard that previously blocked incremental compiles when
 * lastFullDataVersion >= changeVersion is removed.  The funnel always
 * processes — redundant compiles are prevented by recompileEditingFont's
 * own check (no-op when compileRequestVersion hasn't changed).
 */
async function requestCommittedEditingFontCompile(
    changeSource: string,
    editType?: CommittedCompileEditType,
    options?: {
        forceTrigger?: boolean;
        triggerNow?: boolean;
        skipDeferredFull?: boolean;
        waitForCompletion?: boolean;
    }
): Promise<void> {
    return processCommittedEdit(changeSource, editType ?? null, options);
}

async function awaitCommittedWorkerCacheSettled(
    awaitWorkerSync: () => Promise<void>
): Promise<void> {
    await awaitWorkerSync();
    const fontManager = window.fontManager as
        | {
              workerCacheUpdatePromise?: Promise<void> | null;
              awaitWorkerCacheUpdate?: () => Promise<void>;
          }
        | undefined;
    if (typeof fontManager?.awaitWorkerCacheUpdate !== 'function') return;
    let awaitedPromise: Promise<void> | null = null;
    for (;;) {
        const pendingPromise = fontManager.workerCacheUpdatePromise ?? null;
        if (!pendingPromise || pendingPromise === awaitedPromise) return;
        awaitedPromise = pendingPromise;
        await awaitWorkerCacheUpdateOrReport(
            fontManager.awaitWorkerCacheUpdate.bind(fontManager)
        );
        await awaitWorkerSync();
    }
}

type LocalCommittedCompileContext = {
    changeSource: string;
    editType: CommittedCompileEditType;
};

type LocalUndoRedoVisualContext = {
    rootGlyphName?: string;
    requestedGlyphName?: string;
    editedGlyphName?: string | null;
    layerId?: string | null;
};

type PendingCommittedUiRefresh = {
    entries: ChangeLogEntry[];
    entryLists: ChangeLogEntry[][];
    origin: CommittedChangeOrigin;
    workerForwards: Promise<void>[];
    seen: number;
    count: number;
    hasActionable: boolean;
    undo?: LocalUndoRedoVisualContext;
};

const pendingCommittedUiRefreshes = new Map<
    string,
    PendingCommittedUiRefresh
>();

type CommittedUiRefreshPayload = {
    entries: ChangeLogEntry[];
    origin: CommittedChangeOrigin;
    workerForwards: Promise<void>[];
    undo?: LocalUndoRedoVisualContext;
};

/**
 * Fold the documents of one commit into a single overview refresh.
 * Returns the merged payload when the batch is complete, otherwise null.
 */
export function takeCommittedUiRefresh(
    entries: ChangeLogEntry[],
    origin: CommittedChangeOrigin,
    uiBatch: CommittedUiBatch | undefined,
    workerForward: Promise<void>,
    undo: LocalUndoRedoVisualContext | undefined,
    options?: { skipped?: boolean }
): CommittedUiRefreshPayload | null {
    const skipped = options?.skipped === true;
    if (!uiBatch || uiBatch.count <= 1) {
        if (skipped) return null;
        return {
            entries,
            origin,
            workerForwards: [workerForward],
            ...(undo ? { undo } : {})
        };
    }
    let pending = pendingCommittedUiRefreshes.get(uiBatch.id);
    if (!pending) {
        pending = {
            entries: [],
            entryLists: [],
            origin,
            workerForwards: [],
            seen: 0,
            count: uiBatch.count,
            hasActionable: false
        };
        pendingCommittedUiRefreshes.set(uiBatch.id, pending);
    }
    if (!skipped) {
        pending.hasActionable = true;
        if (!pending.entryLists.includes(entries)) {
            pending.entryLists.push(entries);
            pending.entries.push(...entries);
        }
        pending.workerForwards.push(workerForward);
        if (undo) pending.undo = undo;
    }
    pending.seen += 1;
    if (pending.seen < pending.count) return null;
    return flushCommittedUiBatch(uiBatch.id);
}

export function flushCommittedUiBatch(
    batchId: string
): CommittedUiRefreshPayload | null {
    const pending = pendingCommittedUiRefreshes.get(batchId);
    if (!pending) return null;
    pendingCommittedUiRefreshes.delete(batchId);
    if (!pending.hasActionable) return null;
    return {
        entries: pending.entries,
        origin: pending.origin,
        workerForwards: pending.workerForwards,
        ...(pending.undo ? { undo: pending.undo } : {})
    };
}

export function resetCommittedUiRefreshCoalescer(): void {
    pendingCommittedUiRefreshes.clear();
    resetOverviewFilterCoalescer();
}

function getFallbackUndoRedoCommittedEntries(
    historyItem: HistoryStackItem | null,
    action: 'undo' | 'redo',
    context?: LocalUndoRedoVisualContext
): ChangeLogEntry[] {
    const sourceEntries = historyItem?.entries?.length
        ? historyItem.entries[0].semanticChangeLogEntries?.length
            ? historyItem.entries[0].semanticChangeLogEntries
            : historyItem.entries
        : [];
    const fallbackTargets = collectReplayTargetsFromEntries(sourceEntries);
    if (!fallbackTargets.length && historyItem?.workerReplayTargets?.length) {
        fallbackTargets.push(
            ...normalizeWorkerReplayTargets(historyItem.workerReplayTargets)
        );
    }
    const fallbackTouchedPath = historyItem?.touchedPaths?.[0];
    const fallbackDrawingTarget =
        fallbackTargets[0] ??
        (context?.editedGlyphName && context?.layerId
            ? {
                  glyphName: context.editedGlyphName,
                  layerId: context.layerId
              }
            : null);
    const fallbackDrawingPath =
        fallbackTouchedPath ??
        (fallbackDrawingTarget
            ? joinPathWithGlyphSeparator([
                  'glyphs',
                  fallbackDrawingTarget.glyphName,
                  'layers',
                  fallbackDrawingTarget.layerId
              ])
            : undefined);
    return sourceEntries.map((entry) => {
        const entryTargets = normalizeWorkerReplayTargets(
            entry.workerReplayTargets
        );
        return {
            ...entry,
            transactionLabel:
                entry.transactionLabel ?? historyItem?.transactionLabel ?? null,
            path: entry.path ?? fallbackDrawingPath,
            workerReplayTargets: entryTargets.length
                ? entryTargets
                : fallbackTargets,
            historyAction: action
        } as ChangeLogEntry;
    });
}

function buildHistoryItemFromCommittedEntries(
    entries: ChangeLogEntry[]
): HistoryStackItem {
    return {
        entries,
        transactionLabel: entries[0]?.transactionLabel ?? null,
        touchedPaths: entries
            .map((entry) => entry.path)
            .filter((path): path is string => !!path),
        workerReplayTargets: collectReplayTargetsFromEntries(entries)
    } as HistoryStackItem;
}

function applyLocalUndoRedoVisualSync(
    entries: ChangeLogEntry[],
    context?: LocalUndoRedoVisualContext,
    localCompileContext?: LocalCommittedCompileContext | null,
    deferRenderForCompile: boolean = false
): {
    skipLayerDataFetch: boolean;
    deferAdvanceRefreshUntilCommittedCanvas: boolean;
    didImmediateRender: boolean;
} {
    if (!isUndoRedoCommittedPacket(entries) && !context) {
        return {
            skipLayerDataFetch: false,
            deferAdvanceRefreshUntilCommittedCanvas: false,
            didImmediateRender: false
        };
    }
    window.glyphCanvas?.outlineEditor?.reloadTransientAnchors?.();
    const historyItem = buildHistoryItemFromCommittedEntries(entries);
    const entryPaths = entries
        .map((entry) => entry.path)
        .filter((path): path is string => !!path);
    const editedGlyphName =
        getActiveEditedGlyphName() ??
        context?.editedGlyphName ??
        context?.requestedGlyphName ??
        deriveGlyphNamesFromPaths(entryPaths)[0] ??
        null;
    const drawingId =
        context?.layerId ??
        entries
            .map((entry) =>
                entry.path ? deriveDrawingId(getPathSegments(entry.path)) : null
            )
            .find((candidate): candidate is string => !!candidate) ??
        null;
    const isSidebearingUndoRedo =
        isDirectSidebearingUndoRedo(historyItem) ||
        hasSidebearingVisualAnchor(entries);
    if (!isSidebearingUndoRedo) {
        window.glyphCanvas?.outlineEditor?.clearPendingSidebearingBboxCenterAnchor?.();
    }
    // Live advances are only for outline-only commits that will not reshape
    // with kerning. Full (editType null) undo/redo waits for the authoritative
    // reshape; comparing drawing.width to kern-contaminated intrinsics here was
    // the post-undo no-kerning flash. Sidebearing undo/redo must not patch
    // advances or pan here — the idle bbox lock owns the view.
    const deferAdvanceRefreshUntilCommittedCanvas =
        localCompileContext?.editType === 'outline' &&
        Object.keys(
            collectLiveAdvanceDeltas(entries, drawingId, editedGlyphName)
        ).length > 0;
    const deferUndoCanvasPaint =
        isSidebearingUndoRedo ||
        deferAdvanceRefreshUntilCommittedCanvas ||
        deferRenderForCompile;
    const refreshedExactDrawing =
        !committedEntriesTouchAxes(entries) &&
        !entriesTouchMasterLocationOrTopology(entries) &&
        syncImmediateUndoOutlineDrawingFromModel(
            editedGlyphName,
            drawingId,
            deferUndoCanvasPaint
        );
    // PM-29: When syncImmediateUndoOutlineDrawingFromModel succeeded, it
    // already refreshed the exact edited drawing synchronously from the model.
    const skipLayerDataFetch = refreshedExactDrawing;
    return {
        skipLayerDataFetch,
        deferAdvanceRefreshUntilCommittedCanvas,
        didImmediateRender: refreshedExactDrawing && !deferUndoCanvasPaint
    };
}

function resolveLocalCommittedCompileContext(
    entries: ChangeLogEntry[]
): LocalCommittedCompileContext {
    return readStampForOrigin(entries, 'local');
}

async function awaitCommittedEditingCompileReady(
    _isUndoRedoPacket: boolean,
    awaitWorkerSync: () => Promise<void>,
    settledWorkerCachePromise?: Promise<void> | null
): Promise<boolean> {
    if (
        !fontCompilation?.isInitialized ||
        typeof fontCompilation.hasWorkerCacheDocument !== 'function'
    )
        return true;
    const currentWorkerCachePromise =
        (
            window.fontManager as
                { workerCacheUpdatePromise?: Promise<void> | null } | undefined
        )?.workerCacheUpdatePromise ?? null;
    if (
        settledWorkerCachePromise !== undefined &&
        currentWorkerCachePromise === settledWorkerCachePromise &&
        fontCompilation.hasWorkerCacheDocument()
    )
        return true;
    // An existing worker document is the previous packet. This compile waits
    // for the forward that belongs to the packet being committed.
    await awaitCommittedWorkerCacheSettled(awaitWorkerSync);
    return fontCompilation.hasWorkerCacheDocument();
}

function applyIdleViewLock(entries: ChangeLogEntry[]): boolean {
    const gc = window.glyphCanvas;
    if (!gc || typeof gc.captureIdleViewLock !== 'function') return false;
    const flatEntries = flattenCommittedSemanticEntries(entries);
    const isOutlineEditActive = Boolean(gc.outlineEditor?.active);
    const bboxCenter =
        isOutlineEditActive && flatEntries.some(isIdleSidebearingLockEntry);
    const rightEdge =
        isOutlineEditActive &&
        !bboxCenter &&
        flatEntries.some((entry) => entry.visualAnchorSide === 'left');
    return gc.captureIdleViewLock({
        kerningPair: committedPacketLocksKerningPair(entries),
        bboxCenter,
        rightEdge
    });
}

function reapplyIdleViewLockAfterModelSync(applied: boolean): void {
    if (!applied) return;
    window.glyphCanvas?.reapplyIdleViewLock?.();
}

/**
 * Determine whether any newly hydrated glyph (from a first-time catch-up that
 * skipped `_emitCatchUpCommittedChange`) affects the active editing font
 * subset — either directly or as a transitive component dependency of an
 * in-subset glyph — and therefore requires an editing font recompile.
 */
export function firstTimeHydratedGlyphsAffectEditingSubset(
    glyphNames: Iterable<string>,
    options?: {
        fontModel?: Pick<Font, 'collectComponentDependentGlyphs'> | null;
        visibleEditingGlyphs?: Iterable<string> | null;
    }
): boolean {
    const seeds = new Set<string>();
    for (const name of glyphNames) {
        if (typeof name === 'string' && name.length > 0) seeds.add(name);
    }
    if (seeds.size === 0) return false;
    const fontModel =
        options?.fontModel ??
        window.fontManager?.currentFont?.fontModel ??
        window.currentFontModel;
    const affected = new Set<string>(seeds);
    if (typeof fontModel?.collectComponentDependentGlyphs === 'function') {
        for (const dep of fontModel.collectComponentDependentGlyphs(seeds)) {
            if (typeof dep === 'string' && dep.length > 0) affected.add(dep);
        }
    }
    const visible = new Set<string>(
        options?.visibleEditingGlyphs ??
            window.fontManager?.getLiveVisibleGlyphNames?.() ??
            []
    );
    if (visible.size === 0) {
        // Non-subsetted editing font (or no snapshot yet): recompile if any
        // resident composite depends on the newly hydrated glyph(s).
        return affected.size > seeds.size;
    }
    for (const name of affected) {
        if (visible.has(name)) return true;
    }
    return false;
}

/**
 * Refresh glyph overview tiles from a seed glyph set so local live edits
 * and committed local/remote change packets share the same invalidation
 * logic for dependent composites and fallback rendering.
 */
export async function refreshGlyphOverviewFromGlyphNames(
    glyphNames: Iterable<string>,
    options?: {
        layerId?: string | null;
        forceImmediateRefresh?: boolean;
        fallbackToFullRender?: boolean;
        forceFullRender?: boolean;
        skipComponentDependentExpansion?: boolean;
    }
): Promise<void> {
    const changedGlyphNames = new Set<string>();
    for (const glyphName of glyphNames) {
        if (typeof glyphName === 'string' && glyphName.length > 0)
            changedGlyphNames.add(glyphName);
    }
    const deferComponentDependents =
        options?.skipComponentDependentExpansion === true;
    // Include dependent composite glyphs (glyphs that use any changed
    // glyph as a component). Their rendered outlines also change when
    // the source glyph's outline, anchors, or sidebearings are modified.
    if (!deferComponentDependents) {
        const fontModel =
            window.fontManager?.currentFont?.fontModel ??
            window.currentFontModel;
        if (fontModel?.collectComponentDependentGlyphs) {
            for (const dependentGlyphName of fontModel.collectComponentDependentGlyphs(
                changedGlyphNames
            ))
                changedGlyphNames.add(dependentGlyphName);
        }
    }
    if (changedGlyphNames.size > 0) {
        const glyphNamesArray = [...changedGlyphNames];
        window.dispatchEvent(
            new CustomEvent('glyphChanged', {
                detail: {
                    glyphName: glyphNamesArray[0],
                    glyphNames: glyphNamesArray,
                    ...(options?.layerId
                        ? { layerId: options.layerId }
                        : undefined),
                    ...(options?.forceImmediateRefresh
                        ? { forceImmediateRefresh: true }
                        : undefined),
                    ...(deferComponentDependents
                        ? { expandComponentDependentsOnFlush: true }
                        : undefined)
                }
            })
        );
        if (!options?.forceFullRender) return;
    }
    if (options?.forceFullRender || options?.fallbackToFullRender !== false) {
        // Fallback: full overview re-render when no specific glyphs
        // can be identified from the change entries (or when a font-wide
        // axis update accompanies glyph-specific changes).
        const glyphOverview = window.glyphOverviewInstance;
        if (typeof glyphOverview?.renderGlyphOutlines === 'function') {
            void Promise.resolve(
                glyphOverview.renderGlyphOutlines(
                    glyphOverview.currentLocation ?? {},
                    { invalidateSharedOutlines: true }
                )
            ).catch(() => undefined);
        }
    }
}

/**
 * Tell Auto QA which glyphs a committed packet changed, so it observes only
 * those again. A packet that adds, removes or renames glyphs, or changes the
 * glyph list as a whole, makes it observe every glyph.
 */
function markAutoQaGlyphsFromCommittedEntries(entries: ChangeLogEntry[]): void {
    const flatEntries = flattenCommittedSemanticEntries(entries);
    const changesGlyphList = flatEntries.some((entry) =>
        entryChangesGlyphListIdentity(entry)
    );
    if (changesGlyphList) {
        markQaGlyphsChanged('all');
        return;
    }
    markQaGlyphsChanged(collectChangedGlyphNamesFromEntries(entries));
}

async function refreshGlyphOverviewFromCommittedEntries(
    entries: ChangeLogEntry[],
    preCollectedChangedGlyphNames?: Set<string>
): Promise<void> {
    const flatEntries = flattenCommittedSemanticEntries(entries);
    const hasGlyphIdentityChange = flatEntries.some((entry) =>
        entryChangesGlyphListIdentity(entry, { includeGlyphOrder: true })
    );
    const overviewHidden =
        window.glyphOverviewInstance?.isOverviewHidden?.() === true;
    if (hasGlyphIdentityChange && window.glyphOverviewInstance) {
        if (
            overviewHidden &&
            typeof window.glyphOverviewInstance.markPendingHiddenGlyphSync ===
                'function'
        ) {
            // PM-251: Defer full overview glyph-list rebuild while Overview is
            // hidden; `overviewVisibilityObserver` flushes it on show.
            window.glyphOverviewInstance.markPendingHiddenGlyphSync();
        } else {
            const fontJson = window.fontManager?.currentFont?.babelfontData as
                Record<string, unknown> | null | undefined;
            const hydratedGlyphNames = fontJson?.glyphCatalog
                ? window.currentFontModel?.getResidentGlyphNames?.()
                : undefined;
            const glyphs = listOverviewGlyphRecords(
                hydratedGlyphNames
                    ? { fontJson, hydratedGlyphNames }
                    : {
                          fontJson,
                          hydratedGlyphs: window.currentFontModel?.glyphs || []
                      }
            ).map((glyph) => ({
                id: glyph.id,
                name: glyph.name,
                codepoints: glyph.codepoints
            }));
            if (typeof window.glyphOverviewInstance.syncGlyphs === 'function')
                await window.glyphOverviewInstance.syncGlyphs(glyphs);
            else if (
                typeof window.glyphOverviewInstance.updateGlyphs === 'function'
            )
                await window.glyphOverviewInstance.updateGlyphs(glyphs);
        }
    }
    const changedGlyphNames =
        preCollectedChangedGlyphNames ??
        collectChangedGlyphNamesFromEntries(entries);
    const touchesAxes = committedEntriesTouchAxes(entries);
    await refreshGlyphOverviewFromGlyphNames(changedGlyphNames, {
        // Kerning, kern groups, features, font info metadata, instances, and
        // station name/guides/format_specific change no glyph outline tile.
        fallbackToFullRender: !entries.every(isOverviewOutlineUnaffectedEntry),
        // Mixed axis + glyph commits (e.g. axis reorder with variation rule
        // remaps) still require a full overview re-render with shared cache
        // invalidation.
        forceFullRender: touchesAxes,
        // PM-209 / PM-251: When the overview is hidden and there is no axis
        // change, skip the component-dependent graph walk on the commit/undo/
        // redo critical path; GlyphOverview expands dependents lazily when it
        // becomes visible.
        skipComponentDependentExpansion: overviewHidden && !touchesAxes
    });
}

type RemoteChangeRefreshDeps = {
    requestCompile?: (
        changeSource: string,
        editType?: CommittedCompileEditType
    ) => Promise<void>;
    awaitWorkerSync?: () => Promise<void>;
};

type CommittedChangeRefreshDeps = RemoteChangeRefreshDeps & {
    localCompileContext?: LocalCommittedCompileContext;
    localUndoRedoContext?: LocalUndoRedoVisualContext;
    canPipelineWorkerSync?: boolean;
};

/**
 * Refresh committed changes through one post-commit funnel for both the
 * local sender and remote receivers. Idle packets capture this window's
 * viewer lock; live drags on this canvas keep their gesture lock.
 */
export async function handleCommittedChangeRefresh(
    entries: ChangeLogEntry[],
    origin: CommittedChangeOrigin,
    dependencies?: CommittedChangeRefreshDeps
): Promise<void> {
    if (origin === 'remote' && entries.length === 0) return;
    // Live sidebearing overlays are session-only. Idle committed packets
    // (property panel, undo/redo, remote, Python) must not keep a stale
    // advance on canvas; mouse/keyboard bursts keep theirs until session end.
    window.glyphCanvas?.outlineEditor?.clearIdleLiveSidebearingPreview?.();
    const appliedIdleViewLock = applyIdleViewLock(entries);
    const isUndoRedoPacket =
        isUndoRedoCommittedPacket(entries) ||
        dependencies?.localUndoRedoContext !== undefined;
    const deferIntermediateUndoBurstCompile =
        origin === 'local' &&
        isUndoRedoPacket &&
        pendingUndoRedoQueue.length > 0;
    const requestCompile =
        dependencies?.requestCompile ??
        ((changeSource, editType) =>
            requestCommittedEditingFontCompile(changeSource, editType, {
                triggerNow: !deferIntermediateUndoBurstCompile,
                skipDeferredFull: true,
                waitForCompletion: origin === 'remote'
            }));
    const localCompileContext =
        origin === 'local'
            ? (dependencies?.localCompileContext ??
              resolveLocalCommittedCompileContext(entries))
            : null;
    const awaitWorkerSync =
        dependencies?.awaitWorkerSync ??
        (() => fontCompilation.awaitWorkerDocumentReadyForCompile());
    const changedGlyphNames = collectChangedGlyphNamesFromEntries(entries);
    const isBackgroundOnlyCommit = entriesTouchOnlyBackgroundDrawings(
        entries,
        window.fontManager?.currentFont?.fontModel
    );
    let postCommitUiRefreshed = false;
    const refreshPostCommitUi = async () => {
        if (postCommitUiRefreshed) return;
        postCommitUiRefreshed = true;
        if (committedEntriesTouchAxes(entries))
            await window.glyphCanvas?.axesManager?.updateAxesUI?.();
        if (!isBackgroundOnlyCommit) {
            await refreshGlyphOverviewFromCommittedEntries(
                entries,
                changedGlyphNames
            );
        }
        const filterManager = window.glyphOverviewFilterManager;
        if (typeof filterManager?.handleCommittedChangeEntries === 'function') {
            scheduleOverviewFilterCommittedEntries(entries);
        }
    };
    // The overview and filters follow the change even when the canvas
    // refresh or the compile fails; a tile otherwise keeps the old outline.
    let compileCompleted = false;
    let deferPostCommitUi = false;
    try {
        const isRemote = origin === 'remote';
        const { editType, changeSource } = isRemote
            ? readStampForOrigin(entries, 'remote')
            : (localCompileContext ??
              resolveLocalCommittedCompileContext(entries));
        const willTriggerEditingCompile =
            !isBackgroundOnlyCommit &&
            !(editType && NON_COMPILING_EDIT_TYPES.has(editType));
        const acmStatus = window.autoCompileManager?.getStatus?.() as
            | {
                  isEnabled?: boolean;
                  isStartupBlocked?: boolean;
                  isCurrentRequestFailureLatched?: boolean;
              }
            | undefined;
        const willImmediateCompilePaint =
            willTriggerEditingCompile &&
            !deferIntermediateUndoBurstCompile &&
            (Boolean(dependencies?.requestCompile) ||
                Boolean(window.autoCompileManager)) &&
            acmStatus?.isEnabled !== false &&
            acmStatus?.isStartupBlocked !== true &&
            acmStatus?.isCurrentRequestFailureLatched !== true;
        const fm = window.fontManager as
            | {
                  workerCacheUpdatePromise?: Promise<void> | null;
                  canPipelineBehindSyncSharedFont?: () => boolean;
              }
            | undefined;
        const workerSyncAllowsPipeline =
            !dependencies?.awaitWorkerSync ||
            dependencies.canPipelineWorkerSync === true;
        const workerCacheAllowsPipeline =
            !fm?.workerCacheUpdatePromise ||
            fm.canPipelineBehindSyncSharedFont?.() === true;
        const canPipelineCompile =
            workerSyncAllowsPipeline &&
            (activePendingUnifiedWorkerBatches?.size ?? 0) === 0 &&
            workerCacheAllowsPipeline &&
            (window.fontCompilation?.hasWorkerCacheDocument?.() === true ||
                window.fontCompilation?.canPipelineBehindPostedSyncSharedFont?.() ===
                    true) &&
            typeof window.fontCompilation?.isSharedMemoryUnifiedMode ===
                'function' &&
            window.fontCompilation.isSharedMemoryUnifiedMode() === true;
        deferPostCommitUi =
            origin === 'local' &&
            canPipelineCompile &&
            !committedEntriesTouchAxes(entries);
        const selectedDrawingId =
            window.glyphCanvas?.outlineEditor?.selectedDrawingId;
        const selectedGlyphName = getActiveEditedGlyphName();
        const selectedDrawing =
            selectedGlyphName && selectedDrawingId
                ? window.fontManager?.currentFont?.fontModel
                      ?.findGlyph?.(selectedGlyphName)
                      ?.findDrawingById?.(selectedDrawingId)
                : null;
        const requiresBackgroundDrawingRefresh =
            isBackgroundOnlyCommit ||
            selectedDrawing?.is_background === true ||
            (selectedDrawingId?.startsWith('background-') ?? false);
        const renderGenerationBeforeCompile =
            typeof window.glyphCanvas?.renderGeneration === 'number'
                ? window.glyphCanvas.renderGeneration
                : null;
        const canParallelizeNonExact =
            isUndoRedoPacket || (!isRemote && workerSyncAllowsPipeline);
        const earlyCompilePromise: Promise<void> | null =
            !isBackgroundOnlyCommit &&
            canPipelineCompile &&
            canParallelizeNonExact
                ? requestCompile(changeSource, editType)
                : null;
        const localUndoRedoVisualSync =
            origin === 'local'
                ? applyLocalUndoRedoVisualSync(
                      entries,
                      dependencies?.localUndoRedoContext,
                      localCompileContext,
                      willImmediateCompilePaint
                  )
                : null;
        const replayTargets = collectReplayTargetsFromEntries(entries);
        const isSidebearingCommit =
            !isRemote && hasSidebearingVisualAnchor(entries);
        const liveAdvanceDeltas =
            shouldApplyCommittedLiveAdvanceRefresh(editType) &&
            !isSidebearingCommit
                ? collectLiveAdvanceDeltas(
                      entries,
                      selectedDrawingId,
                      selectedGlyphName
                  )
                : {};
        const isOutlineUnaffectedCommit =
            entries.length > 0 &&
            entries.every(isOverviewOutlineUnaffectedEntry);
        const parsedStack =
            window.glyphCanvas?.outlineEditor?.parseGlyphStack?.() || [];
        const openRootGlyphName = unwrapAuthoringGlyphName(
            parsedStack[0]?.glyphName ?? null
        );
        let isUnrelatedGlyphOnlyCommit = false;
        if (
            changedGlyphNames.size > 0 &&
            entriesTouchOnlyGlyphsOrGlyphOrder(entries) &&
            (!!selectedGlyphName || !!openRootGlyphName)
        ) {
            const directlyTouchesEdited =
                (!!selectedGlyphName &&
                    changedGlyphNames.has(selectedGlyphName)) ||
                (!!openRootGlyphName &&
                    changedGlyphNames.has(openRootGlyphName));
            if (directlyTouchesEdited) {
                isUnrelatedGlyphOnlyCommit = false;
            } else {
                const affectedGlyphNames = new Set(
                    expandGlyphNamesWithComponentDependents([
                        ...changedGlyphNames
                    ])
                );
                const touchesSelectedGlyph =
                    !!selectedGlyphName &&
                    affectedGlyphNames.has(selectedGlyphName);
                const touchesRootGlyph =
                    !!openRootGlyphName &&
                    affectedGlyphNames.has(openRootGlyphName);
                isUnrelatedGlyphOnlyCommit =
                    !touchesSelectedGlyph && !touchesRootGlyph;
            }
        }
        const canPreferExactVisualRefresh =
            !requiresBackgroundDrawingRefresh &&
            !committedEntriesTouchAxes(entries) &&
            !entriesTouchMasterLocationOrTopology(entries) &&
            (!isRemote ||
                selectedDrawing?.isAutomaticAlignedDrawing?.() !== true);
        let refreshOptions: Parameters<
            typeof refreshCanvasFromCommittedModelSync
        >[2];
        if (isRemote) {
            refreshOptions = {
                skipDeferredCanvasRepaint:
                    appliedIdleViewLock &&
                    willImmediateCompilePaint &&
                    !requiresBackgroundDrawingRefresh,
                ...((!requiresBackgroundDrawingRefresh &&
                    isOutlineUnaffectedCommit) ||
                isUnrelatedGlyphOnlyCommit
                    ? { skipLayerDataFetch: true }
                    : {}),
                preferExactDrawingDataRefresh: canPreferExactVisualRefresh,
                ...(Object.keys(liveAdvanceDeltas).length > 0
                    ? { liveAdvanceDeltas }
                    : {}),
                ...(renderGenerationBeforeCompile !== null
                    ? { renderGenerationBeforeCompile }
                    : {})
            };
        } else {
            const hasLiveAdvancePreview =
                !isUndoRedoPacket && hasLocalLiveAdvancePreview(entries);
            // A sidebearing packet's raw drawing-width entries are not shaped
            // advances. Its committed font result reshapes authoritatively;
            // applying these deltas first can transiently move text to an
            // impossible layout. The same rule applies to full (editType null)
            // outline/structural commits: wait for the kerning-preserving reshape.
            const includeLiveAdvanceDeltas =
                !hasLiveAdvancePreview &&
                (!isUndoRedoPacket ||
                    localUndoRedoVisualSync!
                        .deferAdvanceRefreshUntilCommittedCanvas) &&
                Object.keys(liveAdvanceDeltas).length > 0;
            const isDirectLocalOutlineCommit =
                !isUndoRedoPacket &&
                !requiresBackgroundDrawingRefresh &&
                canPreferExactVisualRefresh &&
                Boolean(window.glyphCanvas?.outlineEditor?.active) &&
                typeof changeSource === 'string' &&
                (changeSource.startsWith('mouse-drag-') ||
                    changeSource.startsWith('keyboard-')) &&
                (changeSource.includes('outline') ||
                    changeSource.includes('anchor') ||
                    changeSource.includes('sidebearing')) &&
                !entries.some(
                    (entry) =>
                        entry.compileChangeSource === 'metrics-key-cascade' ||
                        entry.compileChangeSource === 'auto-composition-cascade'
                );
            const deferRepaintToCompile =
                willImmediateCompilePaint &&
                !requiresBackgroundDrawingRefresh &&
                !localUndoRedoVisualSync!
                    .deferAdvanceRefreshUntilCommittedCanvas;
            if (deferRepaintToCompile) {
                window.glyphCanvas?.markPendingCommittedRepaint?.();
            }
            refreshOptions = {
                skipDeferredCanvasRepaint:
                    deferRepaintToCompile ||
                    Boolean(localUndoRedoVisualSync?.didImmediateRender),
                skipLayerDataFetch:
                    !window.glyphCanvas?.outlineEditor?.active ||
                    isOutlineUnaffectedCommit ||
                    isUnrelatedGlyphOnlyCommit ||
                    (!requiresBackgroundDrawingRefresh &&
                        (localUndoRedoVisualSync!.skipLayerDataFetch ||
                            isDirectLocalOutlineCommit)),
                preferExactDrawingDataRefresh: canPreferExactVisualRefresh,
                ...(includeLiveAdvanceDeltas ? { liveAdvanceDeltas } : {}),
                ...(renderGenerationBeforeCompile !== null
                    ? { renderGenerationBeforeCompile }
                    : {})
            };
        }
        const isInterpolatingActiveGlyph = Boolean(
            window.glyphCanvas?.outlineEditor?.active && !selectedDrawingId
        );
        const canRefreshBeforeWorkerSync =
            !isInterpolatingActiveGlyph &&
            (refreshOptions.skipLayerDataFetch === true ||
                (refreshOptions.preferExactDrawingDataRefresh === true &&
                    window.glyphCanvas?.outlineEditor?.canRefreshSelectedDrawingFromModelExactly?.() ===
                        true));
        const refreshOptsWithReplay = {
            ...refreshOptions,
            ...(replayTargets.length > 0
                ? { workerReplayTargets: replayTargets }
                : {})
        };
        const readWorkerCacheUpdatePromise = (): Promise<void> | null =>
            (
                window.fontManager as
                    | { workerCacheUpdatePromise?: Promise<void> | null }
                    | undefined
            )?.workerCacheUpdatePromise ?? null;
        const runCanvasRefresh = (
            extraOpts?: Parameters<
                typeof refreshCanvasFromCommittedModelSync
            >[2]
        ): Promise<void> =>
            refreshCanvasFromCommittedModelSync(
                undefined,
                undefined,
                extraOpts
                    ? { ...refreshOptsWithReplay, ...extraOpts }
                    : refreshOptsWithReplay
            ).then(() => {
                reapplyIdleViewLockAfterModelSync(appliedIdleViewLock);
            });
        let settledWorkerCachePromise: Promise<void> | null;
        let pendingCanvasRefresh: Promise<void> | null = null;
        if (
            canRefreshBeforeWorkerSync ||
            (canParallelizeNonExact && canPipelineCompile)
        ) {
            const workerSettledPromise =
                awaitCommittedWorkerCacheSettled(awaitWorkerSync);
            workerSettledPromise.catch(() => undefined);
            if (canPipelineCompile) {
                const compilePromise = isBackgroundOnlyCommit
                    ? Promise.resolve()
                    : (earlyCompilePromise ??
                      requestCompile(changeSource, editType));
                const canvasRefreshPromise = canRefreshBeforeWorkerSync
                    ? runCanvasRefresh({
                          beforeWorkerFetch: () => workerSettledPromise
                      })
                    : workerSettledPromise.then(() => runCanvasRefresh());
                // PM-12 / PM-222: Keep overview/filter work off the
                // compile-to-paint critical path, and don't stall
                // committedChangeRefreshQueue on workerSettledPromise when a
                // local pipelined refresh can run before worker sync.
                if (origin === 'local' && canRefreshBeforeWorkerSync) {
                    await Promise.all([compilePromise, canvasRefreshPromise]);
                } else {
                    await Promise.all([
                        compilePromise,
                        canvasRefreshPromise,
                        workerSettledPromise
                    ]);
                }
                compileCompleted = !isBackgroundOnlyCommit;
                return;
            }
            const canvasRefreshPromise = runCanvasRefresh({
                beforeWorkerFetch: () => workerSettledPromise
            });
            await canvasRefreshPromise;
            await workerSettledPromise;
            settledWorkerCachePromise = readWorkerCacheUpdatePromise();
        } else {
            await awaitCommittedWorkerCacheSettled(awaitWorkerSync);
            settledWorkerCachePromise = readWorkerCacheUpdatePromise();
            if (canParallelizeNonExact) {
                pendingCanvasRefresh = runCanvasRefresh();
            } else {
                await runCanvasRefresh();
            }
        }
        if (isBackgroundOnlyCommit) {
            if (pendingCanvasRefresh) await pendingCanvasRefresh;
            return;
        }
        if (
            !(await awaitCommittedEditingCompileReady(
                isUndoRedoPacket,
                awaitWorkerSync,
                settledWorkerCachePromise
            ))
        ) {
            if (pendingCanvasRefresh) await pendingCanvasRefresh;
            window.glyphCanvas?.clearIdleViewLock?.();
            return;
        }
        if (pendingCanvasRefresh) {
            await Promise.all([
                pendingCanvasRefresh,
                requestCompile(changeSource, editType)
            ]);
        } else {
            await requestCompile(changeSource, editType);
        }
        compileCompleted = true;
    } finally {
        if (!compileCompleted) {
            if (
                typeof window.glyphCanvas
                    ?.releaseDeferredPaintAfterFailedCompile === 'function'
            ) {
                window.glyphCanvas.releaseDeferredPaintAfterFailedCompile();
            } else if (appliedIdleViewLock) {
                window.glyphCanvas?.clearIdleViewLock?.();
            }
        }
        if (deferPostCommitUi) {
            void refreshPostCommitUi().catch(logRefreshFailure);
        } else {
            await refreshPostCommitUi();
        }
    }
}

export async function handleRemoteChangeRefresh(
    entries: ChangeLogEntry[],
    dependencies?: RemoteChangeRefreshDeps
): Promise<void> {
    await handleCommittedChangeRefresh(entries, 'remote', dependencies);
}

/**
 * Flush a canvas refresh deferred while a local drag protected its baseline.
 * The authoritative Yjs packet has already updated Rust; this must remain a
 * visual-only operation.
 */
export function queueCanvasRefreshFromCommittedModel(): Promise<void> {
    return enqueueCommittedChangeRefresh(async () => {
        await refreshCanvasFromCommittedModelSync(undefined, undefined, {
            preferExactDrawingDataRefresh: true
        });
    });
}

export function runBridgeUndoRedo(
    action: 'undo' | 'redo',
    glyphName?: string,
    refreshRootGlyphName?: string,
    drawingId?: string | null,
    historyTargetKey?: string | null,
    surface?: HistoryUndoSurface | null
): Promise<void> {
    if (undoRedoLifecycleState.kind === 'running') {
        if (pendingUndoRedoQueue.length >= MAX_PENDING_UNDO_REDO_QUEUE)
            return Promise.resolve();
        return new Promise<void>((resolve) => {
            pendingUndoRedoQueue.push({
                action,
                glyphName,
                refreshRootGlyphName,
                drawingId,
                historyTargetKey,
                surface,
                resolve
            });
        });
    }
    const runState: Extract<UndoRedoLifecycleState, { kind: 'running' }> = {
        kind: 'running',
        context: null
    };
    undoRedoLifecycleState = runState;
    const executeSingleUndoRedo = async (
        step: Omit<PendingUndoRedoRequest, 'resolve'>
    ): Promise<boolean> => {
        const kerningFlush = window.glyphCanvas?.flushLiveKerningPreview?.();
        if (
            kerningFlush &&
            typeof (kerningFlush as Promise<void>).then === 'function'
        ) {
            await kerningFlush;
        }
        const undoOe = window.glyphCanvas?.outlineEditor;
        const undoOeInternal = undoOe as unknown as
            { isDragLifecycleBusy?: () => boolean } | undefined;
        if (
            typeof undoOe?.prepareForHistoryUndoRedo === 'function' &&
            (typeof undoOeInternal?.isDragLifecycleBusy !== 'function' ||
                undoOeInternal.isDragLifecycleBusy())
        ) {
            await undoOe.prepareForHistoryUndoRedo();
        }
        if (
            typeof undoOe?.flushPendingKeyboardPreviewCommit === 'function' &&
            (typeof undoOe.hasPendingKeyboardPreviewCommit !== 'function' ||
                undoOe.hasPendingKeyboardPreviewCommit())
        ) {
            await undoOe.flushPendingKeyboardPreviewCommit();
        }
        const activeElement = document.activeElement;
        const fontInfoRoot = document.querySelector(
            '#view-fontinfo.focused'
        ) as HTMLElement | null;
        const restoreFontInfoScroll =
            (
                window.fontInfoManager as
                    | {
                          captureScrollPosition?: (
                              root: HTMLElement | null
                          ) => () => void;
                      }
                    | undefined
            )?.captureScrollPosition?.(fontInfoRoot) ?? (() => {});
        if (
            activeElement instanceof HTMLElement &&
            activeElement.classList.contains('fontinfo-axis-map-input')
        ) {
            activeElement.blur();
            restoreFontInfoScroll();
        }
        const bridge = window.patchSyncEngine;
        if (!bridge) {
            clearPendingUndoRedoQueue();
            return false;
        }
        if (
            window.fontManager?.workerCacheUpdatePromise &&
            !window.fontManager?.canPipelineBehindSyncSharedFont?.()
        ) {
            await awaitWorkerCacheUpdateOrReport(
                window.fontManager?.awaitWorkerCacheUpdate?.bind(
                    window.fontManager
                )
            );
        }
        if (window.patchSyncEngine !== bridge) {
            restoreFontInfoScroll();
            clearPendingUndoRedoQueue();
            return false;
        }
        // Always undo/redo the glyph currently being edited.
        // This is the last glyph in glyph stack, passed as glyphName.
        const targetGlyph =
            unwrapAuthoringGlyphName(step.glyphName) ?? undefined;
        const editedGlyphName = getActiveEditedGlyphName() ?? targetGlyph;
        const localUndoRedoContext: LocalUndoRedoVisualContext = {
            rootGlyphName: step.refreshRootGlyphName,
            requestedGlyphName: step.glyphName,
            editedGlyphName,
            layerId: step.drawingId ?? null
        };
        const committedGenerationBefore = committedChangeRefreshGeneration;
        runState.context = localUndoRedoContext;
        let appliedChange: ReturnType<PatchSyncEngine['undo']>;
        try {
            appliedChange =
                step.action === 'redo'
                    ? bridge.redo(
                          targetGlyph,
                          step.drawingId,
                          step.historyTargetKey,
                          step.surface
                      )
                    : bridge.undo(
                          targetGlyph,
                          step.drawingId,
                          step.historyTargetKey,
                          step.surface
                      );
        } catch (error) {
            runState.context = null;
            restoreFontInfoScroll();
            reportRefusedEdit(error);
            clearPendingUndoRedoQueue();
            return false;
        }
        if (!appliedChange) {
            runState.context = null;
            restoreFontInfoScroll();
            return true;
        }
        restoreFontInfoScroll();
        if (committedChangeRefreshGeneration !== committedGenerationBefore) {
            await committedChangeRefreshQueue;
            runState.context = null;
            return true;
        }
        runState.context = null;
        const historyItem =
            appliedChange.historyItem as HistoryStackItem | null;
        const fallbackEntries = getFallbackUndoRedoCommittedEntries(
            historyItem,
            step.action,
            localUndoRedoContext
        );
        if (!fallbackEntries.length) return true;
        await handleCommittedChangeRefresh(fallbackEntries, 'local', {
            localUndoRedoContext
        });
        return true;
    };
    return enqueueBridgeSync(async () => {
        let current: PendingUndoRedoRequest | null = {
            action,
            glyphName,
            refreshRootGlyphName,
            drawingId,
            historyTargetKey,
            surface,
            resolve: () => {}
        };
        try {
            while (current && undoRedoLifecycleState === runState) {
                let shouldContinue = false;
                try {
                    shouldContinue = await executeSingleUndoRedo(current);
                } finally {
                    current.resolve();
                }
                if (!shouldContinue || undoRedoLifecycleState !== runState)
                    break;
                current = pendingUndoRedoQueue.shift() ?? null;
            }
        } finally {
            runState.context = null;
            if (undoRedoLifecycleState === runState) {
                undoRedoLifecycleState = { kind: 'idle' };
                clearPendingUndoRedoQueue();
            }
        }
    });
}

// Expose globally for non-module code (keyboard-navigation.ts IIFE)
window.syncRustCacheAndRefreshCanvas =
    syncRustCacheAndRefreshCanvas as Window['syncRustCacheAndRefreshCanvas'];
window.runBridgeUndoRedo = runBridgeUndoRedo;
window.getCommittedChangeRefreshPromise = getCommittedChangeRefreshPromise;

function isSyncWindow(): boolean {
    return isLinkedPeerSnapshotSearch(window.location.search);
}

let linkedPeerBootstrapActive = false;
let linkedPeerOpenDetail: {
    path: string;
    sourcePlugin: FilesystemPlugin | null;
} | null = null;

let activeCascadePreviewHostDispose: (() => void) | null = null;
let activePendingUnifiedWorkerBatches: Map<string, unknown> | null = null;

type BridgeBootstrapWindow = Window & {
    remoteCascadePreview?: RemoteCascadePreview;
};

/**
 * Tear down any existing PatchSyncEngine / WindowSync before loading a new font.
 */
function destroyExisting(): void {
    activePendingUnifiedWorkerBatches = null;
    resetCommittedUiRefreshCoalescer();
    resetUndoRedoContextStickyState();
    resetBridgeLifecycleStates();
    activeCascadePreviewHostDispose?.();
    activeCascadePreviewHostDispose = null;
    const bridgeWin = window as BridgeBootstrapWindow;
    if (bridgeWin.remoteCascadePreview) {
        bridgeWin.remoteCascadePreview.destroy();
        delete bridgeWin.remoteCascadePreview;
    }
    if (window.windowSync) {
        window.windowSync.destroy();
        window.windowSync = undefined;
    }
    if (window.patchSyncEngine) {
        window.patchSyncEngine.destroy();
        window.patchSyncEngine = undefined;
        window.changeBridge = undefined;
    }
}

function initializeBridge(detail: FontModelReadyDetail): void {
    if (
        detail?.linkedSnapshot &&
        linkedPeerBootstrapActive &&
        window.patchSyncEngine &&
        window.windowSync
    ) {
        linkedPeerBootstrapActive = false;
        return;
    }
    if (!detail?.babelfontData) return;
    destroyExisting();
    const bridge = new PatchSyncEngine(window.windowRole?.instanceId);
    bridge.setTransactionFinalizer((operations, context) => {
        const recomposition = buildCascadingRecompositionOperations(
            bridge,
            operations
        );
        const features = featureGeneratorEngine.buildDerivedOperations(
            [...operations, ...recomposition],
            { label: context.label, intents: context.intents }
        );
        const kerningGroups = buildDerivedKerningGroupOperations(
            [...operations, ...recomposition, ...features],
            { label: context.label }
        );
        return [...recomposition, ...features, ...kerningGroups];
    });
    window.patchSyncEngine = bridge;
    window.changeBridge = bridge;
    const bridgeWin = window as BridgeBootstrapWindow;
    const pendingBootstrap = consumePendingCloudBridgeBootstrap();
    if (pendingBootstrap?.skipRebindMerge) {
        markBridgeSkipRebindMerge(bridge);
    }
    const bootstrapDocuments = pendingBootstrap?.documents;
    const bootstrapPrehydratedGlyphs = pendingBootstrap?.prehydratedGlyphs;
    const bootstrapState = pendingBootstrap?.state;
    const bootstrapChangeLog = pendingBootstrap?.changeLog;
    // Taken before anything can fail, like the bootstrap documents: a load
    // that fails must not hand them to the next font's open.
    const sparseWorkingGlyphIds = pendingBootstrap?.sparseSession
        ? pendingBootstrap.sparseSession.workingGlyphIds
        : null;
    // Called after _syncJsonFromYDoc in undo/redo/remote.
    // Rebuilds the Font model from the already-patched babelfontData.
    // babelfontJson is marked stale and rebuilt lazily:
    //   • For drawing-scoped undo/redo, syncRustCacheAndRefreshCanvas uses the
    //     incremental drawing-update batch path which reads directly from the model
    //     (no babelfontJson needed).
    //   • The forceFullRustSync/storeFontJson fallback has been eliminated —
    //     the worker's seedYdoc handler (init_ydoc_from_state) populates all
    //     caches from binary Yjs state, and incremental replay-target or
    //     selected-drawing paths handle all post-edit/undo/redo cache refreshes.
    //   • For the next full compile, compileEditingFont rebuilds babelfontJson
    //     via syncBabelfontJsonFromCurrentModel() before invoking fontc.
    bridge.onAfterSync((options) => {
        const fm = window.fontManager;
        if (!fm?.currentFont) return;
        // Reset compilation state so next compile is a clean full build
        fm.clearEditingCompileContext?.();
        // Mark babelfontJson as stale; it will be rebuilt lazily (see comment above).
        fm.pendingBabelfontJsonSyncAfterDrag = true;
        // CT-29: Drawing-scoped undo/redo already patched babelfontData and
        // synced the touched drawings into the live fontModel in place.
        if (options?.drawingScoped === true && fm.currentFont.fontModel) return;
        // Prehydrated cloud bootstrap adopted the exact RustDoc handle that
        // `fm.currentFont.fontModel` already wraps; skip the redundant second
        // `Font.fromData()` + synchronous `fontModelSync` storm.
        if (
            options?.skipFontModelRebuild === true &&
            fm.currentFont.fontModel &&
            getRustDocHandle(fm.currentFont.babelfontData) ===
                fm.currentFont.fontModel.docHandle
        )
            return;
        const prevModel = fm.currentFont.fontModel;
        // PM-151 / PM-159 / PM-304: Outline-unaffected metadata/kerning/feature/
        // instance/catalog syncs already patched babelfontData in place (and Font
        // getters read live from _doc()); skip rebuilding Font.fromData and tag
        // fontModelSync.
        if (prevModel && options?.syncedEntries?.length) {
            const flatEntries = flattenCommittedSemanticEntries(
                options.syncedEntries
            );
            const catalogOnlyNoGlyphMutation =
                options.catalogMutatedGlyphs !== true &&
                flatEntries.length > 0 &&
                flatEntries.every((entry) => {
                    const segs = getPathSegments(entry.path ?? '');
                    return (
                        segs[0] === 'glyphCatalog' ||
                        segs[0] === 'codepointIndex'
                    );
                });
            if (
                (catalogOnlyNoGlyphMutation ||
                    (!syncedEntriesTouchGlyphTopology(options.syncedEntries) &&
                        !committedEntriesTouchAxes(options.syncedEntries))) &&
                flatEntries.length > 0 &&
                flatEntries.every(isOverviewOutlineUnaffectedEntry)
            ) {
                const kerningOnly = flatEntries.every((entry) => {
                    const p = entry.path ?? '';
                    return (
                        isStationKerningPath(p) ||
                        pathTouchesRtlKerningFormatSpecific(p)
                    );
                });
                window.dispatchEvent(
                    new CustomEvent('fontModelSync', {
                        detail: {
                            outlineUnaffected: true,
                            ...(kerningOnly ? { kerningOnly: true } : undefined)
                        }
                    })
                );
                return;
            }
        }
        // PM-243: Drawing-content-only syncs on a live RustDoc-backed Font
        // already patched babelfontData in place; invalidate layout caches on
        // touched glyphs + component dependents without rebuilding
        // Font.fromData (preserving wrapper identity & caches on undo/redo).
        const liveDocHandle = getRustDocHandle(fm.currentFont.babelfontData);
        if (
            prevModel &&
            liveDocHandle !== null &&
            prevModel.docHandle === liveDocHandle &&
            options?.syncedEntries?.length &&
            !committedEntriesTouchAxes(options.syncedEntries) &&
            !entriesTouchMasters(options.syncedEntries)
        ) {
            const flatEntries = flattenCommittedSemanticEntries(
                options.syncedEntries
            );
            let touchedComponentRefs = false;
            let touchedMetricsKeyMetadata = false;
            let touchedDrawingSet = false;
            const isDrawingContentOnly =
                flatEntries.length > 0 &&
                flatEntries.every((entry) => {
                    if (entry.glyphRenames?.length) return false;
                    const p = entry.path ?? '';
                    if (!p) return false;
                    if (isSidebearingKeyMetadataPath(p)) {
                        touchedMetricsKeyMetadata = true;
                        return true;
                    }
                    const segs = getPathSegments(p);
                    if (
                        segs[0] !== 'glyphs' ||
                        segs.length < 4 ||
                        segs[2] !== 'layers' ||
                        !segs[1]
                    )
                        return false;
                    // PM-347: Allow drawing add/remove on existing glyphs in
                    // place (invalidating the glyph's drawing wrapper cache)
                    // instead of triggering a full Font.fromData() rebuild.
                    if (
                        segs.length === 4 &&
                        (entry.op === 'add' || entry.op === 'remove')
                    ) {
                        if (!prevModel.findGlyph(String(segs[1]))) return false;
                        touchedDrawingSet = true;
                        touchedComponentRefs = true;
                        touchedMetricsKeyMetadata = true;
                        return true;
                    }
                    if (changesComponentReferences(entry))
                        touchedComponentRefs = true;
                    return true;
                });
            if (isDrawingContentOnly) {
                const changedGlyphNames = collectChangedGlyphNamesFromEntries(
                    options.syncedEntries
                );
                if (touchedDrawingSet) {
                    for (const name of changedGlyphNames) {
                        const glyph = prevModel.findGlyph(name) as
                            | ({
                                  _evictDrawingWrappersCache?: () => void;
                              } & ReturnType<typeof prevModel.findGlyph>)
                            | undefined;
                        glyph?._evictDrawingWrappersCache?.();
                    }
                }
                if (touchedMetricsKeyMetadata) {
                    prevModel.invalidateMetricsKeyDependencyEntries?.();
                }
                if (
                    touchedComponentRefs &&
                    typeof prevModel.invalidateReverseComponentIndexForGlyphs ===
                        'function'
                ) {
                    prevModel.invalidateReverseComponentIndexForGlyphs([
                        ...changedGlyphNames
                    ]);
                }
                const dependentGlyphNames =
                    typeof prevModel.collectComponentDependentGlyphs ===
                    'function'
                        ? prevModel.collectComponentDependentGlyphs(
                              changedGlyphNames
                          )
                        : [];
                const metricsDependentGlyphNames =
                    touchedMetricsKeyMetadata &&
                    typeof prevModel.collectMetricsKeyDependentGlyphs ===
                        'function'
                        ? prevModel.collectMetricsKeyDependentGlyphs(
                              changedGlyphNames
                          )
                        : [];
                const invalidateNames = new Set<string>([
                    ...changedGlyphNames,
                    ...dependentGlyphNames,
                    ...metricsDependentGlyphNames
                ]);
                for (const name of invalidateNames) {
                    const glyph = prevModel.findGlyph(name);
                    if (!glyph) continue;
                    for (const d of glyph.drawings || []) {
                        d.invalidateLayoutCache();
                    }
                }
                window.dispatchEvent(
                    new CustomEvent('fontModelSync', {
                        detail: {
                            drawingContentOnly: true,
                            ...(touchedDrawingSet
                                ? { drawingSetChanged: true }
                                : {})
                        }
                    })
                );
                return;
            }
        }
        // Rebuild Font model from the patched babelfontData
        const nextModel = Font.fromData(fm.currentFont.babelfontData);
        if (
            prevModel &&
            options?.syncedEntries?.length &&
            !syncedEntriesTouchGlyphTopology(options.syncedEntries)
        )
            nextModel.carryPureTopologyCachesFrom(prevModel);
        fm.currentFont.fontModel = nextModel;
        window.currentFontModel = nextModel;
        window.dispatchEvent(new CustomEvent('fontModelSync'));
    });
    // Wire dirty marking: when PatchSyncEngine records a change, also mark
    // the font as unsaved. The committed-change funnel owns editing compile
    // requests so every request carries packet-explicit context.
    bridge.onDirty((entries) => {
        const fontManager = window.fontManager;
        if (fontManager?.currentFont) {
            // A compile already in flight must still rerun on the new data.
            fontManager.currentFont.markDirty(undefined, {
                requestEditingCompile: false,
                keepPendingCompile: true,
                change: entries
            });
            void fontManager.updateDirtyIndicator();
            window.saveButton?.updateButtonState?.();
        }
    });
    // Collect what each commit changed, so that saving a folder source
    // (.ufo, .glyphspackage) rewrites only those files. `onDirty` names an
    // edit’s changes too; this one also hears of commits that are no edit. A
    // reload takes its own entries back (`reloadGlyphs`, `matchSource`); its
    // undo carries the same source and must be saved.
    bridge.onCommittedChange((entries, context) => {
        if (
            context.uiBatch?.sharedEntries &&
            context.origin === 'local' &&
            context.uiBatch.index > 0
        ) {
            return;
        }
        const { currentFont } = window.fontManager ?? {};
        currentFont?.documentState.changes.recordEntries(entries);
    });
    // Rules made on the canvas, kerning groups and others write feature code.
    bridge.onCommittedChange((entries) => {
        const touchesFeatures = entries.some(
            (entry) => getPathSegments(entry.path ?? '')[0] === 'features'
        );
        if (touchesFeatures) window.fontInfoManager?.refreshFeatureCode?.();
    });
    // A glyph that uses a moved name as a component looks different, though no
    // entry names it. Runs once the model is rebuilt; the overview then waits
    // for the worker itself.
    const movedGlyphNames = new Set<string>();
    bridge.onCommittedChange((_entries, context) => {
        if (!context.movedGlyphNames?.length) return;
        if (!movedGlyphNames.size) {
            queueMicrotask(() => {
                const names = [...movedGlyphNames];
                movedGlyphNames.clear();
                if (window.patchSyncEngine !== bridge) return;
                void refreshGlyphOverviewFromGlyphNames(names, {
                    fallbackToFullRender: false,
                    skipComponentDependentExpansion:
                        window.glyphOverviewInstance?.isOverviewHidden?.() ===
                        true
                }).catch(logRefreshFailure);
            });
        }
        for (const name of context.movedGlyphNames) movedGlyphNames.add(name);
    });
    let latestWorkerForward: Promise<void> = Promise.resolve();
    let lastSharedUiBatchId: string | null = null;
    let lastSharedUiBatchSkipped = false;
    const dispatchCommittedUiRefresh = (refresh: {
        entries: ChangeLogEntry[];
        origin: CommittedChangeOrigin;
        workerForwards: Promise<void>[];
        undo?: LocalUndoRedoVisualContext;
    }): void => {
        if (
            refresh.origin === 'remote' &&
            isCatchUpOnlyCommittedPacket(refresh.entries)
        ) {
            enqueueCatchUpRefresh(refresh.entries, refresh.workerForwards);
            return;
        }
        const localCompileContext =
            refresh.origin === 'local'
                ? resolveLocalCommittedCompileContext(refresh.entries)
                : undefined;
        enqueueCommittedChangeRefresh(() =>
            handleCommittedChangeRefresh(refresh.entries, refresh.origin, {
                awaitWorkerSync: () =>
                    awaitWorkerReadyForRefresh(refresh.workerForwards),
                canPipelineWorkerSync: true,
                ...(localCompileContext ? { localCompileContext } : {}),
                ...(refresh.undo ? { localUndoRedoContext: refresh.undo } : {})
            })
        ).catch(logRefreshFailure);
    };
    // Route committed local and remote Yjs packets through one serialized
    // post-commit reaction funnel. Local edits enter immediately after the
    // authoritative Yjs packet is emitted; remote edits enter after apply.
    // YJS_ONLY: This funnel processes Yjs binary updates, not full
    // JSON. Entries carry workerReplayTargets for incremental drawing cache updates.
    bridge.onCommittedChange((allEntries, context) => {
        // Consume and reset so a subsequent localOnly or rename-partial commit
        // never inherits a stale (or previously rejected) worker forward.
        const workerForward = latestWorkerForward;
        latestWorkerForward = Promise.resolve();
        // Font-deps packets and glyph-revision stamps are derived data:
        // nothing to refresh or compile. A revision stamp only announces a
        // glyph edit; the glyph’s own packet or its catch-up carries it, and
        // compiling on the stamp alone would build from the old outline.
        const isCatalogDoc =
            typeof context.documentId === 'string' &&
            catalogBucketOfDocument(context.documentId) !== null;
        // When every packet in a local uiBatch carries the exact same commit
        // `allEntries` (e.g. bulk add/remove station), filter and mark AutoQA
        // once on the first non-catalog shard and only collect `workerForward`
        // on the remaining shards. Per-document batches (normal multi-glyph
        // commits, undo/redo, stranded outboxes) carry distinct entries per
        // shard and must filter and accumulate every shard.
        if (
            context.origin === 'local' &&
            context.uiBatch?.sharedEntries &&
            !isCatalogDoc &&
            lastSharedUiBatchId === context.uiBatch.id
        ) {
            const refresh = takeCommittedUiRefresh(
                [],
                context.origin,
                context.uiBatch,
                workerForward,
                undefined,
                { skipped: lastSharedUiBatchSkipped }
            );
            if (refresh) {
                lastSharedUiBatchId = null;
                dispatchCommittedUiRefresh(refresh);
            }
            return;
        }
        const isCloudCatalogEntry = (entry: ChangeLogEntry): boolean => {
            if (entry.compileChangeSource === 'cloud-catalog' || isCatalogDoc)
                return true;
            const root = getPathSegments(entry.path ?? '')[0];
            return root === 'glyphCatalog' || root === 'codepointIndex';
        };
        const entries = allEntries.filter(
            (entry) =>
                entry.path !== FONT_DEPS_ENTRY_PATH &&
                !isGlyphRevisionPath(entry.path) &&
                !isEditorTabsFormatSpecificPath(entry.path) &&
                entry.compileChangeSource !== 'editor-tabs' &&
                entry.compileChangeSource !== 'editor-tabs-passive' &&
                !(!context.catalogMutatedGlyphs && isCloudCatalogEntry(entry))
        );
        const skipped = allEntries.length > 0 && entries.length === 0;
        if (
            context.origin === 'local' &&
            context.uiBatch?.sharedEntries &&
            !isCatalogDoc
        ) {
            lastSharedUiBatchId = context.uiBatch.id;
            lastSharedUiBatchSkipped = skipped;
        }
        if (!skipped) markAutoQaGlyphsFromCommittedEntries(entries);
        const localUndoRedoContext =
            !skipped &&
            context.origin === 'local' &&
            undoRedoLifecycleState.kind === 'running' &&
            undoRedoLifecycleState.context
                ? undoRedoLifecycleState.context
                : undefined;
        if (localUndoRedoContext && undoRedoLifecycleState.kind === 'running')
            undoRedoLifecycleState.context = null;
        const refresh = takeCommittedUiRefresh(
            entries,
            context.origin,
            context.uiBatch,
            workerForward,
            localUndoRedoContext,
            { skipped }
        );
        if (!refresh) {
            // All shards of a uiBatch emit synchronously in one loop. If a
            // later shard throws mid-commit, flush already-emitted actionable
            // shards on the microtask so the UI refreshes and the map never leaks.
            const batchId = context.uiBatch?.id;
            if (batchId) {
                queueMicrotask(() => {
                    const partial = flushCommittedUiBatch(batchId);
                    if (partial) dispatchCommittedUiRefresh(partial);
                });
            }
            return;
        }
        dispatchCommittedUiRefresh(refresh);
    });
    // Main names a fresh channel for this document; a linked window joins
    // main's from its URL (one without it finds no main and latches).
    const channelName =
        (isSyncWindow() && linkedWindowSyncChannel(window.location.search)) ||
        createWindowSyncChannelName();
    const fontData = detail.babelfontData as Record<
        string,
        ReturnType<typeof JSON.parse>
    >;
    const syncWindow = isSyncWindow();
    const hasBootstrapDocuments = Boolean(bootstrapDocuments?.length);
    const hasBootstrapState = Boolean(
        bootstrapState && bootstrapState.length > 0
    );
    if (syncWindow || hasBootstrapDocuments || hasBootstrapState) {
        // Sync (secondary) window: prefer the peer's live Y.Doc, but keep any
        // cloud HTTP hydrate we already downloaded so the UI is not empty
        // while the BroadcastChannel handshake completes.
        bridge.setFontJson(fontData);
        if (hasBootstrapDocuments)
            bridge.applyDocumentSetState(
                bootstrapDocuments!,
                bootstrapPrehydratedGlyphs
                    ? { prehydratedGlyphs: bootstrapPrehydratedGlyphs }
                    : undefined
            );
        else if (hasBootstrapState) bridge.applyFullState(bootstrapState!);
        if (!syncWindow && bootstrapChangeLog?.length)
            bridge.importChangeLog(bootstrapChangeLog);
    } else {
        // Primary window: populate Y.Doc from loaded font data.
        const initJsonSpanId = timelineSpanStart('font.bridge.initFromJson');
        bridge.initFromJson(fontData);
        timelineSpanEnd(initJsonSpanId);
    }
    const localSparseBootstrap = (
        detail as {
            localSparseBootstrap?: {
                workingGlyphIds: string[];
                fontDeps: import('./filesystem-plugins/cloud-font-deps').FontDepsIndex;
            };
        }
    ).localSparseBootstrap;
    if (localSparseBootstrap) {
        // Handed-over documents have the edges, those of unsaved edits too.
        if (!hasBootstrapDocuments)
            bridge.seedFontDepsFromIndex(localSparseBootstrap.fontDeps);
        bridge.beginSparseWorkingSet(localSparseBootstrap.workingGlyphIds);
    } else if (sparseWorkingGlyphIds)
        bridge.beginSparseWorkingSet(sparseWorkingGlyphIds);
    // ── Wire Yjs updates → Rust compilation worker ───────────────────────
    // Every local edit and remote change emits a small binary Yjs update.
    // Forward it to the WASM worker so the Rust Y.Doc + CANONICAL_JSON_CACHE
    // stay current without the expensive full-JSON round-trip.
    // YJS_ONLY: Binary Yjs update forwarded to worker — no full JSON
    // crossing. changedGlyphs hint enables targeted Rust-side cache patching.
    // The worker's Y.Docs must see every byte of each document's history, in
    // order: every packet is forwarded as it comes. Every packet carries
    // entries (the engine describes one without entries of its own as its
    // whole document), so none is held back.
    const scheduleWorkerDocumentReplace = (
        documentId: string,
        state: Uint8Array
    ) => {
        // Keep JS-side fused preview staging in lockstep with Rust's
        // replaceYdocDocuments rebuild, which clears PREVIEW_OVERLAY.
        window.fontManager?.clearPendingFusedPreviewOverlay?.();
        // Read the document when the replace runs, not now: updates forwarded
        // in between must not be overwritten by this older snapshot.
        const readCurrent = () => bridge.encodeDocumentState(documentId);
        fontCompilation.scheduleReplaceWorkerDocument(
            documentId,
            state,
            readCurrent
        );
        if (fullFontCompilation.hasSeededWorkerDocuments()) {
            fullFontCompilation.scheduleReplaceWorkerDocument(
                documentId,
                state.length ? state.slice() : new Uint8Array(0),
                readCurrent
            );
        }
    };
    bridge.setWorkerDocumentReplaceCallback(scheduleWorkerDocumentReplace, {
        lazyState: true
    });
    const pendingCatchUp = {
        overviewGlyphNames: new Set<string>(),
        firstTimeGlyphNames: new Set<string>(),
        glyphRemoved: false,
        glyphOrderChanged: false,
        layoutKeysRequireRecompile: false,
        scheduled: false
    };
    const resetPendingCatchUp = () => {
        pendingCatchUp.overviewGlyphNames.clear();
        pendingCatchUp.firstTimeGlyphNames.clear();
        pendingCatchUp.glyphRemoved = false;
        pendingCatchUp.glyphOrderChanged = false;
        pendingCatchUp.layoutKeysRequireRecompile = false;
        pendingCatchUp.scheduled = false;
    };
    bridge.setCatchUpReconciliationCallback((event) => {
        scheduleWorkerDocumentReplace(event.documentId, new Uint8Array(0));
        if (
            typeof fontCompilation.awaitWorkerDocumentReadyForCompile !==
            'function'
        ) {
            return;
        }
        // Font-core and layout documents name glyphs that came, went or were
        // renamed: those that use them look different.
        if (event.kind === 'glyph' || !event.firstTimeHydration) {
            for (const name of event.affectedGlyphNames) {
                if (name) pendingCatchUp.overviewGlyphNames.add(name);
            }
        }
        if (event.kind === 'glyph') {
            const glyphName = bridge.glyphNameForId?.(
                event.documentId.slice('glyph:'.length)
            );
            if (glyphName) pendingCatchUp.overviewGlyphNames.add(glyphName);
            if (event.firstTimeHydration) {
                for (const name of event.affectedGlyphNames) {
                    if (name) pendingCatchUp.firstTimeGlyphNames.add(name);
                }
                if (glyphName)
                    pendingCatchUp.firstTimeGlyphNames.add(glyphName);
            }
        }
        if (event.topology.glyphRemoved.length > 0) {
            pendingCatchUp.glyphRemoved = true;
        }
        if (event.topology.glyphOrderChanged) {
            pendingCatchUp.glyphOrderChanged = true;
        }
        if (
            event.topology.layoutKeysChanged.includes('features') ||
            event.topology.layoutKeysChanged.includes('masters')
        ) {
            pendingCatchUp.layoutKeysRequireRecompile = true;
        }
        const needsFollowUp =
            pendingCatchUp.overviewGlyphNames.size > 0 ||
            pendingCatchUp.glyphRemoved ||
            pendingCatchUp.glyphOrderChanged ||
            pendingCatchUp.layoutKeysRequireRecompile;
        if (!needsFollowUp || pendingCatchUp.scheduled) return;
        pendingCatchUp.scheduled = true;
        void fontCompilation
            .awaitWorkerDocumentReadyForCompile()
            .then(() => {
                if (window.patchSyncEngine !== bridge) {
                    resetPendingCatchUp();
                    return;
                }
                const overviewGlyphNames = [
                    ...pendingCatchUp.overviewGlyphNames
                ];
                const firstTimeGlyphNames = [
                    ...pendingCatchUp.firstTimeGlyphNames
                ];
                const needsRecompile =
                    pendingCatchUp.glyphRemoved ||
                    pendingCatchUp.glyphOrderChanged ||
                    pendingCatchUp.layoutKeysRequireRecompile ||
                    (firstTimeGlyphNames.length > 0 &&
                        firstTimeHydratedGlyphsAffectEditingSubset(
                            firstTimeGlyphNames
                        ));
                resetPendingCatchUp();
                return enqueueCommittedChangeRefresh(async () => {
                    if (window.patchSyncEngine !== bridge) return;
                    if (overviewGlyphNames.length > 0) {
                        void refreshGlyphOverviewFromGlyphNames(
                            overviewGlyphNames,
                            { fallbackToFullRender: false }
                        );
                    }
                    if (
                        needsRecompile &&
                        window.fontManager?.currentFont &&
                        window.fontManager.sparseHydrationState?.kind !==
                            'hydrating'
                    ) {
                        window.fontManager.bumpSparseTopologyVersion?.();
                        await requestCommittedEditingFontCompile(
                            CATCH_UP_COMPILE_SOURCE,
                            null,
                            {
                                triggerNow: true,
                                skipDeferredFull: true,
                                waitForCompletion: true
                            }
                        );
                    }
                });
            })
            .catch((error) => {
                resetPendingCatchUp();
                logRefreshFailure(error);
            });
    });
    bridge.setWorkerDocumentUnloadCallback((documentIds) => {
        if (!documentIds.length) return;
        (window as any).fontManager?.invalidateSparseHydrationCoverage?.();
        type WorkerDocumentUnloader = {
            unloadWorkerDocuments?: (ids: string[]) => Promise<void>;
        };
        void (
            fontCompilation as WorkerDocumentUnloader
        ).unloadWorkerDocuments?.(documentIds);
        void (
            fullFontCompilation as WorkerDocumentUnloader
        ).unloadWorkerDocuments?.(documentIds);
    });
    type PendingUnifiedWorkerBatch = {
        seen: number;
        count: number;
        hasActionableShard: boolean;
        lastUpdate: Uint8Array;
        lastDocumentId?: string;
        lastGlyphDocumentId?: string;
        changedGlyphs: Set<string>;
        nonGlyphChangeHints: Set<string>;
        drawingTargets: Map<string, WorkerReplayTarget>;
        glyphRenames: Array<{ oldName: string; newName: string }>;
        invalidateLayoutClosure: boolean;
        metaChanged: boolean;
        hasTopologyEntry: boolean;
        hasNonTopologyGlyphEntry: boolean;
        allLocal: boolean;
        microtaskScheduled: boolean;
        completionPromise: Promise<void>;
        resolveCompletion: (p: Promise<void>) => void;
    };
    const pendingUnifiedWorkerBatches = new Map<
        string,
        PendingUnifiedWorkerBatch
    >();
    activePendingUnifiedWorkerBatches = pendingUnifiedWorkerBatches;
    const isPureGlyphCatalogTopologyEntry = (
        entry: ChangeLogEntry
    ): boolean => {
        const path = typeof entry.path === 'string' ? entry.path : '';
        if (!path) return false;
        if (
            path === 'glyphOrder' ||
            path.startsWith('glyphOrder.') ||
            path === FONT_DEPS_ENTRY_PATH ||
            path.startsWith('glyphCatalog.') ||
            isGlyphRevisionPath(path)
        ) {
            return true;
        }
        const segments = getPathSegments(path);
        return (
            segments.length === 2 &&
            segments[0] === 'glyphs' &&
            (entry.op === 'add' || entry.op === 'remove')
        );
    };
    const emitWorkerYjsUpdate = (params: {
        update: Uint8Array;
        changedGlyphs: string[];
        nonGlyphChangeHints: string[];
        drawingTargets: WorkerReplayTarget[];
        glyphRenames: Array<{ oldName: string; newName: string }>;
        invalidateLayoutClosure: boolean;
        documentId?: string;
        skipRestingCheck: boolean;
        glyphTopologyOnly?: boolean;
    }): Promise<void> => {
        const workerUpdateOptions = {
            invalidateLayoutClosure: params.invalidateLayoutClosure,
            nonGlyphChangeHints: params.nonGlyphChangeHints,
            ...(params.glyphRenames.length
                ? { glyphRenames: params.glyphRenames }
                : undefined),
            ...(params.drawingTargets.length
                ? { layerTargets: params.drawingTargets }
                : undefined),
            documentId: params.documentId,
            ...(params.skipRestingCheck
                ? { skipRestingCheck: true }
                : undefined),
            ...(params.glyphTopologyOnly
                ? { glyphTopologyOnly: true }
                : undefined)
        };
        const forwarded =
            window.fontManager?.forwardWorkerYjsUpdate?.(
                params.update,
                params.changedGlyphs,
                workerUpdateOptions
            ) ?? Promise.resolve(false);
        const trackedForward = trackWorkerForward(
            forwarded,
            'Failed to forward a Yjs update to the compile worker'
        );
        // CT-32: In shared-memory unified mode, fontCompilation already
        // publishes SHARED_ACTIVE_FONT for this update; wait for it and
        // pass skipPublish: true so fullFontCompilation only invalidates
        // its worker's derived caches without double-publishing.
        const alreadyPublishingSharedFont =
            Boolean(window.fontManager?.forwardWorkerYjsUpdate) &&
            fontCompilation.isSharedMemoryUnifiedMode?.() === true;
        const fullUsesSharedMemory =
            fullFontCompilation.isSharedMemoryUnifiedMode?.() === true;
        // PM-54b: When fontCompilation runs in shared-memory unified mode
        // (collapsing multi-shard batches into `batch.lastUpdate`) while
        // fullFontCompilation is an isolated on-demand export worker, do not
        // mirror collapsed Yjs bytes into fullFontCompilation (which would
        // cause a ClockGapError). Reset its tracking so the next export or
        // analysis re-seeds cleanly from the bridge.
        if (alreadyPublishingSharedFont && !fullUsesSharedMemory) {
            if (fullFontCompilation.hasSeededWorkerDocuments?.()) {
                if (
                    typeof fullFontCompilation.resetWorkerDocumentTracking ===
                    'function'
                )
                    fullFontCompilation.resetWorkerDocumentTracking();
                else fullFontCompilation.setWorkerCacheDocumentReady?.(false);
            }
            return trackedForward;
        }
        const mirrorUpdate = () =>
            fullFontCompilation.mirrorYjsUpdate({
                update: params.update,
                changedGlyphs: params.changedGlyphs,
                ...workerUpdateOptions,
                ...(alreadyPublishingSharedFont
                    ? { skipPublish: true }
                    : undefined)
            });
        // Queued behind the worker's seed and earlier updates: one it
        // missed would leave every later update of that document pending.
        void (
            alreadyPublishingSharedFont
                ? forwarded.then(() => mirrorUpdate())
                : mirrorUpdate()
        ).catch((error: unknown) => {
            // The worker’s copy is a compile cache; the next compile
            // reads the bridge’s documents whole. The failure itself
            // is shown, never swallowed.
            fullFontCompilation.setWorkerCacheDocumentReady(false);
            reportWorkerDocumentFailure(
                'Failed to mirror Yjs update to full compile worker',
                error
            );
        });
        return trackedForward;
    };
    const flushUnifiedWorkerBatch = (batchId: string): Promise<void> | null => {
        const batch = pendingUnifiedWorkerBatches.get(batchId);
        if (!batch) return null;
        pendingUnifiedWorkerBatches.delete(batchId);
        if (!batch.hasActionableShard) {
            const done = Promise.resolve();
            batch.resolveCompletion(done);
            return done;
        }
        const batchHints = Array.from(batch.nonGlyphChangeHints);
        const isGlyphOrderOnlyBatch =
            (batch.changedGlyphs.size > 0 || batch.hasTopologyEntry) &&
            batch.glyphRenames.length === 0 &&
            !batch.invalidateLayoutClosure &&
            (batchHints.length > 0 ||
                (batch.changedGlyphs.size > 0 &&
                    batch.hasTopologyEntry &&
                    !batch.hasNonTopologyGlyphEntry)) &&
            batchHints.every(
                (h) =>
                    h === 'top-level:glyphOrder' ||
                    h === 'top-level:glyphCatalog' ||
                    h === 'cache-neutral'
            );
        const effectiveDocumentId =
            batch.metaChanged && !isGlyphOrderOnlyBatch
                ? undefined
                : (batch.lastGlyphDocumentId ?? batch.lastDocumentId);
        const glyphTopologyOnly =
            isGlyphOrderOnlyBatch && !batch.hasNonTopologyGlyphEntry;
        const tracked = emitWorkerYjsUpdate({
            update: batch.lastUpdate,
            changedGlyphs: Array.from(batch.changedGlyphs),
            nonGlyphChangeHints: batchHints,
            drawingTargets: Array.from(batch.drawingTargets.values()),
            glyphRenames: batch.glyphRenames,
            invalidateLayoutClosure: batch.invalidateLayoutClosure,
            documentId: effectiveDocumentId,
            skipRestingCheck: batch.allLocal,
            ...(glyphTopologyOnly ? { glyphTopologyOnly: true } : undefined)
        });
        batch.resolveCompletion(tracked);
        return tracked;
    };
    const ensurePendingUnifiedWorkerBatch = (
        uiBatch: CommittedUiBatch,
        update: Uint8Array,
        documentId: string | undefined,
        hasActionableShard: boolean
    ): PendingUnifiedWorkerBatch => {
        let batch = pendingUnifiedWorkerBatches.get(uiBatch.id);
        if (!batch) {
            let resolveCompletion!: (p: Promise<void>) => void;
            const completionPromise = new Promise<void>((resolve, reject) => {
                resolveCompletion = (p) => {
                    void p.then(resolve, reject);
                };
            });
            // Prevent unhandled rejection when no caller awaits this batch.
            completionPromise.catch(() => undefined);
            batch = {
                seen: 0,
                count: uiBatch.count,
                hasActionableShard,
                lastUpdate: update,
                lastDocumentId: documentId,
                changedGlyphs: new Set(),
                nonGlyphChangeHints: new Set(),
                drawingTargets: new Map(),
                glyphRenames: [],
                invalidateLayoutClosure: false,
                metaChanged: false,
                hasTopologyEntry: false,
                hasNonTopologyGlyphEntry: false,
                allLocal: true,
                microtaskScheduled: false,
                completionPromise,
                resolveCompletion
            };
            pendingUnifiedWorkerBatches.set(uiBatch.id, batch);
        }
        return batch;
    };
    bridge.setYjsWorkerCallback(
        (update, changeLogEntries, documentId, options) => {
            const isSharedMemoryUnified =
                fontCompilation.isSharedMemoryUnifiedMode?.() === true;
            // PM-312: Handle multi-document rename batches BEFORE the
            // `font-deps`/`catalog:N` short-circuit so a rename batch whose
            // final shard is a catalog/deps document never drops worker sync.
            if (options?.renameBatch === 'partial') {
                latestWorkerForward = Promise.resolve();
                return;
            }
            if (options?.renameBatch === 'last') {
                let skipSparseTopologyBump = false;
                if (isSharedMemoryUnified) {
                    const glyphRenames = changeLogEntries.flatMap(
                        (entry) => entry.glyphRenames ?? []
                    );
                    const changedGlyphSet = new Set(
                        deriveGlyphNamesFromPaths(
                            changeLogEntries.map((e) => e.path).filter(Boolean)
                        )
                    );
                    for (const rename of glyphRenames) {
                        if (rename?.oldName)
                            changedGlyphSet.add(rename.oldName);
                        if (rename?.newName)
                            changedGlyphSet.add(rename.newName);
                    }
                    const changedGlyphs = Array.from(changedGlyphSet);
                    const renameNonGlyphHints =
                        collectNonGlyphChangeHints(changeLogEntries);
                    const glyphTopologyOnly =
                        glyphRenames.length > 0 &&
                        renameNonGlyphHints.every(
                            (h) =>
                                h === 'top-level:glyphOrder' ||
                                h === 'top-level:glyphCatalog' ||
                                h === 'cache-neutral'
                        );
                    skipSparseTopologyBump =
                        options?.origin === 'local' && glyphTopologyOnly;
                    latestWorkerForward = emitWorkerYjsUpdate({
                        update,
                        changedGlyphs,
                        nonGlyphChangeHints: ['top-level:glyphOrder'],
                        drawingTargets: [],
                        glyphRenames,
                        invalidateLayoutClosure: true,
                        documentId: undefined,
                        skipRestingCheck: options?.origin === 'local',
                        ...(glyphTopologyOnly
                            ? { glyphTopologyOnly: true }
                            : undefined)
                    });
                } else {
                    const reseeded =
                        window.fontManager?.reseedWorkerFromBridge?.(
                            'multi-document glyph rename commit'
                        ) ?? Promise.resolve(false);
                    latestWorkerForward = trackWorkerForward(
                        reseeded,
                        'Failed to reseed the compile worker after a multi-document glyph rename'
                    );
                    if (
                        typeof fullFontCompilation.resetWorkerDocumentTracking ===
                        'function'
                    )
                        fullFontCompilation.resetWorkerDocumentTracking();
                    else
                        fullFontCompilation.setWorkerCacheDocumentReady?.(
                            false
                        );
                }
                if (
                    !skipSparseTopologyBump &&
                    bridge.hasSparseWorkingSet?.() === true
                )
                    window.fontManager?.bumpSparseTopologyVersion?.();
                return;
            }
            // PM-263 / PM-294 / PM-312: In shared-memory unified mode,
            // `font-deps` and `catalog:N` shards are cloud projections never
            // read by the compile worker; short-circuit before computing hints
            // or calling `emitWorkerYjsUpdate`, while still accounting for the
            // shard in `pendingUnifiedWorkerBatches` so `canPipelineCompile`
            // stays true.
            if (
                isSharedMemoryUnified &&
                (documentId === FONT_DEPS_DOCUMENT_ID ||
                    (typeof documentId === 'string' &&
                        catalogBucketOfDocument(documentId) !== null))
            ) {
                if (
                    options?.origin !== 'local' &&
                    bridge.hasSparseWorkingSet?.() === true
                )
                    window.fontManager?.bumpSparseTopologyVersion?.();
                const shortCircuitUiBatch = options?.uiBatch;
                if (shortCircuitUiBatch && shortCircuitUiBatch.count > 1) {
                    const batch = ensurePendingUnifiedWorkerBatch(
                        shortCircuitUiBatch,
                        update,
                        documentId,
                        false
                    );
                    batch.seen += 1;
                    if (options?.origin !== 'local') batch.allLocal = false;
                    if (batch.seen >= batch.count) {
                        latestWorkerForward =
                            flushUnifiedWorkerBatch(shortCircuitUiBatch.id) ??
                            Promise.resolve();
                    } else {
                        latestWorkerForward = batch.completionPromise;
                        if (!batch.microtaskScheduled) {
                            batch.microtaskScheduled = true;
                            const batchId = shortCircuitUiBatch.id;
                            queueMicrotask(() => {
                                if (window.patchSyncEngine !== bridge) return;
                                flushUnifiedWorkerBatch(batchId);
                            });
                        }
                    }
                    return;
                }
                latestWorkerForward = Promise.resolve();
                return;
            }
            // Extract affected glyph names from the change-log entries so Rust can
            // perform a targeted partial update instead of a full JSON rebuild.
            // ChangeLogEntry.path uses dot-delimited format: "glyphs.A.layers.uuid.shapes.0.nodes"
            const changedGlyphs = deriveGlyphNamesFromPaths(
                changeLogEntries.map((e) => e.path).filter(Boolean)
            );
            const nonGlyphChangeHints =
                collectNonGlyphChangeHints(changeLogEntries);
            const drawingTargets =
                collectWorkerDrawingTargetsFromChangeLogEntries(
                    changeLogEntries
                );
            const glyphRenames = changeLogEntries.flatMap(
                (entry) => entry.glyphRenames
            );
            const invalidateLayoutClosure =
                shouldInvalidateLayoutClosureForCommittedEntries(
                    changeLogEntries
                );
            const isGlyphRevisionOnly =
                changeLogEntries.length > 0 &&
                changeLogEntries.every((e) => isGlyphRevisionPath(e.path));
            const hasTopologyNonGlyphHint =
                nonGlyphChangeHints.some(
                    (h) =>
                        h === 'feature-code' ||
                        h === 'top-level:glyphCatalog' ||
                        h === 'top-level:glyphOrder' ||
                        h === 'top-level:font'
                ) ||
                changeLogEntries.some((e) => e.path === FONT_DEPS_ENTRY_PATH);
            if (
                bridge.hasSparseWorkingSet?.() === true &&
                shouldBumpSparseTopologyVersionForWorkerUpdate({
                    bridge,
                    documentId,
                    changeLogEntries,
                    invalidateLayoutClosure,
                    glyphRenamesLength: glyphRenames.length,
                    hasTopologyNonGlyphHint,
                    origin: options?.origin,
                    nonGlyphChangeHints
                })
            ) {
                window.fontManager?.bumpSparseTopologyVersion?.();
            }
            // PM-34: In shared-memory unified mode, the compile workers hold no
            // Y.Docs and read SHARED_ACTIVE_FONT directly. Coalesce multi-shard
            // uiBatch commits into a single worker sync + mirror invalidation.
            const uiBatch = options?.uiBatch;
            if (isSharedMemoryUnified && uiBatch && uiBatch.count > 1) {
                const batch = ensurePendingUnifiedWorkerBatch(
                    uiBatch,
                    update,
                    documentId,
                    true
                );
                batch.hasActionableShard = true;
                batch.seen += 1;
                batch.lastUpdate = update;
                batch.lastDocumentId = documentId;
                if (
                    typeof documentId === 'string' &&
                    documentId.startsWith('glyph:')
                )
                    batch.lastGlyphDocumentId = documentId;
                const isCacheNeutralShard =
                    isGlyphRevisionOnly ||
                    documentId === FONT_DEPS_DOCUMENT_ID ||
                    (typeof documentId === 'string' &&
                        catalogBucketOfDocument(documentId) !== null);
                for (const glyphName of changedGlyphs)
                    batch.changedGlyphs.add(glyphName);
                // CW-22: Cache-neutral shards (e.g. `catalog:*`, `font-deps`,
                // revision-only) must not pollute `batch.nonGlyphChangeHints`,
                // which would otherwise force `metaChanged = true` and bypass
                // `splice_cmap_into_ttf` on codepoint edits.
                if (!isCacheNeutralShard) {
                    for (const hint of nonGlyphChangeHints)
                        batch.nonGlyphChangeHints.add(hint);
                    if (changeLogEntries.length > 0) {
                        if (
                            changeLogEntries.every(
                                isPureGlyphCatalogTopologyEntry
                            )
                        ) {
                            batch.hasTopologyEntry = true;
                        } else {
                            batch.hasNonTopologyGlyphEntry = true;
                        }
                    }
                }
                for (const target of drawingTargets) {
                    batch.drawingTargets.set(
                        `${target.glyphName}\0${target.layerId}`,
                        target
                    );
                }
                if (glyphRenames.length)
                    batch.glyphRenames.push(...glyphRenames);
                if (invalidateLayoutClosure)
                    batch.invalidateLayoutClosure = true;
                const isPureTopologyShard =
                    changeLogEntries.length > 0 &&
                    changeLogEntries.every(isPureGlyphCatalogTopologyEntry);
                const isGlyphOrderOnlyShard =
                    (changedGlyphs.length > 0 || isPureTopologyShard) &&
                    glyphRenames.length === 0 &&
                    !invalidateLayoutClosure &&
                    nonGlyphChangeHints.length > 0 &&
                    nonGlyphChangeHints.every(
                        (h) =>
                            h === 'top-level:glyphOrder' ||
                            h === 'top-level:glyphCatalog' ||
                            h === 'cache-neutral'
                    );
                const isPureGlyphOnlyShard =
                    changedGlyphs.length > 0 &&
                    glyphRenames.length === 0 &&
                    nonGlyphChangeHints.every((h) => h === 'cache-neutral') &&
                    typeof documentId === 'string' &&
                    documentId.startsWith('glyph:');
                const shardMetaChanged =
                    !isCacheNeutralShard &&
                    !isGlyphOrderOnlyShard &&
                    !isPureGlyphOnlyShard &&
                    (invalidateLayoutClosure ||
                        nonGlyphChangeHints.some(
                            (h) => h !== 'cache-neutral'
                        ) ||
                        glyphRenames.length > 0 ||
                        !documentId ||
                        (!documentId.startsWith('glyph:') &&
                            !documentId.startsWith('catalog:')));
                if (shardMetaChanged) batch.metaChanged = true;
                if (options?.origin !== 'local') batch.allLocal = false;
                if (batch.seen >= batch.count) {
                    latestWorkerForward =
                        flushUnifiedWorkerBatch(uiBatch.id) ??
                        Promise.resolve();
                } else {
                    latestWorkerForward = batch.completionPromise;
                    if (!batch.microtaskScheduled) {
                        batch.microtaskScheduled = true;
                        const batchId = uiBatch.id;
                        queueMicrotask(() => {
                            if (window.patchSyncEngine !== bridge) return;
                            flushUnifiedWorkerBatch(batchId);
                        });
                    }
                }
                return;
            }
            const singleShardChangedGlyphs =
                glyphRenames.length > 0
                    ? Array.from(
                          new Set([
                              ...changedGlyphs,
                              ...glyphRenames.flatMap((r) =>
                                  r
                                      ? [r.oldName, r.newName].filter(Boolean)
                                      : []
                              )
                          ])
                      )
                    : changedGlyphs;
            const singleShardGlyphTopologyOnly =
                glyphRenames.length === 0 &&
                !invalidateLayoutClosure &&
                (singleShardChangedGlyphs.length > 0 ||
                    nonGlyphChangeHints.length > 0) &&
                nonGlyphChangeHints.every(
                    (h) =>
                        h === 'top-level:glyphOrder' ||
                        h === 'top-level:glyphCatalog' ||
                        h === 'cache-neutral'
                ) &&
                changeLogEntries.length > 0 &&
                changeLogEntries.every(isPureGlyphCatalogTopologyEntry);
            latestWorkerForward = emitWorkerYjsUpdate({
                update,
                changedGlyphs: singleShardChangedGlyphs,
                nonGlyphChangeHints,
                drawingTargets,
                glyphRenames,
                invalidateLayoutClosure,
                documentId,
                skipRestingCheck: options?.origin === 'local',
                ...(singleShardGlyphTopologyOnly
                    ? { glyphTopologyOnly: true }
                    : undefined)
            });
        }
    );
    // Seed the Rust Y.Doc immediately after bridge initialisation so that the
    // YJS_ONLY: Binary Yjs state sent to worker for seedYdoc (N3).
    // In unified shared-memory mode, skip encoding all Y.Docs to binary (which
    // seedWorkerDocumentSet would discard) and publish SHARED_ACTIVE_FONT directly.
    if (!window.windowRole?.isLinkedWindow?.()) {
        if (
            fontCompilation.isSharedMemoryUnifiedMode?.() ||
            fontCompilation.willUseSharedMemoryUnifiedMode?.()
        ) {
            void fontCompilation
                .trackWorkerDocumentSync(
                    fontCompilation.seedWorkerFromSharedMemory(
                        localSparseBootstrap
                            ? { preserveLocalFont: true }
                            : undefined
                    )
                )
                .catch((error) => {
                    fontCompilation.setWorkerCacheDocumentReady(false);
                    reportWorkerDocumentFailure(
                        'Failed to publish shared font after bridge init',
                        error
                    );
                });
        } else {
            // The worker must inherit this exact CRDT graph. A fresh Y.Doc rebuilt
            // from the same JSON has different item identities, so later bridge
            // deltas can remain pending or fail to update nested arrays.
            const documentSet = bridge.encodeDocumentSet?.();
            const state = documentSet?.length
                ? null
                : bridge.encodeBridgeState();
            if (!documentSet?.length && !state?.length) {
                fontCompilation.setWorkerCacheDocumentReady(false);
                reportWorkerDocumentFailure(
                    'Failed to build worker seed Yjs state for initial worker seed',
                    new Error(
                        'The bridge has no documents to seed the worker with.'
                    )
                );
            } else {
                void fontCompilation
                    .trackWorkerDocumentSync(
                        documentSet?.length
                            ? fontCompilation.seedWorkerDocumentSet(
                                  documentSet,
                                  localSparseBootstrap
                                      ? { preserveLocalFont: true }
                                      : undefined
                              )
                            : fontCompilation.seedWorkerYDocFromState(state)
                    )
                    .catch((error) => {
                        fontCompilation.setWorkerCacheDocumentReady(false);
                        reportWorkerDocumentFailure(
                            'Failed to seed worker Y.Doc after bridge init',
                            error
                        );
                    });
            }
        }
    }
    const sync = new WindowSync(bridge, channelName);
    window.windowSync = sync;
    const livePreviewReceiver = new LinkedLivePreviewReceiver(
        createLinkedPreviewHost(bridge)
    );
    sync.setLivePreviewReceiver(livePreviewReceiver);
    const remoteCascadePreviewHost = createRemoteCascadePreviewHost(
        bridge,
        () => livePreviewReceiver.isPreviewing
    );
    activeCascadePreviewHostDispose = remoteCascadePreviewHost.dispose;
    const remoteCascadePreview = new RemoteCascadePreview(
        remoteCascadePreviewHost
    );
    bridgeWin.remoteCascadePreview = remoteCascadePreview;
    bridge.onCommittedChange((entries, context) => {
        if (context.origin !== 'remote') {
            traceCommittedLocalChange(entries, context);
            return;
        }
        if (
            context.fromCollaborator &&
            context.documentId?.startsWith('glyph:')
        )
            remoteCascadePreview.noteCollaboratorEdit(entries);
        else remoteCascadePreview.noteStoredChange(entries);
        const touchedTargets = new Set<string>();
        for (const entry of entries) {
            for (const target of entry.workerReplayTargets ?? []) {
                if (target.glyphName && target.layerId) {
                    touchedTargets.add(
                        `${target.glyphName}\u0000${target.layerId}`
                    );
                }
            }
            const glyphName = deriveGlyphNameFromPath(entry.path);
            const drawingId = deriveDrawingIdFromPath(entry.path);
            if (glyphName && drawingId)
                touchedTargets.add(`${glyphName}\u0000${drawingId}`);
        }
        livePreviewReceiver.settle(touchedTargets);
    });
    if (linkedPeerBootstrapActive && linkedPeerOpenDetail) {
        const openDetail = linkedPeerOpenDetail;
        sync.setResidentSnapshotConsumer((fontData) => {
            window.dispatchEvent(
                new CustomEvent('fontLoaded', {
                    detail: {
                        path: sync.fontHome?.path ?? openDetail.path,
                        sourcePlugin: sync.fontHome
                            ? window.pluginRegistry?.get(sync.fontHome.pluginId)
                            : openDetail.sourcePlugin,
                        residentFontData: fontData,
                        babelfontJson: '',
                        fileHandle: undefined,
                        directoryHandle: undefined
                    }
                })
            );
        });
    }
    sync.onMainWindowClosing(() => {
        if (window.windowRole?.isLinkedWindow()) window.close();
    });
    if (isSyncWindow()) {
        // Linked window: also request the full Y.Doc state from the
        // main window so undo history and pending edits are merged.
        // The URL keeps ?sync: a reload must take main's document again,
        // never reopen the source as a second copy.
        sync.requestFullState();
        console.log('Sync window — initialised locally + requested peer state');
    } else console.log('Main window — PatchSyncEngine initialised');
}

/**
 * The `fontModelReady` event's detail. When the bridge cannot be built from
 * the font (its documents do not load), `bridgeError` holds why, set before
 * the dispatch returns: the dispatcher and later listeners stop the open on
 * it instead of carrying on with a font that has no bridge.
 */
export type FontModelReadyDetail = {
    path: string;
    babelfontData: Record<string, unknown>;
    linkedSnapshot?: boolean;
    bridgeError?: Error;
};

/**
 * A bridge that failed half-way is never left in place: without its worker
 * wiring the compile worker never gets the font while the editor looks
 * ready. The failure is shown where errors stay visible.
 */
function failBridgeInitialization(
    error: unknown,
    detail?: FontModelReadyDetail
): void {
    destroyExisting();
    const failure = error instanceof Error ? error : new Error(String(error));
    if (detail) detail.bridgeError = failure;
    console.error(
        '[ChangeBridge] The font’s documents could not be loaded',
        failure
    );
    sidebarErrorDisplay.showError(failure, 'editing', { sticky: true });
}

window.addEventListener('fontModelReady', (event: Event) => {
    const detail = (event as CustomEvent<FontModelReadyDetail>).detail;
    try {
        initializeBridge(detail);
    } catch (error) {
        failBridgeInitialization(error, detail);
    }
});

window.addEventListener('linkedWindowPeerOpen', (event: Event) => {
    const detail = (event as CustomEvent).detail as {
        path?: string;
        sourcePlugin?: FilesystemPlugin | null;
    };
    if (!detail?.path || window.patchSyncEngine) return;
    linkedPeerOpenDetail = {
        path: detail.path,
        sourcePlugin: detail.sourcePlugin ?? null
    };
    linkedPeerBootstrapActive = true;
    const runInit = () => {
        if (window.patchSyncEngine) return;
        try {
            initializeBridge({
                path: detail.path!,
                babelfontData: {}
            });
        } catch (error) {
            linkedPeerBootstrapActive = false;
            linkedPeerOpenDetail = null;
            endLoadingCursor();
            failBridgeInitialization(error);
        }
    };
    if (isRustDocReady()) runInit();
    else {
        void ensureRustKernelReady().then(
            () => runInit(),
            (error) => {
                linkedPeerBootstrapActive = false;
                linkedPeerOpenDetail = null;
                endLoadingCursor();
                failBridgeInitialization(error);
            }
        );
    }
});

// Fallback bootstrap: if a font is already loaded before this module
// subscribed to fontModelReady, initialize the bridge from currentFont.
queueMicrotask(() => {
    if (window.patchSyncEngine && window.windowSync) return;
    const currentFont = window.fontManager?.currentFont;
    if (!currentFont?.babelfontData) return;
    try {
        initializeBridge({
            path: currentFont.path || 'unsaved',
            babelfontData: currentFont.babelfontData as Record<string, unknown>
        });
    } catch (error) {
        failBridgeInitialization(error);
        return;
    }
    console.log('Recovered PatchSyncEngine from currentFont fallback');
});

let didAnnounceWindowClose = false;

function announceWindowClose(): void {
    if (didAnnounceWindowClose) return;
    didAnnounceWindowClose = true;
    if (window.windowRole?.isMainWindow())
        window.windowSync?.announceMainWindowClosing();
    window.windowSync?.announceClose();
}

window.addEventListener('pagehide', announceWindowClose);
