import {
    createLogEntry,
    deriveGlyphNameFromPath,
    deriveDrawingIdFromPath,
    deriveObjectInfoFromPath,
    historyReplayValue,
    normalizeGlyphRenames,
    normalizeWorkerReplayTargets,
    resolveCollaborationOriginatingDrawing,
    type ChangeLogEntry,
    type ChangeOp,
    type HistoryAction,
    type HistoryTargetType,
    type UndoScope,
    type UndoSurfaceAffinity,
    type GlyphRename,
    type WorkerReplayTarget
} from './change-log';
import { getRustDocHandle } from './rust-doc-store';
import { cloneJsonValue } from './babelfont-model';

export type CollaborationChangeDescriptor = {
    path: string;
    op: ChangeOp;
    glyphRenames?: GlyphRename[];
    workerReplayTargets?: WorkerReplayTarget[];
    replayOldValue?: unknown;
    replayNewValue?: unknown;
    /** Only between windows of one user (`withFullReplayValues`). */
    itemIds?: (string | null)[];
    /** The same. */
    documentId?: string;
};

export type CollaborationMessageMetadata = {
    editType: 'font' | 'outline';
    editSource?: string | null;
    compileChangeSource?: string | null;
    compileEditType?: string | null;
    changedGlyphNames: string[];
    changedLayerIds: string[];
    workerReplayTargets: WorkerReplayTarget[];
    transactionDurationMs?: number | null;
    historyItemId: string;
    promptGroupId?: string | null;
    historyAction: HistoryAction;
    targetHistoryItemId?: string | null;
    sourceWindowRoleLabel?: string | null;
    historyTargetType?: HistoryTargetType | null;
    historyTargetKey?: string | null;
    historyTargetLabel?: string | null;
    undoScope: UndoScope;
    undoSurfaceAffinity?: UndoSurfaceAffinity | null;
    originatingGlyphName?: string | null;
    originatingLayerId?: string | null;
    /**
     * Set by envelope fitting in place of the glyph lists: every glyph of
     * the document the packet belongs to changed. Receivers re-read each of
     * them and work out replay targets themselves (see the shared
     * metadata-budget module).
     */
    allGlyphsChanged?: true;
};

/**
 * Marks a leading part of a large edit sent as several room transactions.
 * `of` is the transaction key of the edit’s own envelope, which the last part
 * carries unmarked.
 */
export type CloudEnvelopePart = {
    of: string;
    index: number;
    total: number;
};

export interface CollaborationMessageEnvelope {
    schemaVersion: 1;
    transactionId: string;
    localSequence: number;
    roomSequence: number | null;
    baseRevision: string | null;
    changes: CollaborationChangeDescriptor[];
    metadata: CollaborationMessageMetadata;
    source: string;
    label: string | null;
    summary: string;
    windowId: string | null;
    timestamp: number;
    part?: CloudEnvelopePart;
    /**
     * The writer's revision token for the glyph this write changes. The
     * glyph room passes it to font-core's revision feed once it is durable.
     */
    glyphRevision?: string;
    /**
     * How many documents the replayable changes of the whole step are for,
     * if several. Only between windows of one user (`withFullReplayValues`).
     */
    stepDocuments?: number;
}

export type DerivedForwardChange = {
    path: string;
    op: ChangeOp;
    oldValue: unknown;
    newValue: unknown;
    objectType: string;
};

type CreateCollaborationMessageInput = Omit<
    CollaborationMessageEnvelope,
    'schemaVersion'
>;

export function createCollaborationMessageEnvelope(
    input: CreateCollaborationMessageInput
): CollaborationMessageEnvelope {
    return {
        schemaVersion: 1,
        transactionId: input.transactionId,
        localSequence: input.localSequence,
        roomSequence: input.roomSequence,
        baseRevision: input.baseRevision,
        changes: input.changes.map((change) => ({
            ...change,
            workerReplayTargets: change.workerReplayTargets
                ? [...change.workerReplayTargets]
                : undefined
        })),
        metadata: {
            ...input.metadata,
            changedGlyphNames: [...input.metadata.changedGlyphNames],
            changedLayerIds: [...input.metadata.changedLayerIds],
            workerReplayTargets: [...input.metadata.workerReplayTargets]
        },
        source: input.source,
        label: input.label,
        summary: input.summary,
        windowId: input.windowId,
        timestamp: input.timestamp
    };
}

export function createSyntheticFontEnvelope(options: {
    transactionId: string;
    historyItemId: string;
    source: string;
    summary: string;
    windowId: string | null;
}): CollaborationMessageEnvelope {
    return createCollaborationMessageEnvelope({
        transactionId: options.transactionId,
        localSequence: 0,
        roomSequence: null,
        baseRevision: null,
        changes: [],
        metadata: {
            editType: 'font',
            changedGlyphNames: [],
            changedLayerIds: [],
            workerReplayTargets: [],
            historyItemId: options.historyItemId,
            historyAction: 'change',
            undoScope: 'font'
        },
        source: options.source,
        label: null,
        summary: options.summary,
        windowId: options.windowId,
        timestamp: Date.now()
    });
}

export function createLinkedWindowCatchUpEnvelope(
    documentId: string,
    windowId: string | null
): CollaborationMessageEnvelope {
    return createSyntheticFontEnvelope({
        transactionId: `catch-up:${documentId}`,
        historyItemId: `catch-up:${documentId}`,
        source: 'window-sync.catch-up',
        summary: 'Linked-window document catch-up',
        windowId
    });
}

export function isCollaborationMessageEnvelope(
    value: unknown
): value is CollaborationMessageEnvelope {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }

    const candidate = value as Partial<CollaborationMessageEnvelope>;
    return (
        candidate.schemaVersion === 1 &&
        typeof candidate.transactionId === 'string' &&
        typeof candidate.localSequence === 'number' &&
        Array.isArray(candidate.changes) &&
        !!candidate.metadata &&
        typeof candidate.summary === 'string' &&
        typeof candidate.timestamp === 'number'
    );
}

function buildSummaryFromEntries(entries: ChangeLogEntry[]): string {
    const firstEntry = entries[0];
    if (!firstEntry) {
        return 'Edit';
    }

    if (firstEntry.transactionLabel?.trim()) {
        return firstEntry.transactionLabel;
    }

    if (firstEntry.historyAction === 'undo') {
        return 'Undo';
    }

    if (firstEntry.historyAction === 'redo') {
        return 'Redo';
    }

    if (entries.length === 1) {
        const objectInfo = deriveObjectInfoFromPath(firstEntry.path);
        const objectLabel = objectInfo.objectId
            ? `${objectInfo.objectType} ${objectInfo.objectId}`
            : objectInfo.objectType;
        return `${firstEntry.op} ${objectLabel}`;
    }

    return `${entries.length} changes`;
}

/**
 * Collaboration envelopes are room metadata (64 KiB cap), not a JSON
 * snapshot bus. Glyph/drawing apply payloads already travel in the Yjs
 * update; putting them on the envelope makes the room reject the whole
 * live packet (`metadata-limit`), so cloud peers never apply the mutation.
 * Keep only JSON primitives (property edits, labels, revision tokens).
 */
export function collaborationWireReplayValue(value: unknown): unknown {
    if (value == null) {
        return value;
    }
    const valueType = typeof value;
    if (
        valueType === 'string' ||
        valueType === 'number' ||
        valueType === 'boolean'
    ) {
        return value;
    }
    return undefined;
}

/**
 * The cloud wire keeps only string, number and boolean replay values. A linked
 * window shares its main window’s history, so it must get the full values,
 * objects included (a component’s `format_specific`, a drawing snapshot), or
 * it cannot undo or redo the other window’s edit. Fills them in from the
 * change-log entries the envelope was built from, and the ids of the items
 * their paths name by place, and in how many documents the whole step is.
 */
export function withFullReplayValues(
    envelope: CollaborationMessageEnvelope,
    entries: readonly ChangeLogEntry[] | null | undefined,
    stepDocuments?: number
): CollaborationMessageEnvelope {
    if (stepDocuments) envelope = { ...envelope, stepDocuments };
    if (!entries?.length) {
        return envelope;
    }
    const byChange = new Map<string, ChangeLogEntry[]>();
    for (const entry of entries) {
        const key = `${entry.op}\u0000${entry.path}`;
        const queue = byChange.get(key);
        if (queue) {
            queue.push(entry);
        } else {
            byChange.set(key, [entry]);
        }
    }
    let filled = false;
    const changes = envelope.changes.map((change) => {
        const entry = byChange.get(`${change.op}\u0000${change.path}`)?.shift();
        if (!entry) {
            return change;
        }
        const replayOldValue =
            change.replayOldValue !== undefined
                ? change.replayOldValue
                : historyReplayValue(entry, 'undo');
        const replayNewValue =
            change.replayNewValue !== undefined
                ? change.replayNewValue
                : historyReplayValue(entry, 'redo');
        const { itemIds, documentId } = entry;
        if (
            replayOldValue === change.replayOldValue &&
            replayNewValue === change.replayNewValue &&
            (!itemIds || change.itemIds) &&
            (!documentId || change.documentId)
        ) {
            return change;
        }
        filled = true;
        return {
            ...change,
            ...(itemIds ? { itemIds } : {}),
            ...(documentId ? { documentId } : {}),
            replayOldValue:
                getRustDocHandle(replayOldValue) !== null
                    ? cloneValue(replayOldValue)
                    : replayOldValue,
            replayNewValue:
                getRustDocHandle(replayNewValue) !== null
                    ? cloneValue(replayNewValue)
                    : replayNewValue
        };
    });
    return filled ? { ...envelope, changes } : envelope;
}

/** Back to what the cloud wire carries (see `withFullReplayValues`). */
export function toWireReplayValues(
    sent: CollaborationMessageEnvelope
): CollaborationMessageEnvelope {
    const { stepDocuments, ...envelope } = sent;
    let stripped = stepDocuments !== undefined;
    const changes = envelope.changes.map((change) => {
        const replayOldValue = collaborationWireReplayValue(
            change.replayOldValue
        );
        const replayNewValue = collaborationWireReplayValue(
            change.replayNewValue
        );
        if (
            replayOldValue === change.replayOldValue &&
            replayNewValue === change.replayNewValue &&
            !change.itemIds &&
            !change.documentId
        ) {
            return change;
        }
        stripped = true;
        const { itemIds: _itemIds, documentId: _documentId, ...wire } = change;
        return { ...wire, replayOldValue, replayNewValue };
    });
    return stripped ? { ...envelope, changes } : sent;
}

/**
 * Both lists must already be normalized. The envelope builder compares every
 * entry against the commit-wide list, so normalizing here again made a
 * per-glyph add-station commit quadratic in the number of glyphs.
 */
function haveMatchingNormalizedReplayTargets(
    left: WorkerReplayTarget[],
    right: WorkerReplayTarget[]
): boolean {
    if (left.length !== right.length) {
        return false;
    }

    return left.every(
        (target, index) =>
            target.glyphName === right[index]?.glyphName &&
            target.layerId === right[index]?.layerId
    );
}

export function createCollaborationMessageEnvelopeFromChangeLogEntries(
    entries: ChangeLogEntry[],
    options: {
        localSequence: number;
        source: string;
        baseRevision?: string | null;
        windowId?: string | null;
    }
): CollaborationMessageEnvelope {
    if (!entries.length) {
        throw new Error(
            'A collaboration message needs at least one change-log entry'
        );
    }

    const changedGlyphNames = [
        ...new Set(
            entries
                .map((entry) => deriveGlyphNameFromPath(entry.path))
                .filter((glyphName): glyphName is string => !!glyphName)
        )
    ];
    const changedDrawingIds = [
        ...new Set(
            entries
                .map((entry) => deriveDrawingIdFromPath(entry.path))
                .filter((drawingId): drawingId is string => !!drawingId)
        )
    ];
    const workerReplayTargets = normalizeWorkerReplayTargets(
        entries.flatMap((entry) => entry.workerReplayTargets)
    );

    return createCollaborationMessageEnvelope({
        transactionId:
            entries[0].transactionId !== null &&
            entries[0].transactionId !== undefined
                ? String(entries[0].transactionId)
                : `history-${entries[0].historyItemId}`,
        localSequence: options.localSequence,
        roomSequence: null,
        baseRevision: options.baseRevision ?? null,
        changes: entries.map((entry) => {
            const entryReplayTargets = normalizeWorkerReplayTargets(
                entry.workerReplayTargets
            );

            return {
                path: entry.path,
                op: entry.op,
                glyphRenames: entry.glyphRenames.length
                    ? entry.glyphRenames
                    : undefined,
                replayOldValue: collaborationWireReplayValue(
                    entry.replayOldValue
                ),
                replayNewValue: collaborationWireReplayValue(
                    entry.replayNewValue
                ),
                workerReplayTargets: haveMatchingNormalizedReplayTargets(
                    entryReplayTargets,
                    workerReplayTargets
                )
                    ? undefined
                    : entryReplayTargets
            };
        }),
        metadata: {
            editType: workerReplayTargets.length ? 'outline' : 'font',
            editSource: entries[0].editSource ?? null,
            compileChangeSource: entries[0].compileChangeSource ?? null,
            compileEditType: entries[0].compileEditType ?? null,
            changedGlyphNames,
            changedLayerIds: changedDrawingIds,
            workerReplayTargets,
            transactionDurationMs: entries[0].transactionDurationMs,
            historyItemId: entries[0].historyItemId,
            promptGroupId: entries[0].promptGroupId ?? null,
            historyAction: entries[0].historyAction,
            targetHistoryItemId: entries[0].targetHistoryItemId,
            sourceWindowRoleLabel: entries[0].windowRoleLabel,
            historyTargetType: entries[0].historyTargetType,
            historyTargetKey: entries[0].historyTargetKey,
            historyTargetLabel: entries[0].historyTargetLabel,
            undoScope: entries[0].undoScope,
            undoSurfaceAffinity: entries[0].undoSurfaceAffinity ?? null,
            ...(() => {
                const origin = resolveCollaborationOriginatingDrawing(
                    entries[0].undoScope,
                    entries
                );
                return {
                    originatingGlyphName: origin.glyphName,
                    originatingLayerId: origin.layerId
                };
            })()
        },
        source: options.source,
        label: entries[0].transactionLabel,
        summary: entries[0].historySummary ?? buildSummaryFromEntries(entries),
        windowId: options.windowId ?? entries[0].windowId ?? null,
        timestamp: entries[0].timestamp
    });
}

export function resolveNamespacedHistoryItemId(
    id: string,
    senderWindowId: string | null | undefined,
    localWindowId?: string | null
): string {
    const prefix = senderWindowId ?? 'remote';
    if (localWindowId && senderWindowId === localWindowId) {
        return id;
    }
    if (localWindowId) {
        const localPrefix = `${localWindowId}:`;
        if (id.startsWith(localPrefix)) {
            return id.slice(localPrefix.length);
        }
    }
    // Preserve an existing authoring-window prefix (e.g. `L1:history-item-1`
    // relayed from `M` to `L2`) instead of double-prefixing it to `M:L1:...`.
    return id.includes(':') ? id : `${prefix}:${id}`;
}

/**
 * A window’s history for another window to go on with. Each window numbers its
 * own items from 1, so here they carry the window’s id, as in its messages.
 */
export function namespaceHistoryItems(
    entries: readonly ChangeLogEntry[],
    windowId: string
): ChangeLogEntry[] {
    const named = (id: string) => resolveNamespacedHistoryItemId(id, windowId);
    return entries.map((entry) => ({
        ...entry,
        historyItemId: named(entry.historyItemId),
        targetHistoryItemId:
            entry.targetHistoryItemId && named(entry.targetHistoryItemId),
        semanticChangeLogEntries:
            entry.semanticChangeLogEntries &&
            namespaceHistoryItems(entry.semanticChangeLogEntries, windowId)
    }));
}

export function createChangeLogEntriesFromCollaborationMessageEnvelope(
    envelope: CollaborationMessageEnvelope,
    options: {
        windowRoleLabel: string;
        /** The receiving window: ids it named itself come back unprefixed. */
        localWindowId?: string | null;
    }
): ChangeLogEntry[] {
    // The sender prefixed ids from other windows with their window id. An
    // id this window created is its own again, so an undo in main of a
    // linked window's edit targets the item the linked window holds.
    const namespacedHistoryItemId = resolveNamespacedHistoryItemId(
        envelope.metadata.historyItemId,
        envelope.windowId,
        options.localWindowId
    );
    const namespacedTargetHistoryItemId = envelope.metadata.targetHistoryItemId
        ? resolveNamespacedHistoryItemId(
              envelope.metadata.targetHistoryItemId,
              envelope.windowId,
              options.localWindowId
          )
        : null;

    return envelope.changes.map((change) =>
        createLogEntry({
            timestamp: envelope.timestamp,
            windowId: envelope.windowId ?? 'remote',
            windowRoleLabel:
                envelope.metadata.sourceWindowRoleLabel ??
                options.windowRoleLabel,
            transactionDurationMs:
                envelope.metadata.transactionDurationMs ?? null,
            historyItemId: namespacedHistoryItemId,
            promptGroupId: envelope.metadata.promptGroupId ?? null,
            historyAction: envelope.metadata.historyAction,
            targetHistoryItemId: namespacedTargetHistoryItemId,
            transactionLabel: envelope.label,
            transactionId: Number.isFinite(Number(envelope.transactionId))
                ? Number(envelope.transactionId)
                : null,
            op: change.op,
            undoScope: envelope.metadata.undoScope,
            path: change.path,
            itemIds: change.itemIds,
            documentId: change.documentId,
            stepDocuments: envelope.stepDocuments,
            oldValue: undefined,
            newValue: undefined,
            editSource: envelope.metadata.editSource ?? null,
            compileChangeSource: envelope.metadata.compileChangeSource ?? null,
            compileEditType: envelope.metadata.compileEditType ?? null,
            replayOldValue: change.replayOldValue,
            replayNewValue: change.replayNewValue,
            glyphRenames: normalizeGlyphRenames(change.glyphRenames),
            workerReplayTargets: normalizeWorkerReplayTargets(
                change.workerReplayTargets?.length
                    ? change.workerReplayTargets
                    : envelope.metadata.workerReplayTargets
            ),
            historyTargetType: envelope.metadata.historyTargetType ?? null,
            historyTargetKey: envelope.metadata.historyTargetKey ?? null,
            historyTargetLabel: envelope.metadata.historyTargetLabel ?? null,
            undoSurfaceAffinity: envelope.metadata.undoSurfaceAffinity ?? null,
            originatingGlyphName:
                envelope.metadata.originatingGlyphName ?? null,
            originatingLayerId: envelope.metadata.originatingLayerId ?? null
        })
    );
}

export function collaborationMessageKey(
    envelope: CollaborationMessageEnvelope
): string {
    return [
        envelope.windowId ?? '',
        envelope.transactionId,
        String(envelope.timestamp),
        String(envelope.localSequence),
        envelope.metadata.historyAction,
        envelope.metadata.historyItemId
    ].join(':');
}

export function collaborationEnvelopeToLogItem<TDerived = never>(
    message: CollaborationMessageEnvelope,
    options: {
        direction: 'local' | 'remote';
        fallbackWindowRoleLabel: string;
        originatingGlyphName?: string | null;
        originatingLayerId?: string | null;
        updateByteLength?: number;
        updateBase64Preview?: string;
        cloneChanges?: boolean;
        derivedForwardChanges?: TDerived[];
    }
) {
    return {
        id: collaborationMessageKey(message),
        direction: options.direction,
        timestamp: message.timestamp,
        transactionDurationMs: message.metadata.transactionDurationMs ?? null,
        summary: message.summary,
        label: message.label,
        source: message.source,
        editSource: message.metadata.editSource ?? null,
        windowId: message.windowId,
        windowRoleLabel:
            message.metadata.sourceWindowRoleLabel ??
            options.fallbackWindowRoleLabel,
        historyItemId: message.metadata.historyItemId,
        promptGroupId: message.metadata.promptGroupId ?? null,
        historyAction: message.metadata.historyAction,
        targetHistoryItemId: message.metadata.targetHistoryItemId ?? null,
        undoScope: message.metadata.undoScope,
        undoSurfaceAffinity: message.metadata.undoSurfaceAffinity ?? null,
        historyTargetKey: message.metadata.historyTargetKey ?? null,
        historyTargetLabel: message.metadata.historyTargetLabel ?? null,
        originatingGlyphName:
            options.originatingGlyphName !== undefined
                ? options.originatingGlyphName
                : (message.metadata.originatingGlyphName ?? null),
        originatingLayerId:
            options.originatingLayerId !== undefined
                ? options.originatingLayerId
                : (message.metadata.originatingLayerId ?? null),
        updateByteLength: options.updateByteLength ?? 0,
        updateBase64Preview: options.updateBase64Preview ?? '',
        changedGlyphNames: [...message.metadata.changedGlyphNames],
        changedLayerIds: [...message.metadata.changedLayerIds],
        workerReplayTargets: normalizeWorkerReplayTargets(
            message.metadata.workerReplayTargets
        ),
        ...(message.metadata.allGlyphsChanged === true
            ? { allGlyphsChanged: true as const }
            : {}),
        changes: message.changes.map(
            ({ replayOldValue: _old, replayNewValue: _new, ...change }) => ({
                ...change,
                workerReplayTargets:
                    options.cloneChanges && change.workerReplayTargets
                        ? [...change.workerReplayTargets]
                        : change.workerReplayTargets
            })
        ),
        derivedForwardChanges: options.derivedForwardChanges ?? []
    };
}

function cloneValue<T>(value: T): T {
    if (value === undefined) {
        return value;
    }

    return cloneJsonValue(value);
}
