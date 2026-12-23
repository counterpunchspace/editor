import { cloneJsonValue, isDeepEqual } from '../babelfont-model';
import type { SyntheticChangeOperation } from '../python-post-execution';
import {
    createRustDocRootView,
    isSandboxWriteGuardActive
} from '../rust-doc-store';
import { isPlainObject } from '../yjs-prelim';
import type { FontDiff } from './font-diff-model';

export interface FontDiffConflict {
    itemId: string;
    path: string;
    reason: string;
    baseValue: unknown;
    liveValue: unknown;
    proposedValue: unknown;
}

export interface FontDiffApplyBridge {
    applySyntheticChangeSet: (
        label: string,
        operations: SyntheticChangeOperation[],
        options?: {
            ignoreRecordingSuppression?: boolean;
            compileChangeSource?: string | null;
            compileEditType?: string | null;
        }
    ) => void;
    beginTransaction?: (
        label?: string,
        editType?: string | null,
        options?: {
            historyItemId?: string | null;
            promptGroupId?: string | null;
            historySummary?: string | null;
            compileChangeSource?: string | null;
            compileEditType?: string | null;
        }
    ) => void;
    endTransaction?: () => { changeLogEntries: unknown[] } | null;
    abortTransaction?: () => void;
    beginRecordingSuppression?: () => () => void;
    setRecordingSuppressed?: (suppressed: boolean) => void;
}

export type ApplyFontDiffResult =
    | {
          applied: true;
          conflicts: FontDiffConflict[];
          historyItemId?: string | null;
      }
    | { applied: false; conflicts: FontDiffConflict[] };

function findKeyedIndex(
    arr: unknown[],
    keyField: 'name' | 'id',
    keyValue: string
): number {
    for (let i = 0; i < arr.length; i += 1) {
        const entry = arr[i];
        if (isPlainObject(entry) && entry[keyField] === keyValue) {
            return i;
        }
    }
    return -1;
}

/**
 * Resolve a synthetic operation path (which keys `glyphs` by name and `layers`
 * by id) against a `RustDoc` root view, returning the current value at that path.
 */
export function readKeyedPathFromRustDoc(
    handle: number,
    path: readonly (string | number)[]
): unknown {
    let cursor: unknown = createRustDocRootView(handle);
    for (let i = 0; i < path.length; i += 1) {
        if (cursor == null || typeof cursor !== 'object') return undefined;
        const seg = path[i]!;
        if (
            i === 1 &&
            path[0] === 'glyphs' &&
            typeof seg === 'string' &&
            Array.isArray(cursor)
        ) {
            const idx = findKeyedIndex(cursor, 'name', seg);
            cursor = idx >= 0 ? cursor[idx] : undefined;
            continue;
        }
        if (
            i === 3 &&
            path[0] === 'glyphs' &&
            path[2] === 'layers' &&
            typeof seg === 'string' &&
            Array.isArray(cursor)
        ) {
            const idx = findKeyedIndex(cursor, 'id', seg);
            cursor = idx >= 0 ? cursor[idx] : undefined;
            continue;
        }
        cursor = (cursor as Record<string | number, unknown>)[seg];
    }
    return cursor;
}

function resolveItemIdForPath(
    path: readonly (string | number)[],
    opIndex: number,
    diff: FontDiff,
    liveHandle: number,
    op?: SyntheticChangeOperation
): string {
    if (path[0] === 'glyphs' && typeof path[1] === 'string') {
        return `glyph:${path[1]}`;
    }
    if (path[0] === 'features') {
        const matchedFeature = diff.features.find((f) =>
            f.operationIndices.includes(opIndex)
        );
        if (matchedFeature) {
            return matchedFeature.id;
        }
        const sectionRaw = path[1];
        const section =
            sectionRaw === 'classes'
                ? 'classes'
                : sectionRaw === 'prefixes'
                  ? 'prefixes'
                  : 'features';
        let tag = path.slice(2).join('.') || section;
        if (section === 'features' && typeof path[2] === 'number') {
            const tuple = Array.isArray(op?.newValue)
                ? op.newValue
                : Array.isArray(op?.oldValue)
                  ? op.oldValue
                  : readKeyedPathFromRustDoc(liveHandle, [
                        'features',
                        'features',
                        path[2]
                    ]);
            if (Array.isArray(tuple) && typeof tuple[0] === 'string') {
                tag = tuple[0];
            }
        }
        return `feat:${section}:${tag}:${opIndex}`;
    }
    if (path[0] === 'first_kern_groups' || path[0] === 'second_kern_groups') {
        return `kern-group:${String(path[0])}:${String(path[1] ?? '')}`;
    }
    if (
        path[0] === 'masters' &&
        (path[2] === 'kerning' || path[2] === 'kerning_rtl') &&
        path[3] != null
    ) {
        const direction = path[2] === 'kerning_rtl' ? 'rtl' : 'ltr';
        const key = String(path[3]);
        const stationIdRaw =
            typeof path[1] === 'number'
                ? readKeyedPathFromRustDoc(liveHandle, [
                      'masters',
                      path[1],
                      'id'
                  ])
                : path[1];
        const stationId =
            typeof stationIdRaw === 'string' && stationIdRaw
                ? stationIdRaw
                : String(path[1] ?? '');
        return `kern:${stationId}:${direction}:${key}`;
    }
    return `info:${path.map(String).join('.')}`;
}

/**
 * 3-way conflict check comparing each operation's base `oldValue` and proposed
 * `newValue` against the current value in `liveHandle`.
 */
export function detectFontDiffConflicts(
    diff: FontDiff,
    liveHandle: number
): FontDiffConflict[] {
    if (diff.isEmpty) return [];
    const conflicts: FontDiffConflict[] = [];
    for (let opIndex = 0; opIndex < diff.operations.length; opIndex += 1) {
        const op = diff.operations[opIndex]!;
        const liveValue = readKeyedPathFromRustDoc(liveHandle, op.path);
        const pathStr = op.path.map(String).join('.');
        const itemId = resolveItemIdForPath(
            op.path,
            opIndex,
            diff,
            liveHandle,
            op
        );

        if (op.op === 'add') {
            if (
                liveValue !== undefined &&
                !isDeepEqual(liveValue, op.newValue)
            ) {
                conflicts.push({
                    itemId,
                    path: pathStr,
                    reason: 'Added concurrently in the live font with a different value.',
                    baseValue: undefined,
                    liveValue: cloneJsonValue(liveValue),
                    proposedValue: cloneJsonValue(op.newValue)
                });
            }
            continue;
        }

        if (op.op === 'remove') {
            if (
                liveValue !== undefined &&
                !isDeepEqual(liveValue, op.oldValue)
            ) {
                conflicts.push({
                    itemId,
                    path: pathStr,
                    reason: 'Modified in the live font since the staged copy was created.',
                    baseValue: cloneJsonValue(op.oldValue),
                    liveValue: cloneJsonValue(liveValue),
                    proposedValue: undefined
                });
            }
            continue;
        }

        // op.op === 'set'
        if (
            !isDeepEqual(liveValue, op.oldValue) &&
            !isDeepEqual(liveValue, op.newValue)
        ) {
            if (op.path[0] === 'masters' && op.path.length === 1) {
                const pairItems = diff.kerning.filter(
                    (k) =>
                        k.entryType === 'pair' &&
                        k.stationId !== null &&
                        k.direction !== null &&
                        k.operationIndices.includes(opIndex)
                );
                if (pairItems.length > 0 && Array.isArray(liveValue)) {
                    const liveByStationId = new Map<
                        string,
                        Record<string, unknown>
                    >();
                    for (const m of liveValue) {
                        if (isPlainObject(m) && typeof m.id === 'string') {
                            liveByStationId.set(m.id, m);
                        }
                    }
                    let emittedPairConflict = false;
                    for (const k of pairItems) {
                        const prefix = `kern:${k.stationId}:${k.direction}:`;
                        const key = k.id.startsWith(prefix)
                            ? k.id.slice(prefix.length)
                            : `${k.left}:${k.right}`;
                        const liveMaster = liveByStationId.get(k.stationId!);
                        const kernField =
                            k.direction === 'rtl' ? 'kerning_rtl' : 'kerning';
                        const liveMap =
                            liveMaster && isPlainObject(liveMaster[kernField])
                                ? (liveMaster[kernField] as Record<
                                      string,
                                      unknown
                                  >)
                                : {};
                        const livePairVal = liveMap[key] ?? null;
                        if (
                            !isDeepEqual(livePairVal, k.beforeValue) &&
                            !isDeepEqual(livePairVal, k.afterValue)
                        ) {
                            emittedPairConflict = true;
                            conflicts.push({
                                itemId: k.id,
                                path: `masters.${k.stationId}.${kernField}.${key}`,
                                reason: 'Modified in the live font since the staged copy was created.',
                                baseValue: cloneJsonValue(k.beforeValue),
                                liveValue: cloneJsonValue(livePairVal),
                                proposedValue: cloneJsonValue(k.afterValue)
                            });
                        }
                    }
                    const hasStationInfoDiff = diff.fontInfo.some((info) =>
                        info.operationIndices.includes(opIndex)
                    );
                    if (emittedPairConflict && !hasStationInfoDiff) {
                        continue;
                    }
                }
            }
            conflicts.push({
                itemId,
                path: pathStr,
                reason: 'Modified in the live font since the staged copy was created.',
                baseValue: cloneJsonValue(op.oldValue),
                liveValue: cloneJsonValue(liveValue),
                proposedValue: cloneJsonValue(op.newValue)
            });
        }
    }
    return conflicts;
}

/**
 * Replay `SyntheticChangeOperation[]` directly onto a mutable sandbox `RustDoc`
 * handle (used when waking and rebasing a hibernated `StagedFontWorkspace`).
 */
export function applyOperationsToRustDocHandle(
    targetHandle: number,
    operations: readonly SyntheticChangeOperation[]
): void {
    const root = createRustDocRootView(targetHandle) as Record<string, unknown>;

    for (const op of operations) {
        const path = op.path;
        if (path.length === 0) continue;

        // Special case: top-level glyph add/remove/replace keyed by glyph name.
        if (
            path[0] === 'glyphs' &&
            path.length === 2 &&
            typeof path[1] === 'string'
        ) {
            const glyphs = root.glyphs;
            if (!Array.isArray(glyphs)) continue;
            const idx = findKeyedIndex(glyphs, 'name', path[1]);
            if (op.op === 'remove') {
                if (idx >= 0) glyphs.splice(idx, 1);
            } else if (op.op === 'add') {
                if (idx >= 0) {
                    glyphs[idx] = cloneJsonValue(op.newValue);
                } else {
                    glyphs.push(cloneJsonValue(op.newValue));
                }
            } else if (idx >= 0) {
                glyphs[idx] = cloneJsonValue(op.newValue);
            }
            continue;
        }

        // Special case: glyph drawing add/remove/replace keyed by layer id.
        if (
            path[0] === 'glyphs' &&
            path.length === 4 &&
            typeof path[1] === 'string' &&
            path[2] === 'layers' &&
            typeof path[3] === 'string'
        ) {
            const glyphs = root.glyphs;
            if (!Array.isArray(glyphs)) continue;
            const gIdx = findKeyedIndex(glyphs, 'name', path[1]);
            if (gIdx < 0) continue;
            const glyph = glyphs[gIdx];
            if (!isPlainObject(glyph) || !Array.isArray(glyph.layers)) continue;
            const layers = glyph.layers;
            const lIdx = findKeyedIndex(layers, 'id', path[3]);
            if (op.op === 'remove') {
                if (lIdx >= 0) layers.splice(lIdx, 1);
            } else if (op.op === 'add') {
                if (lIdx >= 0) {
                    layers[lIdx] = cloneJsonValue(op.newValue);
                } else {
                    layers.push(cloneJsonValue(op.newValue));
                }
            } else if (lIdx >= 0) {
                layers[lIdx] = cloneJsonValue(op.newValue);
            }
            continue;
        }

        // General keyed path walk to parent container.
        let cursor: unknown = root;
        let valid = true;
        for (let i = 0; i < path.length - 1; i += 1) {
            if (cursor == null || typeof cursor !== 'object') {
                valid = false;
                break;
            }
            const seg = path[i]!;
            if (
                i === 1 &&
                path[0] === 'glyphs' &&
                typeof seg === 'string' &&
                Array.isArray(cursor)
            ) {
                const idx = findKeyedIndex(cursor, 'name', seg);
                if (idx < 0) {
                    valid = false;
                    break;
                }
                cursor = cursor[idx];
                continue;
            }
            if (
                i === 3 &&
                path[0] === 'glyphs' &&
                path[2] === 'layers' &&
                typeof seg === 'string' &&
                Array.isArray(cursor)
            ) {
                const idx = findKeyedIndex(cursor, 'id', seg);
                if (idx < 0) {
                    valid = false;
                    break;
                }
                cursor = cursor[idx];
                continue;
            }
            const container = cursor as Record<string | number, unknown>;
            if (container[seg] === undefined && op.op !== 'remove') {
                const nextSeg = path[i + 1];
                container[seg] = typeof nextSeg === 'number' ? [] : {};
            }
            cursor = container[seg];
        }
        if (!valid || cursor == null || typeof cursor !== 'object') continue;

        const lastSeg = path[path.length - 1]!;
        const parent = cursor as Record<string | number, unknown>;
        if (op.op === 'remove') {
            if (Array.isArray(parent) && typeof lastSeg === 'number') {
                parent.splice(lastSeg, 1);
            } else {
                delete parent[lastSeg];
            }
        } else {
            parent[lastSeg] = cloneJsonValue(op.newValue);
        }
    }
}

function invertOperationsForRollback(
    operations: readonly SyntheticChangeOperation[]
): SyntheticChangeOperation[] {
    const inverted: SyntheticChangeOperation[] = [];
    for (let i = operations.length - 1; i >= 0; i -= 1) {
        const op = operations[i]!;
        if (op.op === 'add') {
            inverted.push({
                op: 'remove',
                path: op.path,
                oldValue: op.newValue,
                newValue: undefined
            });
        } else if (op.op === 'remove') {
            inverted.push({
                op: 'add',
                path: op.path,
                oldValue: undefined,
                newValue: op.oldValue
            });
        } else {
            inverted.push({
                op: 'set',
                path: op.path,
                oldValue: op.newValue,
                newValue: op.oldValue
            });
        }
    }
    return inverted;
}

/**
 * Module-private helper (never exposed on `window` or as an assistant tool)
 * that applies a `FontDiff` to the live font as one undoable transaction.
 */
export function applyFontDiffToLiveFont(
    diff: FontDiff,
    options: {
        label: string;
        liveHandle: number;
        bridge: FontDiffApplyBridge;
        allowOverwriteConflicts?: boolean;
        compileChangeSource?: string | null;
    }
): ApplyFontDiffResult {
    if (isSandboxWriteGuardActive()) {
        throw new Error(
            'Cannot apply staged changes while the sandbox write guard is active.'
        );
    }
    if (diff.isEmpty) {
        return { applied: true, conflicts: [], historyItemId: null };
    }
    const conflicts = detectFontDiffConflicts(diff, options.liveHandle);
    if (conflicts.length > 0 && !options.allowOverwriteConflicts) {
        return { applied: false, conflicts };
    }

    const compileChangeSource = options.compileChangeSource ?? 'assistant';
    const releaseSuppression =
        typeof options.bridge.beginRecordingSuppression === 'function'
            ? options.bridge.beginRecordingSuppression()
            : typeof options.bridge.setRecordingSuppressed === 'function'
              ? (() => {
                    options.bridge.setRecordingSuppressed!(true);
                    return () => options.bridge.setRecordingSuppressed!(false);
                })()
              : null;

    const startedTxn = typeof options.bridge.beginTransaction === 'function';
    if (startedTxn) {
        options.bridge.beginTransaction!(options.label, null, {
            historySummary: options.label,
            compileChangeSource,
            compileEditType: null
        });
    }
    let mutatedLiveHandle = false;
    let historyItemId: string | null = null;
    try {
        // Apply mutations to the live RustDoc first (mirroring live Python
        // execution) before recording the synthetic Yjs + undo transaction.
        applyOperationsToRustDocHandle(options.liveHandle, diff.operations);
        mutatedLiveHandle = true;
        const stampedOperations = diff.operations.map((op) => ({
            ...op,
            editSource: op.editSource ?? compileChangeSource
        }));
        options.bridge.applySyntheticChangeSet(
            options.label,
            stampedOperations,
            {
                ignoreRecordingSuppression: true,
                compileChangeSource,
                compileEditType: null
            }
        );
        if (startedTxn && typeof options.bridge.endTransaction === 'function') {
            const txnResult = options.bridge.endTransaction();
            const firstEntry = txnResult?.changeLogEntries?.[0] as
                { historyItemId?: unknown } | undefined;
            if (typeof firstEntry?.historyItemId === 'string') {
                historyItemId = firstEntry.historyItemId;
            }
        }
    } catch (err) {
        if (mutatedLiveHandle) {
            try {
                applyOperationsToRustDocHandle(
                    options.liveHandle,
                    invertOperationsForRollback(diff.operations)
                );
            } catch {
                // Best-effort rollback of liveHandle
            }
        }
        if (
            startedTxn &&
            typeof options.bridge.abortTransaction === 'function'
        ) {
            options.bridge.abortTransaction();
        }
        throw err;
    } finally {
        releaseSuppression?.();
    }
    return { applied: true, conflicts, historyItemId };
}
