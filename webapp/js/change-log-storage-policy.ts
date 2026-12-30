import {
    compactReplayValueIfLarge,
    glyphRenamesForHistoryAction,
    isCompactReplayJsonValue,
    normalizeChangeLogEntry,
    type ChangeLogEntry,
    type HistoryStackItem
} from './change-log';

export const changeLogEntryApproxBytesCache = new WeakMap<
    ChangeLogEntry,
    number
>();

const HEAVY_APPROX_BYTE_KEYS = [
    'format_specific',
    'layers',
    'shapes',
    'features',
    'kerning',
    'glyphs'
] as const;

function pickStridedIndices(len: number, maxSamples: number): number[] {
    if (len <= maxSamples) {
        const out: number[] = [];
        for (let i = 0; i < len; i += 1) out.push(i);
        return out;
    }
    const indices: number[] = [];
    const last = len - 1;
    const step = last / (maxSamples - 1);
    let prev = -1;
    for (let s = 0; s < maxSamples; s += 1) {
        const idx = s === maxSamples - 1 ? last : Math.floor(s * step);
        if (idx !== prev) {
            indices.push(idx);
            prev = idx;
        }
    }
    return indices;
}

export function estimateValueApproxBytes(
    value: unknown,
    depth = 0,
    budget = { nodes: 256 }
): number {
    if (value === null || value === undefined) return 4;
    const kind = typeof value;
    if (kind === 'boolean') return 4;
    if (kind === 'number') return 8;
    if (kind === 'string') return (value as string).length * 2 + 24;
    if (kind !== 'object') return 8;
    if (value instanceof Uint8Array) return value.byteLength + 48;
    if (value instanceof ArrayBuffer) return value.byteLength + 48;
    if (Array.isArray(value)) {
        const len = value.length;
        if (len === 0) return 64;
        if (depth >= 8 || budget.nodes <= 0) {
            return 64 + len * 64;
        }
        budget.nodes -= 1;
        const sampleIndices = pickStridedIndices(len, 16);
        let sampledBytes = 0;
        let sampledCount = 0;
        for (const idx of sampleIndices) {
            if (sampledCount > 0 && budget.nodes <= 0) break;
            sampledBytes +=
                16 + estimateValueApproxBytes(value[idx], depth + 1, budget);
            sampledCount += 1;
        }
        return 64 + Math.round((sampledBytes / sampledCount) * len);
    }
    const keys = Object.keys(value as Record<string, unknown>);
    const keyCount = keys.length;
    if (keyCount === 0) return 96;
    const record = value as Record<string, unknown>;
    if (depth >= 8 || budget.nodes <= 0) {
        const sampleIndices = pickStridedIndices(keyCount, 32);
        let fallbackBytes = 0;
        for (const idx of sampleIndices) {
            const k = keys[idx];
            const v = record[k];
            if (typeof v === 'string') {
                fallbackBytes += k.length * 2 + 32 + v.length * 2 + 24;
            } else if (v instanceof Uint8Array || v instanceof ArrayBuffer) {
                fallbackBytes += k.length * 2 + 32 + v.byteLength + 48;
            } else {
                fallbackBytes += 96;
            }
        }
        return (
            96 + Math.round((fallbackBytes / sampleIndices.length) * keyCount)
        );
    }
    budget.nodes -= 1;
    const sampledKeySet = new Set<string>();
    const sampleKeys: string[] = [];
    for (const k of HEAVY_APPROX_BYTE_KEYS) {
        if (Object.prototype.hasOwnProperty.call(record, k)) {
            sampledKeySet.add(k);
            sampleKeys.push(k);
        }
    }
    const remainingSlots = Math.max(0, 16 - sampleKeys.length);
    if (remainingSlots > 0) {
        for (const idx of pickStridedIndices(keyCount, 16)) {
            if (sampleKeys.length >= 16) break;
            const k = keys[idx];
            if (!sampledKeySet.has(k)) {
                sampledKeySet.add(k);
                sampleKeys.push(k);
            }
        }
    }
    let sampledBytes = 0;
    let sampledCount = 0;
    for (const k of sampleKeys) {
        if (sampledCount > 0 && budget.nodes <= 0) break;
        const childBudget =
            (k === 'format_specific' || k === 'features' || k === 'layers') &&
            budget.nodes <= 16
                ? { nodes: 64 }
                : budget;
        sampledBytes +=
            k.length * 2 +
            32 +
            estimateValueApproxBytes(record[k], depth + 1, childBudget);
        sampledCount += 1;
    }
    return 96 + Math.round((sampledBytes / sampledCount) * keyCount);
}

export function estimateChangeLogSnapshotBytes(value: unknown): number {
    if (isCompactReplayJsonValue(value)) {
        return value.__cpCompactJson.length * 2 + 128;
    }
    return estimateValueApproxBytes(value);
}

export function getChangeLogEntryApproxBytes(
    entry: ChangeLogEntry,
    isSubEntry: boolean = false
): number {
    const cached = changeLogEntryApproxBytesCache.get(entry);
    if (cached !== undefined) return cached;
    let total =
        (isSubEntry ? 128 : 512) +
        (entry.path?.length ?? 0) * 2 +
        (entry.itemIds?.length ?? 0) * 96 +
        (entry.transactionLabel?.length ?? 0) * 2 +
        (entry.glyphRenames?.length ?? 0) * 128 +
        (entry.workerReplayTargets?.length ?? 0) * 96;
    total += estimateChangeLogSnapshotBytes(entry.oldValue);
    total += estimateChangeLogSnapshotBytes(entry.newValue);
    if (
        entry.replayOldValue !== undefined &&
        entry.replayOldValue !== entry.oldValue
    ) {
        total += estimateChangeLogSnapshotBytes(entry.replayOldValue);
    }
    if (
        entry.replayNewValue !== undefined &&
        entry.replayNewValue !== entry.newValue
    ) {
        total += estimateChangeLogSnapshotBytes(entry.replayNewValue);
    }
    if (entry.semanticChangeLogEntries?.length) {
        for (const sub of entry.semanticChangeLogEntries) {
            total += getChangeLogEntryApproxBytes(sub, true);
        }
    }
    changeLogEntryApproxBytesCache.set(entry, total);
    return total;
}

const MAX_COLLAB_LOG_PREVIEW_STRING_LENGTH = 160;

export function summarizeCollaborationLogValue(value: unknown): unknown {
    if (
        value === undefined ||
        value === null ||
        typeof value === 'boolean' ||
        typeof value === 'number'
    ) {
        return value;
    }
    if (typeof value === 'string') {
        if (value.length <= MAX_COLLAB_LOG_PREVIEW_STRING_LENGTH) return value;
        return `${value.slice(0, MAX_COLLAB_LOG_PREVIEW_STRING_LENGTH)}… (${value.length} chars)`;
    }
    if (Array.isArray(value)) {
        return `[Array(${value.length})]`;
    }
    if (isCompactReplayJsonValue(value)) {
        return `[Compact JSON (${value.__cpCompactJson.length} chars)]`;
    }
    if (typeof value === 'object') {
        const keys = Object.keys(value as Record<string, unknown>);
        if (keys.length === 0) return '{}';
        const previewKeys = keys.slice(0, 4).join(', ');
        const suffix = keys.length > 4 ? ', …' : '';
        return `{Object(${keys.length} keys: ${previewKeys}${suffix})}`;
    }
    return String(value);
}

function compactChangeLogEntrySide(
    origValue: unknown,
    origReplayValue: unknown
): { value: unknown; replayValue: unknown } {
    if (origReplayValue !== undefined) {
        const nextReplay = compactReplayValueIfLarge(
            origReplayValue,
            estimateValueApproxBytes(origReplayValue)
        );
        if (origValue === origReplayValue) {
            return { value: nextReplay, replayValue: nextReplay };
        }
        if (
            origValue !== undefined &&
            origValue !== null &&
            typeof origValue === 'object' &&
            !isCompactReplayJsonValue(origValue) &&
            estimateValueApproxBytes(origValue) >= 256
        ) {
            return {
                value: summarizeCollaborationLogValue(origValue),
                replayValue: nextReplay
            };
        }
        return { value: origValue, replayValue: nextReplay };
    }
    if (origValue !== undefined) {
        return {
            value: compactReplayValueIfLarge(
                origValue,
                estimateValueApproxBytes(origValue)
            ),
            replayValue: origReplayValue
        };
    }
    return { value: origValue, replayValue: origReplayValue };
}

export function compactChangeLogEntryForStorage(
    entry: ChangeLogEntry
): ChangeLogEntry {
    const origReplayOld = entry.replayOldValue;
    const origReplayNew = entry.replayNewValue;
    const origOld = entry.oldValue;
    const origNew = entry.newValue;

    const oldSide = compactChangeLogEntrySide(origOld, origReplayOld);
    const newSide = compactChangeLogEntrySide(origNew, origReplayNew);

    let nextSemantic = entry.semanticChangeLogEntries;
    if (entry.semanticChangeLogEntries?.length) {
        let semanticChanged = false;
        const compacted = entry.semanticChangeLogEntries.map((sub) => {
            const nextSub = compactChangeLogEntryForStorage(sub);
            if (nextSub !== sub) semanticChanged = true;
            return nextSub;
        });
        if (semanticChanged) nextSemantic = compacted;
    }

    if (
        oldSide.replayValue === origReplayOld &&
        newSide.replayValue === origReplayNew &&
        oldSide.value === origOld &&
        newSide.value === origNew &&
        nextSemantic === entry.semanticChangeLogEntries
    ) {
        return entry;
    }
    return {
        ...entry,
        oldValue: oldSide.value,
        newValue: newSide.value,
        replayOldValue: oldSide.replayValue,
        replayNewValue: newSide.replayValue,
        ...(nextSemantic !== entry.semanticChangeLogEntries
            ? { semanticChangeLogEntries: nextSemantic }
            : {})
    };
}

export function cloneChangeLogEntryForHistoryAction(
    entry: ChangeLogEntry,
    historyAction: 'undo' | 'redo',
    targetHistoryItemId: string | null,
    timestamp: number,
    windowId: string,
    windowRoleLabel: string,
    transactionId: number | null = null
): ChangeLogEntry {
    const {
        semanticChangeLogEntries: _semanticChangeLogEntries,
        oldValue: _oldValue,
        newValue: _newValue,
        replayOldValue: _replayOldValue,
        replayNewValue: _replayNewValue,
        ...fields
    } = entry;
    return normalizeChangeLogEntry({
        ...fields,
        oldValue: summarizeCollaborationLogValue(_oldValue),
        newValue: summarizeCollaborationLogValue(_newValue),
        replayOldValue: undefined,
        replayNewValue: undefined,
        timestamp,
        windowId,
        windowRoleLabel,
        historyAction,
        targetHistoryItemId,
        transactionId,
        glyphRenames: glyphRenamesForHistoryAction(
            fields.glyphRenames,
            historyAction
        )
    });
}

export function getSemanticEntriesForHistoryItem(
    item: HistoryStackItem | null | undefined,
    historyAction: 'undo' | 'redo',
    targetHistoryItemId: string | null,
    timestamp: number,
    windowId: string,
    windowRoleLabel: string,
    /** Only what this transaction did to the item is taken back. */
    transactionId: number | null = null
): ChangeLogEntry[] | null {
    const sourceEntries = item?.entries?.length
        ? item.entries[0].semanticChangeLogEntries?.length
            ? item.entries[0].semanticChangeLogEntries
            : item.entries
        : null;
    if (!sourceEntries?.length) return null;
    return sourceEntries.map((itemEntry) =>
        cloneChangeLogEntryForHistoryAction(
            itemEntry,
            historyAction,
            targetHistoryItemId,
            timestamp,
            windowId,
            windowRoleLabel,
            transactionId
        )
    );
}

export function getEffectiveEmissionEntries(
    changeLogEntries: ChangeLogEntry[]
): ChangeLogEntry[] {
    const semanticEntries = changeLogEntries.flatMap(
        (entry) => entry.semanticChangeLogEntries ?? []
    );
    return semanticEntries.length ? semanticEntries : changeLogEntries;
}

export interface ChangeLogTrimLimits {
    maxItems: number;
    maxEntries: number;
    maxBytes: number;
}

/**
 * Compute how many leading entries can be trimmed from `changeLog` while
 * keeping logical `historyItemId` groups intact and never trimming past
 * `lastLocalUpdateLogIndex`.
 */
export function computeChangeLogTrimCutoff(
    changeLog: readonly ChangeLogEntry[],
    changeLogApproxBytes: number,
    lastLocalUpdateLogIndex: number,
    limits: ChangeLogTrimLimits
): number {
    if (
        changeLog.length <= limits.maxItems &&
        changeLogApproxBytes <= limits.maxBytes
    ) {
        return 0;
    }
    let targetTrim = Math.max(0, changeLog.length - limits.maxEntries);
    let itemCount = 0;
    let changeItemCount = 0;
    let retainedBytes = 0;
    let lastItemId: string | null | undefined = undefined;
    let itemCutoff = 0;
    for (let i = changeLog.length - 1; i >= 0; i -= 1) {
        const entry = changeLog[i];
        const id = entry?.historyItemId ?? null;
        const isHistoryControl =
            entry?.historyAction === 'undo' || entry?.historyAction === 'redo';
        if (id === null || id !== lastItemId) {
            itemCount += 1;
            if (!isHistoryControl) {
                changeItemCount += 1;
            }
            lastItemId = id;
            if (itemCount > limits.maxItems) {
                itemCutoff = i + 1;
                break;
            }
        }
        if (entry) {
            retainedBytes += getChangeLogEntryApproxBytes(entry);
            if (retainedBytes > limits.maxBytes && changeItemCount > 1) {
                itemCutoff = i + 1;
                break;
            }
        }
    }
    targetTrim = Math.max(targetTrim, itemCutoff);
    if (targetTrim <= 0) return 0;
    let cut = Math.min(targetTrim, lastLocalUpdateLogIndex);
    if (cut <= 0) return 0;
    const boundaryItemId = changeLog[cut]?.historyItemId;
    if (boundaryItemId) {
        while (cut > 0 && changeLog[cut - 1]?.historyItemId === boundaryItemId)
            cut -= 1;
    }
    return cut > 0 ? cut : 0;
}

export interface CollaboratorPathTouch {
    seq: number;
    path: string;
    segments?: string[];
    isBackground?: boolean;
}

export function shiftCollaboratorTouchesAfterTrim(
    touches: readonly CollaboratorPathTouch[],
    cut: number
): CollaboratorPathTouch[] {
    if (!touches.length || cut <= 0) return [...touches];
    const shifted: CollaboratorPathTouch[] = [];
    for (const touch of touches) {
        const nextSeq = touch.seq - cut;
        if (nextSeq > 0) {
            shifted.push({
                seq: nextSeq,
                path: touch.path,
                segments: touch.segments,
                ...(touch.isBackground ? { isBackground: true } : undefined)
            });
        }
    }
    return shifted;
}

export interface CollaboratorDrawingSetTouch {
    seq: number;
    glyphName: string;
}

export function shiftCollaboratorDrawingSetTouchesAfterTrim(
    touches: readonly CollaboratorDrawingSetTouch[],
    cut: number
): CollaboratorDrawingSetTouch[] {
    if (!touches.length || cut <= 0) return [...touches];
    const shifted: CollaboratorDrawingSetTouch[] = [];
    for (const touch of touches) {
        const nextSeq = touch.seq - cut;
        if (nextSeq > 0) {
            shifted.push({ seq: nextSeq, glyphName: touch.glyphName });
        }
    }
    return shifted;
}

export function shiftDroppedCollaboratorTouchSeqAfterTrim(
    maxSeq: number | null,
    cut: number
): number | null {
    if (maxSeq === null || cut <= 0) return maxSeq;
    const nextSeq = maxSeq - cut;
    return nextSeq > 0 ? nextSeq : null;
}
