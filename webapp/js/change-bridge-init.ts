/**
 * change-bridge-init.ts — Initialize PatchSyncEngine and WindowSync when a font loads.
 *
 * Listens for the 'fontModelReady' CustomEvent and wires up:
 *  1. A PatchSyncEngine backed by the font's babelfontData JSON
 *  2. A WindowSync for cross-window collaboration
 *  3. Undo/redo dirty marking + babelfontJson resync callbacks
 *
 * If the URL contains `sync=true`, the bridge is created from the file path
 * before any source convert, skips `initFromJson()`, and requests the main
 * window's resident snapshot. The font is adopted once that snapshot ends.
 */

import { ensureRustKernelReady } from './rust-kernel';
import {
    getRustDocHandle,
    isRustDocReady,
    runRustRecomposeCascadeWithDiff
} from './rust-doc-store';
import { BrokenDocumentError, onDocumentBroken } from './yjs-update-integrity';
import {
    CATCH_UP_COMPILE_SOURCE,
    FONT_DEPS_ENTRY_PATH,
    EXTERNAL_SOURCE_RELOAD_SOURCE,
    PatchSyncEngine,
    type CommittedChangeOrigin,
    type CommittedUiBatch
} from './patch-sync-engine';
import {
    buildDrawingDiffDeltaWithOldValues,
    fromYDrawing,
    YMAP_INFRASTRUCTURE_KEYS
} from './change-bridge-ydoc';
import {
    decodePackedXY,
    DRAWING_NODE_POSITIONS_KEY,
    DRAWING_SHAPE_DATA_KEY
} from './drawing-geometry-ydoc';
import { isGlyphRevisionPath } from './filesystem-plugins/cloud-document-set';
import { listOverviewGlyphRecords } from './filesystem-plugins/cloud-glyph-catalog';
import {
    cloneJsonValue,
    Font,
    isDeepEqual,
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
import { processCommittedEdit } from './compiled-edit-funnel';
import {
    readCommittedCompileStamp,
    type CompileEditStamp
} from './edit-intent';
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
    isKerningGroupPath,
    isSidebearingKeyMetadataPath,
    isStationKerningPath,
    joinPathWithGlyphSeparator,
    normalizeWorkerReplayTargets,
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
    if (pendingUndoRedoQueue.length === 0) {
        return;
    }
    const queued = pendingUndoRedoQueue;
    pendingUndoRedoQueue = [];
    for (const item of queued) {
        item.resolve();
    }
}

function resetBridgeLifecycleStates(): void {
    undoRedoLifecycleState = { kind: 'idle' };
    catchUpRefreshState = { kind: 'idle' };
    clearPendingUndoRedoQueue();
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

/**
 * Catch-ups arrive one shard at a time (a station added elsewhere touches
 * every glyph). They all compile full, so the ones still queued behind a
 * running refresh merge into one refresh instead of one compile each.
 */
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
        if (catchUpRefreshState === pending) {
            catchUpRefreshState = { kind: 'idle' };
        }
        return handleCommittedChangeRefresh(pending.entries, 'remote', {
            awaitWorkerSync: () =>
                awaitWorkerReadyForRefresh(pending.workerForwards)
        });
    }).catch(logRefreshFailure);
    catchUpRefreshState = pending;
}

/**
 * Wait for the compiler worker before a refresh compiles. A worker update
 * that fails is an error: the refresh stops and the failure is shown. The
 * worker is not reseeded behind it, which would compile from a document
 * that never received the update.
 */
async function awaitWorkerReadyForRefresh(
    workerForwards: Promise<void>[]
): Promise<void> {
    await Promise.all(workerForwards);
    await fontCompilation.awaitWorkerDocumentReadyForCompile();
}

export function logRefreshFailure(error: unknown): void {
    // A worker failure the refresh awaited was shown when it happened.
    if (wasWorkerFailureReported(error)) {
        return;
    }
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

/**
 * Show a compile worker document failure; it is never swallowed, and shown
 * once however many waiters see it.
 */
function reportWorkerDocumentFailure(message: string, error: unknown): void {
    if (wasWorkerFailureReported(error)) {
        return;
    }
    if (typeof error === 'object' && error !== null) {
        reportedWorkerFailures.add(error);
    }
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
    if (!awaitWorkerCacheUpdate) {
        return;
    }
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

function isAnchorPath(path: (string | number)[]): boolean {
    return (
        path.length >= 5 &&
        path[0] === 'glyphs' &&
        path[2] === 'layers' &&
        path[4] === 'anchors'
    );
}

function isWidthPath(path: (string | number)[]): boolean {
    return (
        path.length === 5 &&
        path[0] === 'glyphs' &&
        path[2] === 'layers' &&
        path[4] === 'width'
    );
}

function drawingSnapshotTouchesCascade(snapshot: unknown): boolean {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
        return false;
    }

    const drawingSnapshot = snapshot as Record<string, unknown>;
    return 'width' in drawingSnapshot || 'anchors' in drawingSnapshot;
}

function drawingMapFromGlyphSnapshot(snapshot: unknown): Map<string, Unsafe> {
    const layers = (snapshot as Unsafe)?.layers;
    const drawings = Array.isArray(layers) ? (layers as Unsafe[]) : [];
    return new Map(
        drawings
            .filter((drawing) => typeof drawing?.id === 'string')
            .map((drawing) => [String(drawing.id), drawing] as const)
    );
}

function collectGlyphSnapshotCascadeTargets(
    operation: TransactionBufferedOperation
): WorkerReplayTarget[] {
    const glyphName = deriveGlyphName(operation.applyPath ?? operation.path);
    if (!glyphName) {
        return [];
    }

    const beforeDrawingMap = drawingMapFromGlyphSnapshot(
        operation.applyOldValue
    );
    const afterDrawingMap = drawingMapFromGlyphSnapshot(
        operation.applyNewValue
    );
    const drawingIds = new Set<string>([
        ...beforeDrawingMap.keys(),
        ...afterDrawingMap.keys()
    ]);

    const targets: WorkerReplayTarget[] = [];
    for (const drawingId of drawingIds) {
        const beforeDrawing = beforeDrawingMap.get(drawingId);
        const afterDrawing = afterDrawingMap.get(drawingId);
        if (
            drawingSnapshotTouchesCascade(beforeDrawing) ||
            drawingSnapshotTouchesCascade(afterDrawing)
        ) {
            targets.push({ glyphName, layerId: drawingId });
        }
    }

    return targets;
}

function collectCascadeTriggerSourceTargets(
    operations: TransactionBufferedOperation[]
): WorkerReplayTarget[] {
    const targets: WorkerReplayTarget[] = [];

    for (const operation of operations) {
        const applyPath = operation.applyPath ?? operation.path;
        if (isWidthPath(applyPath) || isAnchorPath(applyPath)) {
            const glyphName = deriveGlyphName(applyPath);
            const drawingId = deriveDrawingId(applyPath);
            if (glyphName && drawingId) {
                targets.push({ glyphName, layerId: drawingId });
            }
            continue;
        }

        if (
            operation.applyMode === 'drawing-snapshot' &&
            applyPath.length === 4 &&
            applyPath[0] === 'glyphs' &&
            applyPath[2] === 'layers' &&
            (drawingSnapshotTouchesCascade(operation.applyOldValue) ||
                drawingSnapshotTouchesCascade(operation.applyNewValue))
        ) {
            targets.push({
                glyphName: String(applyPath[1]),
                layerId: String(applyPath[3])
            });
            continue;
        }

        if (
            operation.applyMode === 'glyph-snapshot' &&
            applyPath.length === 2 &&
            applyPath[0] === 'glyphs'
        ) {
            targets.push(...collectGlyphSnapshotCascadeTargets(operation));
        }
    }

    return normalizeWorkerReplayTargets(targets);
}

export function collectWorkerDrawingTargetsFromChangeLogEntries(
    changeLogEntries: ChangeLogEntry[]
): WorkerReplayTarget[] {
    const targets: WorkerReplayTarget[] = [];
    const wholeGlyphNames = new Set<string>();

    for (const entry of changeLogEntries) {
        // workerReplayTargets describe redraw/subset invalidation closure.
        // They may contain invalidate-only manual composites with no Yjs drawing
        // snapshot. Rust may only patch its logical drawing cache for targets
        // represented by this actual change-log entry.
        const entryPath =
            typeof entry.path === 'string' && entry.path.length > 0
                ? getPathSegments(entry.path)
                : [];
        const glyphName = deriveGlyphName(entryPath);
        const drawingId = deriveDrawingId(entryPath);
        if (glyphName && drawingId) {
            targets.push({ glyphName, layerId: drawingId });
        } else if (glyphName) {
            // A glyph-level or glyph-root mutation (exported, codepoints,
            // category, production_name, direction, format_specific,
            // layerOrder, etc.) cannot be applied through Rust's sparse
            // layer-target patch path, which skips whole-glyph snapshot
            // replacement for any already-known glyph listed in layerTargets.
            wholeGlyphNames.add(glyphName);
        }
    }

    if (wholeGlyphNames.size === 0) {
        return normalizeWorkerReplayTargets(targets);
    }

    return normalizeWorkerReplayTargets(
        targets.filter((target) => !wholeGlyphNames.has(target.glyphName))
    );
}

export function shouldInvalidateLayoutClosureForCommittedEntries(
    changeLogEntries: ChangeLogEntry[]
): boolean {
    for (const entry of changeLogEntries) {
        const path = typeof entry.path === 'string' ? entry.path : '';
        const hasReplayTargets =
            normalizeWorkerReplayTargets(entry.workerReplayTargets).length > 0;
        if (!path) {
            continue;
        }

        if (
            entry.transactionLabel === 'Reinterpolate drawing batch sync' &&
            hasReplayTargets
        ) {
            continue;
        }

        // Component graph changes alter the transitive source glyph closure.
        // Re-prime the existing Rust closure cache from the unchanged text roots.
        if (changesComponentReferences(entry)) {
            return true;
        }

        // Visual drawing-scoped paths must NOT invalidate layout closure.
        // This covers outline, anchor, sidebearing, component transforms,
        // guide, and drawing-visual edits that only change data inside the
        // existing closed glyph set.
        if (path.includes('.layers.') || path.includes(':layers.')) {
            continue;
        }

        if (path === 'features' || path.startsWith('features.')) {
            return true;
        }

        if (path.startsWith('glyphs.')) {
            // Glyph-level metrics-key metadata only changes width inheritance
            // formulas. It does not add/remove glyphs from the closed set, so
            // clearing SUBSET_JSON_CACHE would race later editing compiles.
            if (isSidebearingKeyMetadataPath(path)) {
                continue;
            }
            return true;
        }
    }

    return false;
}

function resolveDrawingArrayIndex(
    items: unknown[],
    segment: string | number
): number | null {
    if (
        typeof segment === 'number' ||
        (typeof segment === 'string' && /^\d+$/.test(segment))
    ) {
        const numericIndex = Number(segment);
        if (!Number.isInteger(numericIndex) || numericIndex < 0) {
            return null;
        }
        return numericIndex;
    }
    if (typeof segment !== 'string' || !segment.length) {
        return null;
    }
    const found = items.findIndex(
        (item) =>
            !!item &&
            typeof item === 'object' &&
            !Array.isArray(item) &&
            String((item as Record<string, unknown>).id) === segment
    );
    return found >= 0 ? found : null;
}

function applyDirectDrawingOperationToSnapshot(
    snapshot: Record<string, unknown>,
    operation: TransactionBufferedOperation,
    glyphName: string,
    drawingId: string
): Record<string, unknown> {
    const applyPath = operation.applyPath ?? operation.path;
    if (
        deriveGlyphName(applyPath) !== glyphName ||
        deriveDrawingId(applyPath) !== drawingId
    ) {
        return snapshot;
    }

    if (
        operation.applyMode === 'drawing-snapshot' &&
        operation.applyNewValue &&
        typeof operation.applyNewValue === 'object' &&
        !Array.isArray(operation.applyNewValue)
    ) {
        const nextSnapshot = { ...snapshot };
        for (const [key, value] of Object.entries(
            operation.applyNewValue as Record<string, unknown>
        )) {
            if (value === null) {
                delete nextSnapshot[key];
                continue;
            }
            nextSnapshot[key] = cloneJsonValue(value);
        }
        return nextSnapshot;
    }

    if (
        operation.applyMode === 'glyph-snapshot' &&
        operation.applyNewValue &&
        typeof operation.applyNewValue === 'object' &&
        !Array.isArray(operation.applyNewValue)
    ) {
        const glyphDrawings = Array.isArray(
            (operation.applyNewValue as Unsafe).layers
        )
            ? ((operation.applyNewValue as Unsafe).layers as Unsafe[])
            : [];
        const nextDrawingSnapshot = glyphDrawings.find(
            (drawing) => drawing?.id === drawingId
        );
        return nextDrawingSnapshot && typeof nextDrawingSnapshot === 'object'
            ? cloneJsonValue(nextDrawingSnapshot)
            : snapshot;
    }

    if (
        applyPath.length < 5 ||
        applyPath[0] !== 'glyphs' ||
        applyPath[2] !== 'layers'
    ) {
        return snapshot;
    }

    const propertyPath = applyPath.slice(4);
    const nextSnapshot = cloneJsonValue(snapshot);

    const applyPathOperation = (
        rootValue: unknown,
        path: (string | number)[],
        op: 'set' | 'remove',
        value: unknown
    ): void => {
        if (!path.length || !rootValue || typeof rootValue !== 'object') {
            return;
        }

        let cursor = rootValue as Record<string, unknown> | unknown[];
        for (let index = 0; index < path.length - 1; index++) {
            const segment = path[index];
            const nextSegment = path[index + 1];

            if (Array.isArray(cursor)) {
                const arrayIndex = resolveDrawingArrayIndex(cursor, segment);
                if (arrayIndex === null) {
                    return;
                }
                const isNumericSegment =
                    typeof segment === 'number' ||
                    (typeof segment === 'string' && /^\d+$/.test(segment));
                if (
                    cursor[arrayIndex] === undefined ||
                    cursor[arrayIndex] === null ||
                    typeof cursor[arrayIndex] !== 'object'
                ) {
                    if (!isNumericSegment) {
                        return;
                    }
                    cursor[arrayIndex] =
                        typeof nextSegment === 'number' ? [] : {};
                }
                cursor = cursor[arrayIndex] as
                    Record<string, unknown> | unknown[];
                continue;
            }

            const objectKey = String(segment);
            const currentValue = (cursor as Record<string, unknown>)[objectKey];
            if (
                currentValue === undefined ||
                currentValue === null ||
                typeof currentValue !== 'object'
            ) {
                (cursor as Record<string, unknown>)[objectKey] =
                    typeof nextSegment === 'number' ? [] : {};
            }
            cursor = (cursor as Record<string, unknown>)[objectKey] as
                Record<string, unknown> | unknown[];
        }

        const terminalSegment = path[path.length - 1];
        if (Array.isArray(cursor)) {
            const arrayIndex = resolveDrawingArrayIndex(
                cursor,
                terminalSegment
            );
            if (arrayIndex === null) {
                return;
            }
            if (op === 'remove') {
                cursor.splice(arrayIndex, 1);
                return;
            }
            cursor[arrayIndex] = cloneJsonValue(value);
            return;
        }

        const objectKey = String(terminalSegment);
        if (op === 'remove') {
            delete (cursor as Record<string, unknown>)[objectKey];
            return;
        }
        (cursor as Record<string, unknown>)[objectKey] = cloneJsonValue(value);
    };

    const value =
        operation.applyNewValue === undefined
            ? operation.newValue
            : operation.applyNewValue;

    // The snapshot is resting drawing JSON, but point, shape, and indexed-map
    // writes address stored Y.Doc infrastructure keys. Copying any of those
    // storage keys into it would make the cascade delta emit `null` and delete
    // them from the drawing, so translate geometry writes and skip other
    // infrastructure keys.
    const storageKey = String(propertyPath[0]);
    if (YMAP_INFRASTRUCTURE_KEYS.has(storageKey)) {
        const shapes = Array.isArray(nextSnapshot.shapes)
            ? (nextSnapshot.shapes as Unsafe[])
            : [];
        const elementId = String(propertyPath[1] ?? '');
        if (
            storageKey === DRAWING_NODE_POSITIONS_KEY &&
            propertyPath.length === 2 &&
            operation.op !== 'remove'
        ) {
            const { x, y } = decodePackedXY(value);
            for (const shape of shapes) {
                const node = Array.isArray(shape?.nodes)
                    ? shape.nodes.find(
                          (candidate: Unsafe) => candidate?.id === elementId
                      )
                    : null;
                if (node) {
                    node.x = x;
                    node.y = y;
                }
            }
        } else if (
            storageKey === DRAWING_SHAPE_DATA_KEY &&
            propertyPath.length >= 3
        ) {
            const shape = shapes.find(
                (candidate) => candidate?.id === elementId
            );
            if (shape) {
                applyPathOperation(
                    shape,
                    propertyPath.slice(2),
                    operation.op === 'remove' ? 'remove' : 'set',
                    value
                );
            }
        }
        return nextSnapshot;
    }

    applyPathOperation(
        nextSnapshot,
        propertyPath,
        operation.op === 'remove' ? 'remove' : 'set',
        value
    );

    return nextSnapshot;
}

function buildPostDirectDrawingSnapshot(
    yDrawingJson: Record<string, unknown>,
    operations: TransactionBufferedOperation[],
    glyphName: string,
    drawingId: string
): Record<string, unknown> {
    return operations.reduce(
        (snapshot, operation) =>
            applyDirectDrawingOperationToSnapshot(
                snapshot,
                operation,
                glyphName,
                drawingId
            ),
        cloneJsonValue(yDrawingJson)
    );
}

function buildCascadeDrawingOperations(
    bridge: PatchSyncEngine,
    drawingTargets: WorkerReplayTarget[],
    directOperations: TransactionBufferedOperation[]
): TransactionBufferedOperation[] {
    if (!drawingTargets.length) {
        return [];
    }

    const originOperation = directOperations.find(
        (operation) =>
            operation.originatingGlyphName && operation.originatingLayerId
    );
    const sourceTarget =
        collectCascadeTriggerSourceTargets(directOperations)[0];
    const originatingGlyphName =
        originOperation?.originatingGlyphName ??
        sourceTarget?.glyphName ??
        null;
    const originatingDrawingId =
        originOperation?.originatingLayerId ?? sourceTarget?.layerId ?? null;

    const fontModel = window.fontManager?.currentFont?.fontModel ?? null;
    let fallbackGlyphsByName: Map<string, Unsafe> | null = null;
    const resolveGlyphJson = (glyphName: string): Unsafe | undefined => {
        const modelGlyphData = fontModel?.findGlyph?.(glyphName)?.data;
        if (modelGlyphData) {
            return modelGlyphData;
        }
        if (fallbackGlyphsByName === null) {
            const fontJson = bridge.getFontJsonSnapshot();
            const glyphs = Array.isArray((fontJson as Unsafe)?.glyphs)
                ? ((fontJson as Unsafe).glyphs as Unsafe[])
                : [];
            const needed = new Set(drawingTargets.map((t) => t.glyphName));
            fallbackGlyphsByName = new Map<string, Unsafe>();
            for (let i = 0; i < glyphs.length; i += 1) {
                const glyph = glyphs[i];
                const name = glyph?.name;
                if (
                    typeof name === 'string' &&
                    needed.has(name) &&
                    !fallbackGlyphsByName.has(name)
                ) {
                    fallbackGlyphsByName.set(name, glyph);
                    if (fallbackGlyphsByName.size === needed.size) {
                        break;
                    }
                }
            }
        }
        return fallbackGlyphsByName.get(glyphName);
    };

    const operations: TransactionBufferedOperation[] = [];
    for (const { glyphName, layerId: drawingId } of drawingTargets) {
        const glyphJson = resolveGlyphJson(glyphName);
        const rawDrawingJson = Array.isArray(glyphJson?.layers)
            ? (glyphJson.layers as Unsafe[]).find(
                  (drawing) => drawing?.id === drawingId
              )
            : null;
        if (!rawDrawingJson) {
            continue;
        }
        const drawingJson =
            typeof rawDrawingJson.toJSON === 'function'
                ? rawDrawingJson.toJSON()
                : rawDrawingJson;

        const glyphMap = bridge.getYValue(['glyphs', glyphName]) as
            { get?: (key: string) => unknown } | undefined;
        const yDrawingsMap = glyphMap?.get?.('layers') as
            { get?: (key: string) => unknown } | undefined;
        const yDrawingMap = yDrawingsMap?.get?.(drawingId);
        if (!yDrawingMap) {
            continue;
        }

        const yDrawingJson = fromYDrawing(yDrawingMap) as Record<
            string,
            unknown
        >;
        const baseDrawingSnapshot = buildPostDirectDrawingSnapshot(
            yDrawingJson,
            directOperations,
            glyphName,
            drawingId
        );
        const diff = buildDrawingDiffDeltaWithOldValues(
            drawingJson as Record<string, unknown>,
            baseDrawingSnapshot,
            drawingId,
            cloneJsonValue
        );
        if (!diff) {
            continue;
        }

        operations.push({
            op: 'set',
            path: ['glyphs', glyphName, 'layers', drawingId],
            oldValue: baseDrawingSnapshot,
            newValue: diff.delta,
            applyPath: ['glyphs', glyphName, 'layers', drawingId],
            applyOldValue: diff.oldValues,
            applyNewValue: cloneJsonValue(diff.delta),
            applyMode: 'drawing-snapshot',
            workerReplayTargets: [{ glyphName, layerId: drawingId }],
            originatingGlyphName,
            originatingLayerId: originatingDrawingId
        });
    }

    return operations;
}

/**
 * Check whether a cascade-triggering operation already carries complete
 * GUI recomposed drawing snapshots, so the bridge finalizer can skip
 * duplicate recomposition.
 *
 * A transaction is considered complete when all cascade-triggering
 * operations are drawing-scoped snapshot operations that already carry
 * explicit `workerReplayTargets` including the source and downstream
 * drawings.
 */
/**
 * GUI-complete packets must carry replay targets that claim the operation's own
 * glyph.
 *
 * The drawing identity is deliberately NOT required to match. Producers run the
 * shared recomposition closure with per-glyph drawing matching, so a dependent's
 * recomposed drawing legitimately carries a sibling `layerId` that differs from
 * the source drawing the replay metadata was keyed on. Requiring an exact
 * `layerId` match made those packets look incomplete and forced the finalizer
 * to run a second, redundant recomposition pass over an already-final model.
 * Claiming the glyph is the meaningful completeness signal; a producer that
 * recomposed a glyph always lists that glyph in its replay targets.
 */
function operationCarriesCompleteGuiReplayTargets(
    operation: TransactionBufferedOperation
): boolean {
    const applyPath = operation.applyPath ?? operation.path;
    const replayTargets = normalizeWorkerReplayTargets(
        operation.workerReplayTargets
    );

    if (!replayTargets.length) {
        return false;
    }

    const glyphName = deriveGlyphName(applyPath);
    const drawingId = deriveDrawingId(applyPath);
    if (!glyphName || !drawingId) {
        return false;
    }

    return replayTargets.some((target) => target.glyphName === glyphName);
}

/**
 * Cascade producers that stamp multi-target workerReplayTargets must also
 * write at least one claimed downstream drawing in the same transaction.
 * Source-only replay stamps are incomplete when dependents were claimed in
 * replay metadata. The downstream write may be granular or a drawing snapshot.
 */
function operationsIncludeSnapshotsForClaimedCascade(
    operations: TransactionBufferedOperation[]
): boolean {
    const replayTargets = normalizeWorkerReplayTargets(
        operations.flatMap((op) => op.workerReplayTargets || [])
    );
    if (replayTargets.length <= 1) {
        return true;
    }

    const sourceTargetKeys = new Set(
        collectCascadeTriggerSourceTargets(operations).map(
            ({ glyphName, layerId: drawingId }) =>
                getDrawingTouchKey(glyphName, drawingId)
        )
    );
    const replayTargetKeys = new Set(
        replayTargets.map(({ glyphName, layerId: drawingId }) =>
            getDrawingTouchKey(glyphName, drawingId)
        )
    );

    return operations.some((op) => {
        const applyPath = op.applyPath ?? op.path ?? [];
        const glyphName = deriveGlyphName(applyPath);
        const drawingId = deriveDrawingId(applyPath);
        if (!glyphName || !drawingId) {
            return false;
        }

        const targetKey = getDrawingTouchKey(glyphName, drawingId);
        return (
            !!targetKey &&
            replayTargetKeys.has(targetKey) &&
            !sourceTargetKeys.has(targetKey)
        );
    });
}

export function buildCascadingRecompositionOperations(
    bridge: PatchSyncEngine,
    operations: TransactionBufferedOperation[]
): TransactionBufferedOperation[] {
    const sourceTargets = collectCascadeTriggerSourceTargets(operations);
    if (!sourceTargets.length) {
        return [];
    }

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
            if (touchKey) {
                snapshotCoveredDrawings.add(touchKey);
            }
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
            if (touchKey && snapshotCoveredDrawings.has(touchKey)) {
                return true;
            }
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
        } else {
            return [];
        }
    }

    // Use the shared recomposition closure. Infer edit kinds from the actual
    // buffered ops — never a universal outline+anchor+sidebearing+component
    // hammer — and only write cascade drawing snapshots for recomposeTargets.
    const fontModel = window.fontManager?.currentFont?.fontModel ?? null;
    if (!fontModel) {
        return [];
    }

    const activeDrawingId = sourceTargets[0]?.layerId ?? null;
    const sourceGlyphName = sourceTargets[0]?.glyphName ?? null;
    const editKinds = deriveEditKindsFromOperations(operations);
    if (editKinds.size === 0) {
        // Cascade triggers are path-shaped (width/anchors); default to the
        // kinds those paths imply when inference finds nothing else.
        if (
            operations.some((op) => isWidthPath(op.applyPath ?? op.path ?? []))
        ) {
            editKinds.add('sidebearing');
        }
        if (
            operations.some((op) => isAnchorPath(op.applyPath ?? op.path ?? []))
        ) {
            editKinds.add('anchor');
        }
    }
    if (editKinds.size === 0) {
        return [];
    }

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
        const rustRes = runRustRecomposeCascadeWithDiff(
            docHandle,
            seedNames,
            stationId,
            0
        );
        if (rustRes) {
            for (const name of rustRes.mutated) {
                const g = fontModel.findGlyph(name);
                if (g) {
                    for (const d of g.drawings || []) {
                        d.invalidateLayoutCache();
                    }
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

    const closure = computeDrawingRecompositionClosure({
        sourceTargets,
        editKinds,
        scope: 'all',
        fontModel,
        activeDrawingId,
        sourceGlyphName,
        suppressor: bridge
    });

    if (!closure.affectedGlyphNames.size) {
        return [];
    }

    // Source drawings stay in the write set so buildCascadeLayerOperations can
    // capture extra source-drawing mutations (e.g. metrics clearing anchors).
    // Invalidate-only component dependents are intentionally excluded.
    const allCascadeTargets = normalizeWorkerReplayTargets([
        ...sourceTargets,
        ...closure.recomposeTargets
    ]);
    if (!allCascadeTargets.length) {
        return [];
    }

    return buildCascadeDrawingOperations(bridge, allCascadeTargets, operations);
}

/**
 * Infer the original edit type from committed change log entries,
 * so every window can use the matching compilation fast path
 * (anchor-only / outline-only) instead of always falling back to
 * a full compile after the Yjs commit lands.
 */
type CommittedCompileEditType = CompileEditStamp;

type NonGlyphChangeHint =
    | 'feature-code'
    | 'kerning-value'
    | 'kerning-groups'
    | 'masters'
    | 'cache-neutral'
    | `top-level:${string}`;

function pathTouchesRtlKerningFormatSpecific(path: string): boolean {
    const segments = getPathSegments(path);
    if (segments[0] !== 'format_specific' || segments.length < 2) {
        return false;
    }
    const rest = segments.slice(1).join('.');
    return (
        rest === 'com.schriftgestalt.Glyphs.kerningRTL' ||
        rest.startsWith('com.schriftgestalt.Glyphs.kerningRTL.')
    );
}

function pathTouchesGlyphOrDrawing(path: string): boolean {
    return (
        path === 'glyphs' ||
        path.startsWith('glyphs.') ||
        path.includes('.layers.') ||
        path.includes(':layers.')
    );
}

function packetMixesKerningAndGlyphEdits(entries: ChangeLogEntry[]): boolean {
    let hasKerningChange = false;
    let hasGlyphOrDrawingChange = false;
    for (const entry of entries) {
        const path = entry.path ?? '';
        if (
            entry.compileEditType === 'kerning-value' ||
            entry.compileEditType === 'kerning-groups' ||
            kerningHintFromPath(path)
        ) {
            hasKerningChange = true;
        }
        if (pathTouchesGlyphOrDrawing(path)) {
            hasGlyphOrDrawingChange = true;
        }
        if (hasKerningChange && hasGlyphOrDrawingChange) {
            return true;
        }
    }
    return false;
}

function kerningHintFromPath(path: string): CommittedCompileEditType {
    if (isKerningGroupPath(path)) {
        return 'kerning-groups';
    }
    if (
        isStationKerningPath(path) ||
        pathTouchesRtlKerningFormatSpecific(path)
    ) {
        return 'kerning-value';
    }
    return null;
}

function collectNonGlyphChangeHints(
    entries: ChangeLogEntry[]
): NonGlyphChangeHint[] {
    const hints = new Set<NonGlyphChangeHint>();

    for (const entry of entries) {
        const path = entry.path ?? '';
        if (
            path === 'glyphRevisions' ||
            path.startsWith('glyphRevisions.') ||
            path === FONT_DEPS_ENTRY_PATH
        ) {
            // The worker still applies it, so its copy has no gap; no
            // compile cache reads these keys.
            hints.add('cache-neutral');
            continue;
        }
        const kerningEditType =
            entry.compileEditType === 'kerning-value' ||
            entry.compileEditType === 'kerning-groups'
                ? entry.compileEditType
                : kerningHintFromPath(path);
        let hasSpecializedHint = false;
        if (path === 'features' || path.startsWith('features.')) {
            hints.add('feature-code');
            hasSpecializedHint = true;
        }
        if (
            !kerningEditType &&
            (path === 'masters' || path.startsWith('masters.'))
        ) {
            hints.add('masters');
            hasSpecializedHint = true;
        }
        if (kerningEditType === 'kerning-value') {
            hints.add('kerning-value');
            hasSpecializedHint = true;
        }
        if (kerningEditType === 'kerning-groups') {
            hints.add('kerning-groups');
            hasSpecializedHint = true;
        }
        if (!hasSpecializedHint) {
            const topLevelKey = path.split(/[.:[\]]/, 1)[0];
            if (topLevelKey && topLevelKey !== 'glyphs') {
                hints.add(`top-level:${topLevelKey}`);
            }
        }
    }

    return [...hints];
}

function isSidebearingKeyCommittedEntry(entry: ChangeLogEntry): boolean {
    const label = (entry.transactionLabel ?? '').toLowerCase();
    if (!label.includes('sidebearing')) {
        return false;
    }

    const path = entry.path ?? '';
    return (
        entry.visualAnchorSide === 'left' ||
        entry.visualAnchorSide === 'right' ||
        path.includes('.layers.') ||
        path.includes(':layers.') ||
        isSidebearingKeyMetadataPath(path)
    );
}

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
    if (touchesFeatures) {
        return { editType: null, changeSource: 'feature-code' };
    }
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
            if (glyphName && drawingId) {
                targets.push({ glyphName, layerId: drawingId });
            }
        }
    }
    return normalizeWorkerReplayTargets(targets);
}

function getEntryWidth(
    value: unknown,
    allowScalarWidth: boolean = false
): number | null {
    if (
        allowScalarWidth &&
        typeof value === 'number' &&
        Number.isFinite(value)
    ) {
        return value;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const width = Number((value as Record<string, unknown>).width);
        return Number.isFinite(width) ? width : null;
    }
    return null;
}

function collectLiveAdvanceDeltas(
    entries: ChangeLogEntry[],
    visibleDrawingId?: string | null,
    visibleGlyphName?: string | null
): Record<string, number> {
    if (!visibleDrawingId || !visibleGlyphName) {
        return {};
    }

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
            if (!path) {
                continue;
            }

            const pathSegments = getPathSegments(path);
            const glyphName = deriveGlyphName(pathSegments);
            if (!glyphName) {
                continue;
            }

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
            ) {
                continue;
            }

            const oldValue = entry.replayOldValue ?? entry.oldValue;
            const newValue = entry.replayNewValue ?? entry.newValue;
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
            ) {
                continue;
            }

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
    if (!textRunEditor) {
        return;
    }

    const glyphAdvances: Record<string, number> = {};
    for (const [glyphName, advanceDelta] of Object.entries(
        glyphAdvanceDeltas
    )) {
        if (!Number.isFinite(advanceDelta) || Math.abs(advanceDelta) <= 0.01) {
            continue;
        }
        const previousAdvance =
            textRunEditor.intrinsicGlyphAdvances?.get(glyphName);
        if (
            typeof previousAdvance !== 'number' ||
            !Number.isFinite(previousAdvance)
        ) {
            continue;
        }
        glyphAdvances[glyphName] = previousAdvance + advanceDelta;
    }

    if (Object.keys(glyphAdvances).length === 0) {
        return;
    }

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
        if (vm) {
            vm.panX -= precedingDelta * vm.scale;
        }
    }
}

function getActiveEditedGlyphName(): string | null {
    const gc = window.glyphCanvas;
    const stackGlyphName = gc?.outlineEditor?.active
        ? gc.outlineEditor.parseGlyphStack()?.slice(-1)[0]?.glyphName
        : null;
    const currentGlyphName = gc?.getCurrentGlyphName?.();

    if (stackGlyphName) {
        return stackGlyphName;
    }

    if (currentGlyphName && currentGlyphName !== 'undefined') {
        return currentGlyphName;
    }

    return stackGlyphName ?? null;
}

/**
 * Wait for the already-forwarded authoritative worker Yjs update to settle.
 * Does not encode or submit whole-drawing repair traffic — the bridge packet is
 * the only steady-state worker mutation (COMPILATION_EDIT_POLICY §19).
 */
async function refreshRustWorkerCache(): Promise<void> {
    if (!window.fontManager?.currentFont || !fontCompilation?.isInitialized) {
        return;
    }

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
        rootGlyphName ?? parsedStack[0]?.glyphName ?? undefined;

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
    }
): Promise<void> {
    const gc = window.glyphCanvas;
    const oe = gc?.outlineEditor;
    const parsedStack = oe?.parseGlyphStack?.() || [];
    const refreshRootGlyphName =
        rootGlyphName ?? parsedStack[0]?.glyphName ?? undefined;
    let selectedDrawingId = oe?.selectedDrawingId ?? undefined;

    if (gc) {
        // If a drag is in progress, loading drawing data from the model would
        // reset layerData to the pre-drag (Y.Doc) state, corrupting the drag
        // baseline and producing wrong undo history. Defer the refresh until
        // the drag ends (onMouseUp checks pendingRemoteRefreshAfterDrag).
        if (oe?.draggingSomething || oe?.isDragCommitInFlight) {
            if (oe) {
                oe.pendingRemoteRefreshAfterDrag = true;
            }
            return;
        }

        const selectionReconciled =
            (await oe?.reconcileSelectionAfterModelSync?.({
                skipRender: true
            })) === true;

        selectedDrawingId = oe?.selectedDrawingId ?? undefined;

        const refreshOutlineEditor = async () => {
            const shouldInterpolateActiveGlyph =
                gc.outlineEditor?.active && !selectedDrawingId;

            if (shouldInterpolateActiveGlyph) {
                await options?.beforeWorkerFetch?.();
                await gc.outlineEditor?.interpolateCurrentGlyph(true);
                return;
            }

            const refreshedExactDrawingData =
                !selectionReconciled &&
                options?.preferExactDrawingDataRefresh === true &&
                gc.outlineEditor?.canRefreshSelectedDrawingFromModelExactly?.() ===
                    true &&
                gc.outlineEditor?.refreshSelectedDrawingFromModel?.() === true;

            if (
                !refreshedExactDrawingData &&
                (!options?.skipLayerDataFetch || selectionReconciled) &&
                typeof gc.outlineEditor?.fetchDrawingData === 'function'
            ) {
                await options?.beforeWorkerFetch?.();
                await gc.outlineEditor.fetchDrawingData(
                    true,
                    refreshRootGlyphName
                );
            }

            refreshLiveTextRunAdvances(options?.liveAdvanceDeltas || {});
        };

        if (gc.outlineEditor?.runDeterministicRefresh) {
            await gc.outlineEditor.runDeterministicRefresh(
                refreshOutlineEditor
            );
        } else {
            await refreshOutlineEditor();
        }
        if (!options?.skipDeferredCanvasRepaint) {
            if (typeof gc.requestRepaintAfterCompile === 'function') {
                gc.requestRepaintAfterCompile();
            } else if (typeof gc.render === 'function') {
                gc.render();
            }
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
    ) {
        return;
    }
    const fm = window.fontManager;
    const currentFont = fm?.currentFont;
    if (!fm || !currentFont) {
        return;
    }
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
    ) {
        fm.clearEditingCompileContext();
    }
}

function isBusyWithOwnEdit(): boolean {
    const oe = window.glyphCanvas?.outlineEditor;
    return (
        oe?.draggingSomething === true ||
        oe?.isDragCommitInFlight === true ||
        oe?.hasPendingKeyboardPreviewCommit?.() === true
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
    if (!fontModel || !sources.length) {
        return [];
    }
    const sourceKeys = new Set(sources.map(cascadeTargetKey));
    const sourceGlyphNames = new Set(sources.map((s) => s.glyphName));
    const readDrawingData = (drawing: any): unknown => {
        if (!drawing) {
            return null;
        }
        // A drawing that cannot be read throws; reading it as absent would
        // hide a cascade change.
        return typeof drawing.toJSON === 'function'
            ? drawing.toJSON()
            : drawing;
    };

    // What the cascade may change, as it is now.
    const candidates = collectDependentGlyphNames(fontModel, sourceGlyphNames);
    const readDrawingStationId = (
        drawing: { station?: string | { master?: string } } | null | undefined
    ): string | null => {
        const stationRef = drawing?.station;
        if (typeof stationRef === 'string') {
            return stationRef;
        }
        return typeof stationRef?.master === 'string'
            ? stationRef.master
            : null;
    };
    const sourceLayerIds = new Set(sources.map((s) => s.layerId));
    const sourceStationIds = new Set<string>();
    let hasUnscopedSource = false;
    for (const source of sources) {
        const sourceDrawing = fontModel
            .findGlyph?.(source.glyphName)
            ?.findDrawingById?.(source.layerId);
        const stationId = readDrawingStationId(sourceDrawing);
        if (stationId) {
            sourceStationIds.add(stationId);
        } else {
            hasUnscopedSource = true;
        }
    }
    const before = new Map<string, unknown>();
    for (const glyphName of candidates) {
        if (
            sourceGlyphNames.has(glyphName) ||
            !isGlyphResidentInBridge(bridge, glyphName)
        ) {
            continue;
        }
        for (const drawing of fontModel.findGlyph?.(glyphName)?.drawings ??
            []) {
            const drawingId = (drawing as { id?: string })?.id;
            if (!drawingId) {
                continue;
            }
            if (!hasUnscopedSource && !sourceLayerIds.has(drawingId)) {
                const stationId = readDrawingStationId(
                    drawing as { station?: string | { master?: string } }
                );
                if (stationId && !sourceStationIds.has(stationId)) {
                    continue;
                }
            }
            before.set(
                cascadeTargetKey({ glyphName, layerId: drawingId }),
                cloneJsonValue(readDrawingData(drawing))
            );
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

    const changed = [...recomposed.values()].filter((target) => {
        if (!isGlyphResidentInBridge(bridge, target.glyphName)) {
            return false;
        }
        const key = cascadeTargetKey(target);
        const afterDrawing = fontModel
            .findGlyph?.(target.glyphName)
            ?.findDrawingById?.(target.layerId);
        // A drawing the snapshot missed is kept: better a preview that
        // reverts to the documents than a change nobody tracks.
        return (
            !before.has(key) ||
            !isDeepEqual(before.get(key), readDrawingData(afterDrawing))
        );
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
    if (!targets.length || !sources.length) {
        return [];
    }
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
        if (targetKeys.has(key) || builtOnWritten.has(target.glyphName)) {
            write.push(target);
        } else if (!pendingKeys.has(key)) {
            putBack.push(target);
        }
    }
    if (putBack.length) {
        bridge.revertLivePreviewDrawings(putBack);
    }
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
    if (!fontModel || !glyphNames.length) {
        return [];
    }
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
        if (known !== undefined) {
            return { ...known, cyclic: false };
        }
        if (seen.has(glyphName)) {
            return { depth: 0, allResident: true, cyclic: true };
        }
        seen.add(glyphName);
        let depth = 0;
        let allResident = isGlyphResidentInBridge(bridge, glyphName);
        let cyclic = false;
        for (const drawing of fontModel.findGlyph?.(glyphName)?.drawings ??
            []) {
            for (const reference of references(drawing)) {
                const sub = inspectInner(reference, seen);
                depth = Math.max(depth, sub.depth + 1);
                if (!sub.allResident) {
                    allResident = false;
                }
                if (sub.cyclic) {
                    cyclic = true;
                }
            }
        }
        seen.delete(glyphName);
        if (!cyclic) {
            graphInfo.set(glyphName, { depth, allResident });
        }
        return { depth, allResident, cyclic };
    };
    const skippedKeys = new Set(stillPending.map(cascadeTargetKey));
    const rebuilt: CascadeDrawingTarget[] = [];
    const rebuiltKeys = new Set<string>();
    const addRebuiltTarget = (target: CascadeDrawingTarget): void => {
        if (!target.layerId) {
            return;
        }
        const key = cascadeTargetKey(target);
        if (skippedKeys.has(key) || rebuiltKeys.has(key)) {
            return;
        }
        rebuiltKeys.add(key);
        rebuilt.push(target);
    };
    const sourceDataCache = new WeakMap<object, unknown>();
    const repairAutomaticComposites = (
        seedGlyphNames: Iterable<string>
    ): Set<string> => {
        const mutatedGlyphs = new Set<string>();
        const names = new Set(seedGlyphNames);
        if (names.size === 0) {
            return mutatedGlyphs;
        }
        for (const dependent of fontModel.collectComponentDependentGlyphs?.(
            names
        ) ?? []) {
            names.add(dependent);
        }
        const candidateInfos: Array<{ glyphName: string; depth: number }> = [];
        for (const glyphName of names) {
            const info = inspectInner(glyphName, new Set<string>());
            if (info.allResident && info.depth > 0) {
                candidateInfos.push({ glyphName, depth: info.depth });
            }
        }
        candidateInfos.sort((left, right) => left.depth - right.depth);
        for (const { glyphName } of candidateInfos) {
            for (const drawing of fontModel.findGlyph?.(glyphName)?.drawings ??
                []) {
                const target = {
                    glyphName,
                    layerId: String(drawing?.id ?? '')
                };
                if (!target.layerId) {
                    continue;
                }
                const key = cascadeTargetKey(target);
                if (skippedKeys.has(key)) {
                    continue;
                }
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
                if (!drawing.isAutomaticAlignedDrawing?.()) {
                    continue;
                }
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
                    if (cacheKey && typeof cacheKey === 'object') {
                        sourceDataCache.delete(cacheKey);
                    }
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
        if (typeof fontModel.recomputeMetricsKeys !== 'function') {
            return new Set<string>();
        }
        const metricsSeeds = new Set<string>(seedGlyphNames);
        if (metricsSeeds.size === 0) {
            return new Set<string>();
        }
        const metricsCandidates = new Set<string>([
            ...metricsSeeds,
            ...(fontModel.collectMetricsKeyDependentGlyphs?.(metricsSeeds) ??
                [])
        ]);
        const eligibleMetricsGlyphs = new Set<string>();
        for (const glyphName of metricsCandidates) {
            if (
                !isGlyphResidentInBridge(bridge, glyphName) ||
                pendingGlyphNames.has(glyphName)
            ) {
                continue;
            }
            const prerequisites =
                fontModel.collectMetricsKeyPrerequisiteGlyphs?.(
                    new Set([glyphName])
                ) ?? [];
            let allPrerequisitesReady = true;
            for (const prereq of prerequisites) {
                if (
                    !isGlyphResidentInBridge(bridge, prereq) ||
                    pendingGlyphNames.has(prereq)
                ) {
                    allPrerequisitesReady = false;
                    break;
                }
            }
            if (allPrerequisitesReady) {
                eligibleMetricsGlyphs.add(glyphName);
            }
        }
        if (eligibleMetricsGlyphs.size === 0) {
            return new Set<string>();
        }
        const allowedMetricsGlyphs = new Set<string>(eligibleMetricsGlyphs);
        for (const seedGlyphName of metricsSeeds) {
            if (isGlyphResidentInBridge(bridge, seedGlyphName)) {
                allowedMetricsGlyphs.add(seedGlyphName);
            }
        }
        const preserveMetricsGlyphs = new Set<string>();
        for (const glyphName of allowedMetricsGlyphs) {
            if (!eligibleMetricsGlyphs.has(glyphName)) {
                preserveMetricsGlyphs.add(glyphName);
            }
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
                if (cacheKey && typeof cacheKey === 'object') {
                    sourceDataCache.delete(cacheKey);
                }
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
        if (recomputedMetrics.size === 0) {
            break;
        }
        const chainedComposites = repairAutomaticComposites(recomputedMetrics);
        if (chainedComposites.size === 0) {
            break;
        }
        nextMetricsSeeds = chainedComposites;
    }
    const stale = rebuilt.filter((target) =>
        bridge.livePreviewDrawingDiffers(target)
    );
    const staleKeys = new Set(stale.map(cascadeTargetKey));
    const unchanged = rebuilt.filter(
        (target) => !staleKeys.has(cascadeTargetKey(target))
    );
    if (unchanged.length) {
        bridge.revertLivePreviewDrawings(unchanged);
    }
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
        for (const drawing of fontModel.findGlyph?.(glyphName)?.drawings ??
            []) {
            out.set(`${glyphName}/${drawing.id}`, drawingFingerprint(drawing));
        }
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
    if (context.localOnly || !isCollabTraceOn()) {
        return false;
    }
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
        if (!glyphName) {
            continue;
        }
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
        )) {
            expanded.add(dependentGlyphName);
        }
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
        if (!glyphNames.length) {
            return;
        }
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
        if (cleared) {
            void cleared.then(recompile);
        } else {
            recompile();
        }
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
        if (entry.glyphRenames?.length) {
            return true;
        }
        const semantic = entry.semanticChangeLogEntries;
        if (semantic?.length) {
            return semantic.some(entryMayAffectAutomaticLigatures);
        }
        const segments = getPathSegments(entry.path);
        if (segments[0] === 'glyphs') {
            if (segments.length <= 4) {
                return true;
            }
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
        if (event.glyphs === null || event.glyphs.length > 0) {
            invalidateLigatureCache();
        }
    });
    const unsubCommitted = bridge.onCommittedChange?.((entries) => {
        if (entries.some(entryMayAffectAutomaticLigatures)) {
            invalidateLigatureCache();
        }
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
                window.cloudPlugin?.canMutateCurrentAsset?.() === false
            ) {
                revert(targets);
                return [];
            }
            // The preview was recomposed from the base as this window had it
            // then; the base may have changed since without recomposing it.
            // Write what the cascade makes now, not the old preview.
            const written = bridge.writeLivePreviewDrawings(
                recomposeForSettle(bridge, targets, sources, stillPending)
            );
            // The rest already match the documents.
            const unchanged = targets.filter(
                (target) =>
                    !written.some(
                        (done) =>
                            done.glyphName === target.glyphName &&
                            done.layerId === target.layerId
                    )
            );
            if (unchanged.length) {
                revert(unchanged);
            }
            return written;
        },
        repairComposites: (glyphNames, stillPending) => {
            if (
                bridge.isReadOnly?.() === true ||
                window.cloudPlugin?.canMutateCurrentAsset?.() === false
            ) {
                return [];
            }
            const stale = recomposeStaleComposites(
                bridge,
                glyphNames,
                stillPending
            );
            return stale.length
                ? bridge.writeLivePreviewDrawings(stale, {
                      knownDiffering: true
                  })
                : [];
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
            ) {
                return cachedLigatureNames;
            }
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

function isDirectSidebearingUndoRedo(
    historyItem: HistoryStackItem | null
): boolean {
    return (
        isDirectSidebearingTransactionLabel(historyItem?.transactionLabel) ||
        flattenCommittedSemanticEntries(historyItem?.entries ?? []).some(
            isIdleSidebearingLockEntry
        )
    );
}

function isDirectSidebearingTransactionLabel(
    transactionLabel: string | null | undefined
): boolean {
    return (
        transactionLabel === 'Set LSB' ||
        transactionLabel === 'Set RSB' ||
        transactionLabel === 'Set sidebearing'
    );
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
    if (!gc || !outlineEditor || !glyphName || !drawingId) {
        return false;
    }

    const drawing = window.fontManager?.currentFont?.fontModel
        ?.findGlyph(glyphName)
        ?.findDrawingById(drawingId);
    if (
        drawing?.is_background === true ||
        drawingId.startsWith('background-') ||
        drawing?.isAutomaticAlignedDrawing?.() === true
    ) {
        return false;
    }

    outlineEditor?.cancelPendingDrawingSwitchAnimation?.();
    if (!outlineEditor.canRefreshSelectedDrawingFromModelExactly?.()) {
        return false;
    }
    if (!outlineEditor.refreshSelectedDrawingFromModel?.()) {
        return false;
    }
    gc.updatePropertyPanel?.();
    if (!deferRender) {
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

    if (typeof fontManager?.awaitWorkerCacheUpdate !== 'function') {
        return;
    }

    let awaitedPromise: Promise<void> | null = null;
    for (;;) {
        const pendingPromise = fontManager.workerCacheUpdatePromise ?? null;
        if (!pendingPromise || pendingPromise === awaitedPromise) {
            return;
        }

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
        if (skipped) {
            return null;
        }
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
        if (undo) {
            pending.undo = undo;
        }
    }
    pending.seen += 1;
    if (pending.seen < pending.count) {
        return null;
    }
    return flushCommittedUiBatch(uiBatch.id);
}

export function flushCommittedUiBatch(
    batchId: string
): CommittedUiRefreshPayload | null {
    const pending = pendingCommittedUiRefreshes.get(batchId);
    if (!pending) {
        return null;
    }
    pendingCommittedUiRefreshes.delete(batchId);
    if (!pending.hasActionable) {
        return null;
    }
    return {
        entries: pending.entries,
        origin: pending.origin,
        workerForwards: pending.workerForwards,
        ...(pending.undo ? { undo: pending.undo } : {})
    };
}

export function resetCommittedUiRefreshCoalescer(): void {
    pendingCommittedUiRefreshes.clear();
}

function isUndoRedoCommittedPacket(entries: ChangeLogEntry[]): boolean {
    return entries.some(
        (entry) =>
            entry.historyAction === 'undo' || entry.historyAction === 'redo'
    );
}

function hasLocalLiveAdvancePreview(entries: ChangeLogEntry[]): boolean {
    return entries.some((entry) => {
        const changeSource =
            entry.editSource ?? entry.compileChangeSource ?? null;
        return (
            changeSource === 'mouse-drag-outline' &&
            (entry.transactionLabel === 'Drag component' ||
                entry.transactionLabel === 'Drag point' ||
                entry.transactionLabel === 'Scale selection')
        );
    });
}

/**
 * Committed live advance patches are only safe when the following editing
 * compile will stay outline-only (no reshape with kerning). Full / null,
 * anchor, and kerning commits reshape authoritatively — patching drawing.width
 * into a shaped run first strips pair kerning until that reshape lands.
 */
function shouldApplyCommittedLiveAdvanceRefresh(
    editType: CommittedCompileEditType
): boolean {
    return editType === 'outline';
}

function hasSidebearingVisualAnchor(entries: ChangeLogEntry[]): boolean {
    return flattenCommittedSemanticEntries(entries).some(
        isIdleSidebearingLockEntry
    );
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
    localCompileContext?: LocalCommittedCompileContext | null
): {
    skipLayerDataFetch: boolean;
    deferAdvanceRefreshUntilCommittedCanvas: boolean;
} {
    if (!isUndoRedoCommittedPacket(entries) && !context) {
        return {
            skipLayerDataFetch: false,
            deferAdvanceRefreshUntilCommittedCanvas: false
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
        isSidebearingUndoRedo || deferAdvanceRefreshUntilCommittedCanvas;
    const refreshedExactDrawing = syncImmediateUndoOutlineDrawingFromModel(
        editedGlyphName,
        drawingId,
        deferUndoCanvasPaint
    );
    // PM-29: When syncImmediateUndoOutlineDrawingFromModel succeeded, it
    // already refreshed the exact edited drawing synchronously from the model.
    const skipLayerDataFetch = refreshedExactDrawing;
    return {
        skipLayerDataFetch,
        deferAdvanceRefreshUntilCommittedCanvas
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
    ) {
        return true;
    }

    const currentWorkerCachePromise =
        (
            window.fontManager as
                { workerCacheUpdatePromise?: Promise<void> | null } | undefined
        )?.workerCacheUpdatePromise ?? null;
    if (
        settledWorkerCachePromise !== undefined &&
        currentWorkerCachePromise === settledWorkerCachePromise &&
        fontCompilation.hasWorkerCacheDocument()
    ) {
        return true;
    }

    // An existing worker document is the previous packet. This compile waits
    // for the forward that belongs to the packet being committed.
    await awaitCommittedWorkerCacheSettled(awaitWorkerSync);
    return fontCompilation.hasWorkerCacheDocument();
}

function committedPacketLocksKerningPair(entries: ChangeLogEntry[]): boolean {
    return flattenCommittedSemanticEntries(entries).some(
        (entry) =>
            entry.compileEditType === 'kerning-value' ||
            entry.compileEditType === 'kerning-groups' ||
            entry.compileChangeSource === 'keyboard-kerning-value' ||
            (entry.path?.[0] === 'masters' &&
                (entry.path?.[2] === 'kerning' ||
                    entry.path?.[2] === 'kerning_rtl'))
    );
}

function flattenCommittedSemanticEntries(
    entries: ChangeLogEntry[]
): ChangeLogEntry[] {
    const flattened: ChangeLogEntry[] = [];
    for (const entry of entries) {
        if (entry.semanticChangeLogEntries?.length) {
            flattened.push(...entry.semanticChangeLogEntries);
        } else {
            flattened.push(entry);
        }
    }
    return flattened;
}

function isExplicitSidebearingCompileSource(
    source: string | null | undefined
): boolean {
    return (
        source === 'mouse-drag-sidebearing' || source === 'keyboard-sidebearing'
    );
}

function isIdleSidebearingLockEntry(entry: ChangeLogEntry): boolean {
    return (
        isDirectSidebearingTransactionLabel(entry.transactionLabel) ||
        isSidebearingKeyCommittedEntry(entry) ||
        isExplicitSidebearingCompileSource(entry.editSource) ||
        isExplicitSidebearingCompileSource(entry.compileChangeSource)
    );
}

function committedPacketLocksActiveGlyphBbox(
    entries: ChangeLogEntry[]
): boolean {
    if (!window.glyphCanvas?.outlineEditor?.active) {
        return false;
    }
    return flattenCommittedSemanticEntries(entries).some(
        isIdleSidebearingLockEntry
    );
}

function committedPacketLocksActiveGlyphRightEdge(
    entries: ChangeLogEntry[]
): boolean {
    if (!window.glyphCanvas?.outlineEditor?.active) {
        return false;
    }
    if (committedPacketLocksActiveGlyphBbox(entries)) {
        return false;
    }
    return flattenCommittedSemanticEntries(entries).some(
        (entry) => entry.visualAnchorSide === 'left'
    );
}

/**
 * Capture this window's idle viewer lock before a committed packet mutates
 * the canvas. Same lock for local, remote, undo, and redo. Live drags and
 * sidebearing bursts on this window still bypass it. Edit mode locks origin
 * unless the packet is a sidebearing edit (bbox center) or a keyed LSB
 * outline/component realignment (advance right edge).
 */
function applyIdleViewLock(entries: ChangeLogEntry[]): boolean {
    const gc = window.glyphCanvas;
    if (!gc || typeof gc.captureIdleViewLock !== 'function') {
        return false;
    }
    return gc.captureIdleViewLock({
        kerningPair: committedPacketLocksKerningPair(entries),
        bboxCenter: committedPacketLocksActiveGlyphBbox(entries),
        rightEdge: committedPacketLocksActiveGlyphRightEdge(entries)
    });
}

function reapplyIdleViewLockAfterModelSync(applied: boolean): void {
    if (!applied) {
        return;
    }
    window.glyphCanvas?.reapplyIdleViewLock?.();
    window.glyphCanvas?.updatePropertyPanel?.();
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
    }
): Promise<void> {
    const changedGlyphNames = new Set<string>();
    for (const glyphName of glyphNames) {
        if (typeof glyphName === 'string' && glyphName.length > 0) {
            changedGlyphNames.add(glyphName);
        }
    }

    // Include dependent composite glyphs (glyphs that use any changed
    // glyph as a component). Their rendered outlines also change when
    // the source glyph's outline, anchors, or sidebearings are modified.
    const fontModel =
        window.fontManager?.currentFont?.fontModel ?? window.currentFontModel;
    if (fontModel?.collectComponentDependentGlyphs) {
        for (const dependentGlyphName of fontModel.collectComponentDependentGlyphs(
            changedGlyphNames
        )) {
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
                        : undefined)
                }
            })
        );
        if (!options?.forceFullRender) {
            return;
        }
    }

    if (options?.forceFullRender || options?.fallbackToFullRender !== false) {
        // Fallback: full overview re-render when no specific glyphs
        // can be identified from the change entries (or when a font-wide
        // axis update accompanies glyph-specific changes).
        const glyphOverview = window.glyphOverviewInstance;
        if (typeof glyphOverview?.renderGlyphOutlines === 'function') {
            await glyphOverview.renderGlyphOutlines(
                glyphOverview.currentLocation ?? {},
                { invalidateSharedOutlines: true }
            );
        }
    }
}

/**
 * Refresh the glyph overview from committed change metadata so both
 * sender and receiver windows invalidate the same set of tiles.
 */
function collectChangedGlyphNamesFromEntries(
    entries: ChangeLogEntry[]
): Set<string> {
    const changedGlyphNames = new Set<string>();
    for (const entry of entries) {
        for (const target of normalizeWorkerReplayTargets(
            entry.workerReplayTargets
        )) {
            if (target.glyphName) {
                changedGlyphNames.add(target.glyphName);
            }
        }
    }
    const entryPaths = entries
        .map((e) => e.path)
        .filter((p): p is string => !!p);
    for (const glyphName of deriveGlyphNamesFromPaths(entryPaths)) {
        changedGlyphNames.add(glyphName);
    }
    return changedGlyphNames;
}

/**
 * Tell Auto QA which glyphs a committed packet changed, so it observes only
 * those again. A packet that adds, removes or renames glyphs, or changes the
 * glyph list as a whole, makes it observe every glyph.
 */
function markAutoQaGlyphsFromCommittedEntries(entries: ChangeLogEntry[]): void {
    const changesGlyphList = entries.some((entry) => {
        const path = getPathSegments(entry.path);
        return (
            path[0] === 'glyphs' &&
            (path.length === 1 ||
                path[2] === 'name' ||
                (path.length === 2 &&
                    (entry.op === 'add' || entry.op === 'remove')))
        );
    });
    if (changesGlyphList) {
        markQaGlyphsChanged('all');
        return;
    }
    markQaGlyphsChanged(collectChangedGlyphNamesFromEntries(entries));
}

async function refreshGlyphOverviewFromCommittedEntries(
    entries: ChangeLogEntry[]
): Promise<void> {
    const hasGlyphIdentityChange = entries.some((entry) => {
        const path = getPathSegments(entry.path);
        return (
            path[0] === 'glyphs' &&
            (path[2] === 'name' ||
                (path.length === 2 &&
                    (entry.op === 'add' || entry.op === 'remove')))
        );
    });
    if (hasGlyphIdentityChange && window.glyphOverviewInstance) {
        const glyphs = listOverviewGlyphRecords({
            fontJson: window.fontManager?.currentFont?.babelfontData as
                Record<string, unknown> | null | undefined,
            hydratedGlyphs: window.currentFontModel?.glyphs || []
        }).map((glyph) => ({
            id: glyph.id,
            name: glyph.name,
            codepoints: glyph.codepoints
        }));
        if (typeof window.glyphOverviewInstance.syncGlyphs === 'function') {
            await window.glyphOverviewInstance.syncGlyphs(glyphs);
        } else if (
            typeof window.glyphOverviewInstance.updateGlyphs === 'function'
        ) {
            await window.glyphOverviewInstance.updateGlyphs(glyphs);
        }
    }

    const changedGlyphNames = collectChangedGlyphNamesFromEntries(entries);

    await refreshGlyphOverviewFromGlyphNames(changedGlyphNames, {
        // Kerning, kern groups, features, font info metadata, instances, and
        // station name/guides/format_specific change no glyph outline tile.
        fallbackToFullRender: !entries.every(isOverviewOutlineUnaffectedEntry),
        // Mixed axis + glyph commits (e.g. axis reorder with variation rule
        // remaps) still require a full overview re-render with shared cache
        // invalidation.
        forceFullRender: committedEntriesTouchAxes(entries)
    });
}

const OVERVIEW_OUTLINE_UNAFFECTED_ROOTS = new Set([
    'names',
    'features',
    'instances',
    'version',
    'date',
    'note',
    'format_specific',
    'glyphCatalog',
    'custom_ot_values'
]);

const OVERVIEW_OUTLINE_UNAFFECTED_STATION_FIELDS = new Set([
    'name',
    'guides',
    'format_specific'
]);

/**
 * A committed entry whose change cannot alter any glyph's rendered overview
 * outline or tile membership (kerning, kern groups, font metadata, features,
 * instances, glyph catalog metadata, or station name/guides/format_specific).
 */
export function isOverviewOutlineUnaffectedEntry(
    entry: ChangeLogEntry
): boolean {
    const semantic = entry.semanticChangeLogEntries;
    if (semantic?.length) {
        return semantic.every(isOverviewOutlineUnaffectedEntry);
    }
    const path = entry.path ?? '';
    if (!path) {
        return false;
    }
    if (isStationKerningPath(path) || isKerningGroupPath(path)) {
        return true;
    }
    const segments = getPathSegments(path);
    if (!segments.length) {
        return false;
    }
    if (OVERVIEW_OUTLINE_UNAFFECTED_ROOTS.has(segments[0])) {
        return true;
    }
    if (
        segments[0] === 'masters' &&
        segments.length >= 3 &&
        OVERVIEW_OUTLINE_UNAFFECTED_STATION_FIELDS.has(segments[2])
    ) {
        return true;
    }
    return false;
}

/**
 * True when synced entries may have altered glyph membership, glyph names, or
 * glyph shapes/component references (so pure topology caches cannot be carried
 * across the rebuilt `Font` wrapper).
 */
export function syncedEntriesTouchGlyphTopology(
    entries: ChangeLogEntry[]
): boolean {
    if (!entries.length) {
        return true;
    }
    return entries.some((entry) => {
        if (entry.glyphRenames?.length) {
            return true;
        }
        if (entry.semanticChangeLogEntries?.length) {
            return syncedEntriesTouchGlyphTopology(
                entry.semanticChangeLogEntries
            );
        }
        const path = entry.path ?? '';
        if (!path) {
            return true;
        }
        const segments = getPathSegments(path);
        if (!segments.length) {
            return true;
        }
        const root = segments[0];
        if (
            root === 'font' ||
            root === 'glyphOrder' ||
            root === 'glyphCatalog'
        ) {
            return true;
        }
        if (root !== 'glyphs') {
            return false;
        }
        if (segments.length <= 2) {
            return true;
        }
        if (segments[2] === 'name') {
            return true;
        }
        if (segments[2] === 'layers') {
            if (segments.length <= 4) {
                return true;
            }
            const drawingField = segments[4];
            if (
                drawingField === 'shapes' ||
                drawingField === DRAWING_SHAPE_DATA_KEY ||
                drawingField === 'shapeOrder'
            ) {
                return true;
            }
        }
        return false;
    });
}

/** Detect whether a committed entry changed the component graph of its glyph. */
function changesComponentReferences(entry: ChangeLogEntry): boolean {
    const segments = getPathSegments(entry.path);
    const shapeContainerIndex = segments.findIndex(
        (segment) => segment === 'shapes' || segment === DRAWING_SHAPE_DATA_KEY
    );
    if (shapeContainerIndex < 0) {
        return false;
    }
    const tail = segments.slice(shapeContainerIndex + 1);
    // e.g. shapes.<idx>.reference, shapes.<idx>.Component.reference,
    // or shapeDataById.<id>.reference
    if (
        tail.length >= 2 &&
        tail
            .slice(1)
            .some(
                (segment) => segment === 'reference' || segment === 'Component'
            )
    ) {
        return true;
    }

    if (tail.length !== 1) {
        return false;
    }

    const hasDirectComponentReference = (value: unknown): boolean => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
            return false;
        }

        const record = value as Record<string, unknown>;
        return (
            typeof record.reference === 'string' ||
            typeof (record.Component as Record<string, unknown> | undefined)
                ?.reference === 'string'
        );
    };

    return (
        hasDirectComponentReference(entry.replayOldValue ?? entry.oldValue) ||
        hasDirectComponentReference(entry.replayNewValue ?? entry.newValue)
    );
}

/** Detect Font Info / model axis topology edits that require slider rebuild. */
export function committedEntriesTouchAxes(entries: ChangeLogEntry[]): boolean {
    return entries.some((entry) => {
        const path = entry.path ?? '';
        return path === 'axes' || path.startsWith('axes.');
    });
}

function entriesTouchMasters(entries: ChangeLogEntry[]): boolean {
    return entries.some((entry) => {
        if (entry.semanticChangeLogEntries?.length) {
            return entriesTouchMasters(entry.semanticChangeLogEntries);
        }
        const segments = getPathSegments(entry.path ?? '');
        return segments[0] === 'masters';
    });
}

function entriesTouchOnlyGlyphs(entries: ChangeLogEntry[]): boolean {
    if (entries.length === 0) {
        return false;
    }
    return entries.every((entry) => {
        if (entry.glyphRenames?.length) {
            return false;
        }
        if (entry.semanticChangeLogEntries?.length) {
            return entriesTouchOnlyGlyphs(entry.semanticChangeLogEntries);
        }
        const segments = getPathSegments(entry.path ?? '');
        return segments.length >= 2 && segments[0] === 'glyphs';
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
    if (origin === 'remote' && entries.length === 0) {
        return;
    }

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
                forceTrigger:
                    origin === 'remote' ||
                    (isUndoRedoPacket && !deferIntermediateUndoBurstCompile),
                waitForCompletion:
                    origin === 'remote' ||
                    (origin === 'local' &&
                        isUndoRedoPacket &&
                        !deferIntermediateUndoBurstCompile)
            }));
    const localCompileContext =
        origin === 'local'
            ? (dependencies?.localCompileContext ??
              resolveLocalCommittedCompileContext(entries))
            : null;
    const awaitWorkerSync =
        dependencies?.awaitWorkerSync ??
        (() => fontCompilation.awaitWorkerDocumentReadyForCompile());
    let postCommitUiRefreshed = false;
    const refreshPostCommitUi = async () => {
        if (postCommitUiRefreshed) {
            return;
        }
        postCommitUiRefreshed = true;
        if (committedEntriesTouchAxes(entries)) {
            await window.glyphCanvas?.axesManager?.updateAxesUI?.();
        }
        await refreshGlyphOverviewFromCommittedEntries(entries);
        await window.glyphOverviewFilterManager?.handleCommittedChangeEntries(
            entries
        );
    };

    // The overview and filters follow the change even when the canvas
    // refresh or the compile fails; a tile otherwise keeps the old outline.
    let compileCompleted = false;
    try {
        const localUndoRedoVisualSync =
            origin === 'local'
                ? applyLocalUndoRedoVisualSync(
                      entries,
                      dependencies?.localUndoRedoContext,
                      localCompileContext
                  )
                : null;

        const replayTargets = collectReplayTargetsFromEntries(entries);
        const selectedDrawingId =
            window.glyphCanvas?.outlineEditor?.selectedDrawingId;
        const selectedGlyphName = getActiveEditedGlyphName();
        const isRemote = origin === 'remote';
        const isSidebearingCommit =
            !isRemote && hasSidebearingVisualAnchor(entries);
        const { editType, changeSource } = isRemote
            ? readStampForOrigin(entries, 'remote')
            : (localCompileContext ??
              resolveLocalCommittedCompileContext(entries));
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
        const changedGlyphNames = collectChangedGlyphNamesFromEntries(entries);
        const parsedStack =
            window.glyphCanvas?.outlineEditor?.parseGlyphStack?.() || [];
        const openRootGlyphName = parsedStack[0]?.glyphName ?? null;
        let isUnrelatedGlyphOnlyCommit = false;
        if (
            changedGlyphNames.size > 0 &&
            entriesTouchOnlyGlyphs(entries) &&
            (!!selectedGlyphName || !!openRootGlyphName)
        ) {
            const affectedGlyphNames = new Set(
                expandGlyphNamesWithComponentDependents([...changedGlyphNames])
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
        const selectedDrawing =
            selectedGlyphName && selectedDrawingId
                ? window.fontManager?.currentFont?.fontModel
                      ?.findGlyph?.(selectedGlyphName)
                      ?.findDrawingById?.(selectedDrawingId)
                : null;
        const requiresBackgroundDrawingRefresh =
            selectedDrawing?.is_background === true ||
            (selectedDrawingId?.startsWith('background-') ?? false);
        const canPreferExactVisualRefresh =
            !isUndoRedoPacket &&
            !requiresBackgroundDrawingRefresh &&
            !committedEntriesTouchAxes(entries) &&
            !entriesTouchMasters(entries) &&
            selectedDrawing?.isAutomaticAlignedDrawing?.() !== true;

        let refreshOptions: Parameters<
            typeof refreshCanvasFromCommittedModelSync
        >[2];
        if (isRemote) {
            refreshOptions = {
                skipDeferredCanvasRepaint: appliedIdleViewLock,
                ...(isOutlineUnaffectedCommit || isUnrelatedGlyphOnlyCommit
                    ? { skipLayerDataFetch: true }
                    : {}),
                preferExactDrawingDataRefresh: canPreferExactVisualRefresh,
                ...(Object.keys(liveAdvanceDeltas).length > 0
                    ? { liveAdvanceDeltas }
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
            refreshOptions = {
                skipDeferredCanvasRepaint:
                    (appliedIdleViewLock ||
                        isUndoRedoPacket ||
                        isSidebearingCommit) &&
                    !requiresBackgroundDrawingRefresh &&
                    !localUndoRedoVisualSync!
                        .deferAdvanceRefreshUntilCommittedCanvas,
                skipLayerDataFetch:
                    localUndoRedoVisualSync!.skipLayerDataFetch ||
                    isOutlineUnaffectedCommit ||
                    isUnrelatedGlyphOnlyCommit,
                preferExactDrawingDataRefresh: canPreferExactVisualRefresh,
                ...(includeLiveAdvanceDeltas ? { liveAdvanceDeltas } : {})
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

        let settledWorkerCachePromise: Promise<void> | null;
        if (canRefreshBeforeWorkerSync) {
            const workerSettledPromise =
                awaitCommittedWorkerCacheSettled(awaitWorkerSync);
            workerSettledPromise.catch(() => undefined);
            await refreshCanvasFromCommittedModelSync(undefined, undefined, {
                ...refreshOptions,
                beforeWorkerFetch: () => workerSettledPromise,
                ...(replayTargets.length > 0
                    ? { workerReplayTargets: replayTargets }
                    : {})
            });
            reapplyIdleViewLockAfterModelSync(appliedIdleViewLock);
            await workerSettledPromise;
            settledWorkerCachePromise =
                (
                    window.fontManager as
                        | { workerCacheUpdatePromise?: Promise<void> | null }
                        | undefined
                )?.workerCacheUpdatePromise ?? null;
        } else {
            await awaitCommittedWorkerCacheSettled(awaitWorkerSync);
            settledWorkerCachePromise =
                (
                    window.fontManager as
                        | { workerCacheUpdatePromise?: Promise<void> | null }
                        | undefined
                )?.workerCacheUpdatePromise ?? null;
            await refreshCanvasFromCommittedModelSync(undefined, undefined, {
                ...refreshOptions,
                ...(replayTargets.length > 0
                    ? { workerReplayTargets: replayTargets }
                    : {})
            });
            reapplyIdleViewLockAfterModelSync(appliedIdleViewLock);
        }

        if (
            !(await awaitCommittedEditingCompileReady(
                isUndoRedoPacket,
                awaitWorkerSync,
                settledWorkerCachePromise
            ))
        ) {
            window.glyphCanvas?.clearIdleViewLock?.();
            return;
        }
        await requestCompile(changeSource, editType);
        compileCompleted = true;
    } finally {
        if (appliedIdleViewLock && !compileCompleted) {
            window.glyphCanvas?.clearIdleViewLock?.();
        }
        await refreshPostCommitUi();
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
    return enqueueBridgeSync(async () => {
        await refreshCanvasFromCommittedModelSync();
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
        if (pendingUndoRedoQueue.length >= MAX_PENDING_UNDO_REDO_QUEUE) {
            return Promise.resolve();
        }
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
        window.glyphCanvas?.flushLiveKerningPreview?.();
        await window.glyphCanvas?.outlineEditor?.prepareForHistoryUndoRedo?.();
        await window.glyphCanvas?.outlineEditor?.flushPendingKeyboardPreviewCommit?.();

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
        await awaitWorkerCacheUpdateOrReport(
            window.fontManager?.awaitWorkerCacheUpdate?.bind(window.fontManager)
        );
        if (window.patchSyncEngine !== bridge) {
            restoreFontInfoScroll();
            clearPendingUndoRedoQueue();
            return false;
        }
        // Always undo/redo the glyph currently being edited.
        // This is the last glyph in glyph stack, passed as glyphName.
        const targetGlyph = step.glyphName;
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
        if (!fallbackEntries.length) {
            return true;
        }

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
                if (!shouldContinue || undoRedoLifecycleState !== runState) {
                    break;
                }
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

function isSyncWindow(): boolean {
    return isLinkedPeerSnapshotSearch(window.location.search);
}

let linkedPeerBootstrapActive = false;
let linkedPeerOpenDetail: {
    path: string;
    sourcePlugin: FilesystemPlugin | null;
} | null = null;

let activeCascadePreviewHostDispose: (() => void) | null = null;

type BridgeBootstrapWindow = Window & {
    remoteCascadePreview?: RemoteCascadePreview;
    __pendingCloudBridgeBootstrapDocuments?: Array<{
        documentId: string;
        bytes: Uint8Array;
    }>;
    __pendingCloudBridgeBootstrapState?: Uint8Array;
    __pendingCloudBridgeBootstrapChangeLog?: ChangeLogEntry[];
    __pendingSparseSession?: boolean;
    __pendingSparseWorkingGlyphIds?: string[];
};

/**
 * Tear down any existing PatchSyncEngine / WindowSync before loading a new font.
 */
function destroyExisting(): void {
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

    if (!detail?.babelfontData) {
        return;
    }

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
        return [...recomposition, ...features];
    });
    window.patchSyncEngine = bridge;
    window.changeBridge = bridge;
    const bridgeWin = window as BridgeBootstrapWindow;
    const bootstrapDocuments = bridgeWin.__pendingCloudBridgeBootstrapDocuments;
    const bootstrapState = bridgeWin.__pendingCloudBridgeBootstrapState;
    const bootstrapChangeLog = bridgeWin.__pendingCloudBridgeBootstrapChangeLog;
    delete bridgeWin.__pendingCloudBridgeBootstrapDocuments;
    delete bridgeWin.__pendingCloudBridgeBootstrapState;
    delete bridgeWin.__pendingCloudBridgeBootstrapChangeLog;
    // Taken before anything can fail, like the bootstrap documents: a load
    // that fails must not hand them to the next font's open.
    const sparseWorkingGlyphIds = bridgeWin.__pendingSparseSession
        ? (bridgeWin.__pendingSparseWorkingGlyphIds ?? [])
        : null;
    delete bridgeWin.__pendingSparseSession;
    delete bridgeWin.__pendingSparseWorkingGlyphIds;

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
        if (options?.drawingScoped === true && fm.currentFont.fontModel) {
            return;
        }

        const prevModel = fm.currentFont.fontModel;
        // Rebuild Font model from the patched babelfontData
        const nextModel = Font.fromData(fm.currentFont.babelfontData);
        if (
            prevModel &&
            options?.syncedEntries?.length &&
            !syncedEntriesTouchGlyphTopology(options.syncedEntries)
        ) {
            nextModel.carryPureTopologyCachesFrom(prevModel);
        }
        fm.currentFont.fontModel = nextModel;
        window.currentFontModel = nextModel;

        window.dispatchEvent(new CustomEvent('fontModelSync'));
    });

    // Wire dirty marking: when PatchSyncEngine records a change, also mark
    // the font as unsaved. The committed-change funnel owns editing compile
    // requests so every request carries packet-explicit context.
    bridge.onDirty(() => {
        const fontManager = window.fontManager;
        if (fontManager?.currentFont) {
            // A compile already in flight must still rerun on the new data.
            fontManager.currentFont.markDirty(undefined, {
                requestEditingCompile: false,
                keepPendingCompile: true
            });
            void fontManager.updateDirtyIndicator();
            window.saveButton?.updateButtonState?.();
        }
    });

    // Collect what each commit changed, so that saving a folder source
    // (.ufo, .glyphspackage) rewrites only those files. Glyphs reloaded from
    // their files already match them.
    bridge.onCommittedChange((entries) => {
        const tracker = window.fontManager?.currentFont?.folderSaveTracker;
        if (!tracker) {
            return;
        }
        tracker.recordEntries(
            entries.filter(
                (entry) =>
                    entry.compileChangeSource !== EXTERNAL_SOURCE_RELOAD_SOURCE
            )
        );
    });

    let latestWorkerForward: Promise<void> = Promise.resolve();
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
        // Font-deps packets and glyph-revision stamps are derived data:
        // nothing to refresh or compile. A revision stamp only announces a
        // glyph edit; the glyph’s own packet or its catch-up carries it, and
        // compiling on the stamp alone would build from the old outline.
        const entries = allEntries.filter(
            (entry) =>
                entry.path !== FONT_DEPS_ENTRY_PATH &&
                !isGlyphRevisionPath(entry.path)
        );
        const skipped = allEntries.length > 0 && entries.length === 0;
        if (!skipped) {
            markAutoQaGlyphsFromCommittedEntries(entries);
        }
        // Consume and reset so a subsequent localOnly or rename-partial commit
        // never inherits a stale (or previously rejected) worker forward.
        const workerForward = latestWorkerForward;
        latestWorkerForward = Promise.resolve();
        const localUndoRedoContext =
            !skipped &&
            context.origin === 'local' &&
            undoRedoLifecycleState.kind === 'running' &&
            undoRedoLifecycleState.context
                ? undoRedoLifecycleState.context
                : undefined;
        if (localUndoRedoContext && undoRedoLifecycleState.kind === 'running') {
            undoRedoLifecycleState.context = null;
        }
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
                    if (partial) {
                        dispatchCommittedUiRefresh(partial);
                    }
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
        if (hasBootstrapDocuments) {
            bridge.applyDocumentSetState(bootstrapDocuments!);
        } else if (hasBootstrapState) {
            bridge.applyFullState(bootstrapState!);
        }
        if (!syncWindow && bootstrapChangeLog?.length) {
            bridge.importChangeLog(bootstrapChangeLog);
        }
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
        bridge.seedFontDepsFromIndex(localSparseBootstrap.fontDeps);
        bridge.beginSparseWorkingSet(localSparseBootstrap.workingGlyphIds);
    } else if (sparseWorkingGlyphIds) {
        bridge.beginSparseWorkingSet(sparseWorkingGlyphIds);
    }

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
    bridge.setWorkerDocumentReplaceCallback((documentId, state) => {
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
                state.slice(),
                readCurrent
            );
        }
    });

    bridge.setWorkerDocumentUnloadCallback((documentIds) => {
        if (!documentIds.length) {
            return;
        }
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
        lastUpdate: Uint8Array;
        lastDocumentId?: string;
        lastGlyphDocumentId?: string;
        changedGlyphs: Set<string>;
        nonGlyphChangeHints: Set<string>;
        drawingTargets: Map<string, WorkerReplayTarget>;
        glyphRenames: Array<{ oldName: string; newName: string }>;
        invalidateLayoutClosure: boolean;
        metaChanged: boolean;
        allLocal: boolean;
        microtaskScheduled: boolean;
        completionPromise: Promise<void>;
        resolveCompletion: (p: Promise<void>) => void;
    };
    const pendingUnifiedWorkerBatches = new Map<
        string,
        PendingUnifiedWorkerBatch
    >();

    const emitWorkerYjsUpdate = (params: {
        update: Uint8Array;
        changedGlyphs: string[];
        nonGlyphChangeHints: string[];
        drawingTargets: WorkerReplayTarget[];
        glyphRenames: Array<{ oldName: string; newName: string }>;
        invalidateLayoutClosure: boolean;
        documentId?: string;
        skipRestingCheck: boolean;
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
        if (!batch) {
            return null;
        }
        pendingUnifiedWorkerBatches.delete(batchId);
        const effectiveDocumentId = batch.metaChanged
            ? undefined
            : (batch.lastGlyphDocumentId ?? batch.lastDocumentId);
        const tracked = emitWorkerYjsUpdate({
            update: batch.lastUpdate,
            changedGlyphs: Array.from(batch.changedGlyphs),
            nonGlyphChangeHints: Array.from(batch.nonGlyphChangeHints),
            drawingTargets: Array.from(batch.drawingTargets.values()),
            glyphRenames: batch.glyphRenames,
            invalidateLayoutClosure: batch.invalidateLayoutClosure,
            documentId: effectiveDocumentId,
            skipRestingCheck: batch.allLocal
        });
        batch.resolveCompletion(tracked);
        return tracked;
    };

    bridge.setYjsWorkerCallback(
        (update, changeLogEntries, documentId, options) => {
            // The worker validates a rename against every renamed shard at once,
            // so a multi-document rename commit reseeds it from the bridge once
            // all of the commit's packets exist.
            if (options?.renameBatch === 'partial') {
                latestWorkerForward = Promise.resolve();
                return;
            }
            if (options?.renameBatch === 'last') {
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
                ) {
                    fullFontCompilation.resetWorkerDocumentTracking();
                } else {
                    fullFontCompilation.setWorkerCacheDocumentReady?.(false);
                }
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

            // PM-34: In shared-memory unified mode, the compile workers hold no
            // Y.Docs and read SHARED_ACTIVE_FONT directly. Coalesce multi-shard
            // uiBatch commits into a single worker sync + mirror invalidation.
            const uiBatch = options?.uiBatch;
            if (
                fontCompilation.isSharedMemoryUnifiedMode?.() === true &&
                uiBatch &&
                uiBatch.count > 1
            ) {
                let batch = pendingUnifiedWorkerBatches.get(uiBatch.id);
                if (!batch) {
                    let resolveCompletion!: (p: Promise<void>) => void;
                    const completionPromise = new Promise<void>((resolve) => {
                        resolveCompletion = (p) => {
                            void p.then(resolve, resolve);
                        };
                    });
                    batch = {
                        seen: 0,
                        count: uiBatch.count,
                        lastUpdate: update,
                        lastDocumentId: documentId,
                        changedGlyphs: new Set(),
                        nonGlyphChangeHints: new Set(),
                        drawingTargets: new Map(),
                        glyphRenames: [],
                        invalidateLayoutClosure: false,
                        metaChanged: false,
                        allLocal: true,
                        microtaskScheduled: false,
                        completionPromise,
                        resolveCompletion
                    };
                    pendingUnifiedWorkerBatches.set(uiBatch.id, batch);
                }
                batch.seen += 1;
                batch.lastUpdate = update;
                batch.lastDocumentId = documentId;
                if (
                    typeof documentId === 'string' &&
                    documentId.startsWith('glyph:')
                ) {
                    batch.lastGlyphDocumentId = documentId;
                }
                for (const glyphName of changedGlyphs) {
                    batch.changedGlyphs.add(glyphName);
                }
                for (const hint of nonGlyphChangeHints) {
                    batch.nonGlyphChangeHints.add(hint);
                }
                for (const target of drawingTargets) {
                    batch.drawingTargets.set(
                        `${target.glyphName}\0${target.layerId}`,
                        target
                    );
                }
                if (glyphRenames.length) {
                    batch.glyphRenames.push(...glyphRenames);
                }
                if (invalidateLayoutClosure) {
                    batch.invalidateLayoutClosure = true;
                }
                const shardMetaChanged =
                    invalidateLayoutClosure ||
                    nonGlyphChangeHints.length > 0 ||
                    glyphRenames.length > 0 ||
                    !documentId ||
                    (!documentId.startsWith('glyph:') &&
                        !documentId.startsWith('catalog:'));
                if (shardMetaChanged) {
                    batch.metaChanged = true;
                }
                if (options?.origin !== 'local') {
                    batch.allLocal = false;
                }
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
                            flushUnifiedWorkerBatch(batchId);
                        });
                    }
                }
                return;
            }

            latestWorkerForward = emitWorkerYjsUpdate({
                update,
                changedGlyphs,
                nonGlyphChangeHints,
                drawingTargets,
                glyphRenames,
                invalidateLayoutClosure,
                documentId,
                skipRestingCheck: options?.origin === 'local'
            });
        }
    );

    // Seed the Rust Y.Doc immediately after bridge initialisation so that the
    // YJS_ONLY: Binary Yjs state sent to worker for seedYdoc (N3).
    // In unified shared-memory mode, skip encoding all Y.Docs to binary (which
    // seedWorkerDocumentSet would discard) and publish SHARED_ACTIVE_FONT directly.
    if (!window.windowRole?.isLinkedWindow?.()) {
        if (fontCompilation.isSharedMemoryUnifiedMode?.()) {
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
        ) {
            remoteCascadePreview.noteCollaboratorEdit(entries);
        } else {
            remoteCascadePreview.noteStoredChange(entries);
        }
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
            if (glyphName && drawingId) {
                touchedTargets.add(`${glyphName}\u0000${drawingId}`);
            }
        }
        livePreviewReceiver.settle(touchedTargets);
    });
    if (linkedPeerBootstrapActive && linkedPeerOpenDetail) {
        const openDetail = linkedPeerOpenDetail;
        sync.setResidentSnapshotConsumer((fontData) => {
            window.dispatchEvent(
                new CustomEvent('fontLoaded', {
                    detail: {
                        path: openDetail.path,
                        sourcePlugin: openDetail.sourcePlugin,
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
        if (window.windowRole?.isLinkedWindow()) {
            window.close();
        }
    });

    if (isSyncWindow()) {
        // Linked window: also request the full Y.Doc state from the
        // main window so undo history and pending edits are merged.
        // The URL keeps ?sync: a reload must take main's document again,
        // never reopen the source as a second copy.
        sync.requestFullState();
        console.log('Sync window — initialised locally + requested peer state');
    } else {
        console.log('Main window — PatchSyncEngine initialised');
    }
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
    if (detail) {
        detail.bridgeError = failure;
    }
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
    if (!detail?.path || window.patchSyncEngine) {
        return;
    }
    linkedPeerOpenDetail = {
        path: detail.path,
        sourcePlugin: detail.sourcePlugin ?? null
    };
    linkedPeerBootstrapActive = true;
    const runInit = () => {
        if (window.patchSyncEngine) {
            return;
        }
        try {
            initializeBridge({
                path: detail.path!,
                babelfontData: {}
            });
        } catch (error) {
            linkedPeerBootstrapActive = false;
            linkedPeerOpenDetail = null;
            failBridgeInitialization(error);
        }
    };
    if (isRustDocReady()) {
        runInit();
    } else {
        void ensureRustKernelReady().then(
            () => runInit(),
            (error) => {
                linkedPeerBootstrapActive = false;
                linkedPeerOpenDetail = null;
                failBridgeInitialization(error);
            }
        );
    }
});

// Fallback bootstrap: if a font is already loaded before this module
// subscribed to fontModelReady, initialize the bridge from currentFont.
queueMicrotask(() => {
    if (window.patchSyncEngine && window.windowSync) {
        return;
    }
    const currentFont = window.fontManager?.currentFont;
    if (!currentFont?.babelfontData) {
        return;
    }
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
    if (didAnnounceWindowClose) {
        return;
    }
    didAnnounceWindowClose = true;

    if (window.windowRole?.isMainWindow()) {
        window.windowSync?.announceMainWindowClosing();
    }
    window.windowSync?.announceClose();
}

window.addEventListener('pagehide', announceWindowClose);
