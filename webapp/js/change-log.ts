/**
 * Change Log — Metadata for undo history entries.
 *
 * Each entry records a single property change (or an add/remove operation)
 * with enough context for the history UI to display, filter, and
 * selectively revert changes.
 */

import {
    CORE_CODEPOINT_INDEX_KEY,
    CORE_GLYPH_CATALOG_KEY
} from './filesystem-plugins/cloud-glyph-catalog';

/** Object types that can appear in change log entries */
export type ChangeObjectType =
    | 'font'
    | 'glyph'
    | 'layer'
    | 'path'
    | 'node'
    | 'component'
    | 'anchor'
    | 'guide'
    | 'axis'
    | 'master'
    | 'instance'
    | 'shape'
    | 'feature'
    | 'class'
    | 'prefix';

export type HistoryTargetType = 'feature' | 'class' | 'prefix';

export type WorkerReplayTarget = {
    glyphName: string;
    layerId: string;
};

/** An atomic glyph-map key rename for worker cache maintenance. */
export type GlyphRename = {
    oldName: string;
    newName: string;
};

/** Operation type */
export type ChangeOp = 'set' | 'add' | 'remove';

/** Logical history action type */
export type HistoryAction = 'change' | 'undo' | 'redo';

/** Undo scope for a logical history item */
export type UndoScope = 'font' | 'glyph' | 'layer';

/** Focused editing surface that owns a Cmd+Z stack */
export type HistoryUndoSurface =
    'canvas' | 'overview' | 'font' | 'feature' | 'automation';

/**
 * Surfaces that may own font-scoped edits made outside Font Info
 * (e.g. text-mode kerning on the Editing View).
 */
export type UndoSurfaceAffinity = 'canvas' | 'overview';

/** Edit sources stamped on Python / Assistant font mutations */
export const AUTOMATION_EDIT_SOURCES = new Set(['python', 'assistant']);

/**
 * Compile sources emitted for system/housekeeping updates (collaborator
 * cascade settlement, room layout, font-deps, catalog projection, editor tabs)
 * that are never committed to the sender’s undo log and must never enter a
 * linked window’s `_changeLog` either.
 */
export const NON_UNDO_COMPILE_CHANGE_SOURCES = new Set<string>([
    'remote-cascade-preview',
    'cloud-room-layout',
    'cloud-font-deps',
    'cloud-catalog',
    'editor-tabs',
    'editor-tabs-passive'
]);

/**
 * True when a history item was produced by Scripts, Konsole, or Assistant
 * Python execution (including assistant prompt-grouped packets).
 */
export function isAutomationSourcedHistoryItem(item: {
    transactionLabel: string | null;
    entries: Array<{
        editSource?: string | null;
        compileChangeSource?: string | null;
        promptGroupId?: string | null;
        transactionLabel?: string | null;
    }>;
}): boolean {
    return (
        item.transactionLabel === 'Python script' ||
        item.entries.some(
            (entry) =>
                Boolean(entry.promptGroupId) ||
                entry.transactionLabel === 'Python script' ||
                isAutomationEditSource(
                    entry.editSource,
                    entry.compileChangeSource
                )
        )
    );
}

function isAutomationEditSource(
    editSource?: string | null,
    compileChangeSource?: string | null
): boolean {
    const source = editSource ?? compileChangeSource ?? null;
    return !!source && AUTOMATION_EDIT_SOURCES.has(source);
}

/**
 * True when a path targets a station's kerning or RTL kerning map.
 * Uses `getPathSegments` so station IDs containing dots survive.
 */
export function isStationKerningPath(path: string): boolean {
    if (!path) {
        return false;
    }
    const segments = getPathSegments(path);
    for (let i = 0; i + 2 < segments.length; i += 1) {
        if (
            segments[i] === 'masters' &&
            (segments[i + 2] === 'kerning' || segments[i + 2] === 'kerning_rtl')
        ) {
            return true;
        }
    }
    return false;
}

/** True when a path targets `first_kern_groups` or `second_kern_groups`. */
export function isKerningGroupPath(path: string): boolean {
    if (!path) {
        return false;
    }
    const root = getPathSegments(path)[0];
    return root === 'first_kern_groups' || root === 'second_kern_groups';
}

/**
 * True when a path targets glyph- or drawing-level sidebearing metrics-key
 * metadata (`metric_left`, `metric_right`, `Glyphs.metricLeft`, `Glyphs.metricRight`).
 */
export function isSidebearingKeyMetadataPath(path: string): boolean {
    if (!path) {
        return false;
    }
    const segments = getPathSegments(path);
    const fsIndex = segments.indexOf('format_specific');
    if (fsIndex < 0 || fsIndex + 1 >= segments.length) {
        return false;
    }
    const key = segments.slice(fsIndex + 1).join('.');
    return (
        key === 'metric_left' ||
        key === 'metric_right' ||
        key === 'com.schriftgestalt.Glyphs.metricLeft' ||
        key === 'com.schriftgestalt.Glyphs.metricRight'
    );
}

/**
 * Font-root paths that the Editing View commonly writes (kerning / kern groups).
 * Used as a headless fallback when no focused undo surface is available.
 */
export function isEditorOwnedFontPath(path: string): boolean {
    if (!path) {
        return false;
    }
    return isKerningGroupPath(path) || isStationKerningPath(path);
}

/**
 * Which non-Font undo surface should own this font-scoped (or mixed) edit.
 * Automation and feature targets stay on their dedicated surfaces, unless the
 * feature code was changed by an edit on the canvas (`explicit: 'canvas'`).
 */
export function resolveUndoSurfaceAffinity(options: {
    explicit?: UndoSurfaceAffinity | null;
    contextSurface?: HistoryUndoSurface | null;
    editSource?: string | null;
    compileChangeSource?: string | null;
    historyTargetKey?: string | null;
    transactionLabel?: string | null;
    paths?: string[];
}): UndoSurfaceAffinity | null {
    if (options.historyTargetKey && options.explicit !== 'canvas') {
        return null;
    }
    if (
        options.transactionLabel === 'Python script' ||
        options.compileChangeSource === 'station-topology' ||
        isAutomationEditSource(options.editSource, options.compileChangeSource)
    ) {
        return null;
    }
    if (options.explicit === 'canvas' || options.explicit === 'overview') {
        return options.explicit;
    }
    if (
        options.contextSurface === 'canvas' ||
        options.contextSurface === 'overview'
    ) {
        return options.contextSurface;
    }
    // Font / feature / automation context: keep affinity unset so those
    // surfaces own the item via their normal matchers.
    if (options.contextSurface) {
        return null;
    }
    const paths = options.paths ?? [];
    if (
        paths.length > 0 &&
        paths.every((path) => isEditorOwnedFontPath(path))
    ) {
        return 'canvas';
    }
    return null;
}

export function deriveOriginatingDrawingFromPaths(paths: string[]): {
    glyphName: string | null;
    layerId: string | null;
} {
    for (const path of paths) {
        const glyphName = deriveGlyphNameFromPath(path);
        const drawingId = deriveDrawingIdFromPath(path);
        if (glyphName && drawingId) {
            return { glyphName, layerId: drawingId };
        }
    }
    return { glyphName: null, layerId: null };
}

function operationPathTouchesDrawing(
    path: (string | number)[] | undefined
): boolean {
    return !!path && !!deriveDrawingId(path);
}

/**
 * Transaction undo origin: the drawing the user edited, not each written
 * cascade/replay target. Canvas context wins for drawing-touching commits so
 * dependent snapshots cannot claim ownership. Font-root canvas edits (kerning)
 * leave origin unset.
 */
export function resolveCommitOriginatingDrawing(options: {
    contextSurface?: HistoryUndoSurface | null;
    contextGlyphName?: string | null;
    contextDrawingId?: string | null;
    operations: Array<{
        originatingGlyphName?: string | null;
        originatingLayerId?: string | null;
        path?: (string | number)[];
        applyPath?: (string | number)[];
    }>;
}): { glyphName: string | null; layerId: string | null } {
    const operations = options.operations ?? [];
    const touchesDrawing = operations.some(
        (operation) =>
            operationPathTouchesDrawing(operation.applyPath) ||
            operationPathTouchesDrawing(operation.path)
    );

    if (
        options.contextSurface === 'canvas' &&
        options.contextGlyphName &&
        options.contextDrawingId &&
        touchesDrawing
    ) {
        return {
            glyphName: options.contextGlyphName,
            layerId: options.contextDrawingId
        };
    }

    for (const operation of operations) {
        if (operation.originatingGlyphName && operation.originatingLayerId) {
            return {
                glyphName: operation.originatingGlyphName,
                layerId: operation.originatingLayerId
            };
        }
    }

    return deriveOriginatingDrawingFromPaths(
        operations.map((operation) => {
            const path = operation.applyPath ?? operation.path ?? [];
            return joinPathWithGlyphSeparator(path);
        })
    );
}

/**
 * Originating drawing for collaboration / history display metadata.
 *
 * Only drawing-scoped edits invent an origin from paths. Font- and glyph-scoped
 * packets often include many drawing paths as structural payloads (add/remove
 * station, glyph paste cascades); those must not become a fake drawing origin.
 */
export function resolveCollaborationOriginatingDrawing(
    undoScope: UndoScope,
    entries: Array<{
        path: string;
        originatingGlyphName?: string | null;
        originatingLayerId?: string | null;
    }>
): { glyphName: string | null; layerId: string | null } {
    for (const entry of entries) {
        if (entry.originatingGlyphName && entry.originatingLayerId) {
            return {
                glyphName: entry.originatingGlyphName,
                layerId: entry.originatingLayerId
            };
        }
    }

    if (undoScope !== 'layer') {
        return { glyphName: null, layerId: null };
    }

    return deriveOriginatingDrawingFromPaths(
        entries.map((entry) => entry.path)
    );
}

function collectTouchedDrawingIdsForGlyph(
    paths: string[],
    glyphName: string
): Set<string> {
    const drawingIds = new Set<string>();
    for (const path of paths) {
        if (deriveGlyphNameFromPath(path) !== glyphName) {
            continue;
        }
        const drawingId = deriveDrawingIdFromPath(path);
        if (drawingId) {
            drawingIds.add(drawingId);
        }
    }
    return drawingIds;
}

/**
 * History row origin subtitle: which undo surface owns this edit.
 * Prefers stamped undoScope over path-inferred drawing identity.
 */
export function formatHistoryOriginLabel(options: {
    undoScope: UndoScope;
    undoSurfaceAffinity?: UndoSurfaceAffinity | null;
    historyTargetKey?: string | null;
    historyTargetLabel?: string | null;
    originatingGlyphName?: string | null;
    originatingLayerId?: string | null;
    changePaths?: string[];
    resolveDrawingStationDisplayName?: (
        glyphName: string,
        drawingOrStationId: string
    ) => string;
}): string {
    if (options.historyTargetKey || options.historyTargetLabel) {
        return `Feature · ${options.historyTargetLabel || options.historyTargetKey}`;
    }
    if (options.undoSurfaceAffinity === 'canvas') {
        return formatDrawingHistoryOriginLabel(options) ?? 'Editing View';
    }
    if (options.undoSurfaceAffinity === 'overview') {
        return 'Overview';
    }
    if (options.undoScope === 'font') {
        return 'Font';
    }
    return (
        formatDrawingHistoryOriginLabel(options) ??
        (options.undoScope === 'glyph' ? 'Overview' : 'Font')
    );
}

function formatDrawingHistoryOriginLabel(options: {
    originatingGlyphName?: string | null;
    originatingLayerId?: string | null;
    changePaths?: string[];
    resolveDrawingStationDisplayName?: (
        glyphName: string,
        drawingOrStationId: string
    ) => string;
}): string | null {
    const pathOrigin = deriveOriginatingDrawingFromPaths(
        options.changePaths ?? []
    );
    const originatingGlyph =
        options.originatingGlyphName ?? pathOrigin.glyphName;
    const originatingDrawing = options.originatingLayerId ?? pathOrigin.layerId;

    if (!originatingGlyph || !originatingDrawing) {
        return null;
    }

    const touchedDrawingIds = collectTouchedDrawingIdsForGlyph(
        options.changePaths ?? [],
        originatingGlyph
    );
    if (touchedDrawingIds.size > 1) {
        return `Drawing · ${originatingGlyph}`;
    }

    const drawingLabel = options.resolveDrawingStationDisplayName
        ? options.resolveDrawingStationDisplayName(
              originatingGlyph,
              originatingDrawing
          )
        : originatingDrawing;
    return `Drawing · ${originatingGlyph} / ${drawingLabel}`;
}

export function normalizeGlyphRenames(
    renames: Iterable<GlyphRename | null | undefined> | null | undefined
): GlyphRename[] {
    if (!renames) return [];

    const normalized = new Map<string, GlyphRename>();
    for (const rename of renames) {
        if (
            !rename?.oldName ||
            !rename.newName ||
            rename.oldName === rename.newName
        ) {
            continue;
        }
        normalized.set(rename.oldName, {
            oldName: rename.oldName,
            newName: rename.newName
        });
    }
    return [...normalized.values()];
}

/**
 * Adapt stored forward renames for undo/redo worker metadata.
 * Undo inverts identity so apply_yjs_update resolves post-undo Y.Doc snapshots.
 */
export function glyphRenamesForHistoryAction(
    renames: Iterable<GlyphRename | null | undefined> | null | undefined,
    historyAction: HistoryAction
): GlyphRename[] {
    const normalized = normalizeGlyphRenames(renames);
    if (historyAction !== 'undo') {
        return normalized;
    }
    return normalizeGlyphRenames(
        normalized.map(({ oldName, newName }) => ({
            oldName: newName,
            newName: oldName
        }))
    );
}
export function getDrawingTouchKey(
    glyphName: string | null,
    drawingId: string | null
): string | null {
    if (!glyphName || !drawingId) {
        return null;
    }
    return `${glyphName}@@${drawingId}`;
}

export function normalizeWorkerReplayTargets(
    targets: Iterable<WorkerReplayTarget | null | undefined> | null | undefined
): WorkerReplayTarget[] {
    if (!targets) {
        return [];
    }

    const normalizedTargets = new Map<string, WorkerReplayTarget>();
    for (const target of targets) {
        if (!target?.glyphName || !target?.layerId) {
            continue;
        }

        normalizedTargets.set(
            getDrawingTouchKey(target.glyphName, target.layerId)!,
            {
                glyphName: target.glyphName,
                layerId: target.layerId
            }
        );
    }

    return [...normalizedTargets.values()];
}

/**
 * A single entry in the change log.
 */
export interface ChangeLogEntry {
    /** Unique ID for this entry (monotonically increasing) */
    id: number;
    /** Unix timestamp (ms) */
    timestamp: number;
    /** Elapsed wall-clock time for the logical transaction, if measured */
    transactionDurationMs: number | null;
    /** Opaque source window instance identifier */
    windowId: string;
    /** Human-readable source window label */
    windowRoleLabel: string;
    /** Logical history stack item identifier */
    historyItemId: string;
    /** Whether this row is a change or an undo/redo control action */
    historyAction: HistoryAction;
    /** Linked logical history item affected by undo/redo, if known */
    targetHistoryItemId: string | null;
    /** Transaction label, if this change is part of a batch */
    transactionLabel: string | null;
    /** Transaction ID, shared by all entries in the same batch */
    transactionId: number | null;
    /** Operation type */
    op: ChangeOp;
    /** Effective undo scope for this entry */
    undoScope: UndoScope;
    /**
     * Non-Font undo surface that owns this edit when scope alone is wrong
     * (e.g. text-mode kerning → Editing View / canvas).
     */
    undoSurfaceAffinity: UndoSurfaceAffinity | null;
    /** Full dot-delimited path: "glyphs.A.layers.uuid-1.shapes.0.nodes.2.x" */
    path: string;
    /**
     * The stored id at each place `path` names in a list, in order, as the
     * window that made the edit had it (see history-items.ts). Undo and redo
     * go by these. Not part of the cloud’s protocol.
     */
    itemIds?: (string | null)[];
    /**
     * The document of the glyph `path` names, as names change and are used
     * again. Not part of the cloud’s protocol.
     */
    documentId?: string;
    /**
     * How many documents the entries of a sent step are for, if several: each
     * part comes in its own packet. Not part of the cloud’s protocol.
     */
    stepDocuments?: number;
    /**
     * Set by main on another window’s edit that met a collaborator’s: the
     * collaborator’s value stands ('lost'), or the entry’s values can’t be
     * told ('unknown'). An item with an unknown entry is never undone or
     * redone; one with lost ones only changed nothing, and undo and redo
     * pass it by. Not part of the cloud’s protocol.
     */
    replayLimit?: 'lost' | 'unknown';
    /** Value before the change (undefined for "add" ops) */
    oldValue: unknown;
    /** Value after the change (undefined for "remove" ops) */
    newValue: unknown;
    /** Optional replay payload before the change, when labels differ from replay data */
    replayOldValue?: unknown;
    /** Optional replay payload after the change, when labels differ from replay data */
    replayNewValue?: unknown;
    /** Exact producer-side edit source stamped onto the committed packet */
    editSource?: string | null;
    /** Exact compile source stamped onto the committed packet by the producer */
    compileChangeSource?: string | null;
    /** Compile edit type stamped onto the committed packet by the producer */
    compileEditType?: string | null;
    /** Concise assistant-provided description of a grouped prompt. */
    historySummary?: string | null;
    /** Presentation-only key that groups assistant prompt commits in history UI. */
    promptGroupId?: string | null;
    /** Optional features-editor target type for scoped history */
    historyTargetType: HistoryTargetType | null;
    /** Optional stable-enough features-editor target key */
    historyTargetKey: string | null;
    /** Human-readable target label */
    historyTargetLabel: string | null;
    /** Explicit canvas origin for the forward edit, when path alone is ambiguous */
    originatingGlyphName: string | null;
    originatingLayerId: string | null;
    /** Which screen side stayed visually anchored for this edit */
    visualAnchorSide?: 'left' | 'right' | null;
    /** Exact worker cache drawing targets needed to replay this edit incrementally */
    workerReplayTargets: WorkerReplayTarget[];
    /** Glyph-map key moves that must preserve cache ordering without a Y.Doc dump. */
    glyphRenames: GlyphRename[];
    /** Original semantic entries represented by an undo/redo control row. */
    semanticChangeLogEntries?: ChangeLogEntry[];
}

type ChangeLogCoreFields = Pick<
    ChangeLogEntry,
    | 'timestamp'
    | 'windowId'
    | 'transactionLabel'
    | 'transactionId'
    | 'op'
    | 'path'
    | 'oldValue'
    | 'newValue'
>;

type ChangeLogOptionalFields = Partial<
    Omit<
        ChangeLogEntry,
        | keyof ChangeLogCoreFields
        | 'id'
        | 'windowRoleLabel'
        | 'historyItemId'
        | 'historyAction'
        | 'undoScope'
        | 'workerReplayTargets'
        | 'glyphRenames'
        | 'semanticChangeLogEntries'
    >
> & {
    undoScope?: UndoScope | null;
    workerReplayTargets?: WorkerReplayTarget[] | null;
    glyphRenames?: GlyphRename[] | null;
};

type ChangeLogDerivedInputFields = {
    glyphName?: string | null;
    layerId?: string | null;
    objectType?: ChangeObjectType | null;
    objectId?: string | null;
    property?: string | null;
    touchedPaths?: string[] | null;
    touchedGlyphNames?: string[] | null;
    touchedDrawingKeys?: string[] | null;
};

let _nextId = 1;

function buildChangeLogEntry(
    fields: ChangeLogCoreFields &
        Pick<
            ChangeLogEntry,
            | 'id'
            | 'windowRoleLabel'
            | 'historyItemId'
            | 'historyAction'
            | 'undoSurfaceAffinity'
        > &
        ChangeLogOptionalFields & {
            semanticChangeLogEntries?: ChangeLogEntry[];
        }
): ChangeLogEntry {
    const glyphName = deriveGlyphNameFromPath(fields.path);
    const drawingId = deriveDrawingIdFromPath(fields.path);
    return attachDerivedEntryAccessors({
        id: fields.id,
        historyItemId: fields.historyItemId,
        historyAction: fields.historyAction,
        targetHistoryItemId: fields.targetHistoryItemId ?? null,
        undoScope: fields.undoScope ?? deriveUndoScope(glyphName, drawingId),
        undoSurfaceAffinity: fields.undoSurfaceAffinity,
        timestamp: fields.timestamp,
        transactionDurationMs: fields.transactionDurationMs ?? null,
        windowId: fields.windowId,
        windowRoleLabel: fields.windowRoleLabel,
        transactionLabel: fields.transactionLabel,
        transactionId: fields.transactionId,
        op: fields.op,
        path: fields.path,
        ...(fields.itemIds ? { itemIds: fields.itemIds } : {}),
        ...(fields.documentId ? { documentId: fields.documentId } : {}),
        ...(fields.stepDocuments
            ? { stepDocuments: fields.stepDocuments }
            : {}),
        ...(fields.replayLimit ? { replayLimit: fields.replayLimit } : {}),
        oldValue: fields.oldValue,
        newValue: fields.newValue,
        replayOldValue: fields.replayOldValue,
        replayNewValue: fields.replayNewValue,
        editSource: fields.editSource ?? null,
        compileChangeSource: fields.compileChangeSource ?? null,
        compileEditType: fields.compileEditType ?? null,
        historySummary: fields.historySummary ?? null,
        promptGroupId: fields.promptGroupId ?? null,
        historyTargetType: fields.historyTargetType ?? null,
        historyTargetKey: fields.historyTargetKey ?? null,
        historyTargetLabel: fields.historyTargetLabel ?? null,
        originatingGlyphName: fields.originatingGlyphName ?? null,
        originatingLayerId: fields.originatingLayerId ?? null,
        visualAnchorSide: fields.visualAnchorSide ?? null,
        workerReplayTargets: normalizeWorkerReplayTargets(
            fields.workerReplayTargets
        ),
        glyphRenames: normalizeGlyphRenames(fields.glyphRenames),
        semanticChangeLogEntries: fields.semanticChangeLogEntries
    });
}

/** Create a new ChangeLogEntry with an auto-incremented id. */
export function createLogEntry(
    fields: ChangeLogCoreFields &
        Pick<ChangeLogEntry, 'windowRoleLabel'> &
        ChangeLogOptionalFields &
        ChangeLogDerivedInputFields & {
            historyItemId?: string;
            historyAction?: HistoryAction;
            semanticChangeLogEntries?: ChangeLogEntry[];
        }
): ChangeLogEntry {
    const nextId = _nextId++;
    return buildChangeLogEntry({
        ...fields,
        id: nextId,
        historyItemId: fields.historyItemId ?? `history-item-${nextId}`,
        historyAction: fields.historyAction ?? 'change',
        undoSurfaceAffinity: fields.undoSurfaceAffinity ?? null,
        semanticChangeLogEntries: fields.semanticChangeLogEntries ?? undefined
    });
}

export type ChangeLogEntryLike = ChangeLogCoreFields &
    Pick<ChangeLogEntry, 'id'> &
    ChangeLogOptionalFields &
    ChangeLogDerivedInputFields & {
        windowRoleLabel?: string | null;
        historyItemId?: string | null;
        historyAction?: HistoryAction | null;
        semanticChangeLogEntries?: ChangeLogEntryLike[] | null;
    };

export interface HistoryStackItem {
    id: string;
    entries: ChangeLogEntry[];
    /** Change-log index of each entry; an open edit commits in parts. */
    entrySeqs: number[];
    timestamp: number;
    transactionDurationMs: number | null;
    windowRoleLabel: string;
    transactionLabel: string | null;
    historySummary: string | null;
    undoScope: UndoScope;
    /** Non-Font surface that owns this item when present. */
    undoSurfaceAffinity: UndoSurfaceAffinity | null;
    touchedPaths: string[];
    isActive: boolean;
    lastAction: HistoryAction;
    historyTargetKeys: string[];
    workerReplayTargets: WorkerReplayTarget[];
    /** Glyph/drawing where the forward edit started; canvas undo also includes other written drawings of this glyph. */
    originatingGlyphName: string | null;
    originatingLayerId: string | null;
    /** Change-log index of the item's first forward entry. */
    createdSeq: number;
    /** Change-log index of the item's latest change, undo, or redo. */
    transitionSeq: number;
    /**
     * The latest undo or redo of each glyph, station and so on, with the
     * change-log index of its first entry: their parts can arrive apart.
     */
    replays: Map<string, { action: HistoryAction; seq: number }>;
    /** False when no entry carries replayable data (metadata-only packets). */
    replayable: boolean;
}

const FONT_SCOPE_KEY = '__font__';

function getGlyphScopeKey(glyphName: string | null): string {
    return glyphName ?? FONT_SCOPE_KEY;
}

export function isDerivedDrawingChangePath(
    path: string,
    originatingGlyphName: string | null | undefined
): boolean {
    if (!originatingGlyphName) {
        return false;
    }
    const glyphName = deriveGlyphNameFromPath(path);
    return !!glyphName && glyphName !== originatingGlyphName;
}

function getDrawingScopeKey(
    glyphName: string | null,
    drawingId: string | null
): string | null {
    return getDrawingTouchKey(glyphName, drawingId);
}

/**
 * Join path segments using a deterministic glyph-name separator.
 *
 * The glyph name (path[1]) is separated from the rest of the path by ':'
 * so that downstream parsing can extract the glyph name in O(1) without
 * consulting a glyph-name list.  All other segments use '.'.
 *
 * Only applies ':' when path[0] is 'glyphs'. Other roots escape dots
 * inside a segment so keys such as `com.counterpunch.plugin-settings`
 * survive `getPathSegments`.
 */
function encodePathSegment(segment: string | number): string {
    return String(segment).replace(/\\/g, '\\\\').replace(/\./g, '\\.');
}

function encodePathTail(segments: (string | number)[]): string {
    return segments.map(encodePathSegment).join('.');
}

/** Split on dots that are not escaped by a preceding backslash. */
function decodePathTail(tail: string): string[] {
    if (!tail) {
        return [];
    }
    const segments: string[] = [];
    let current = '';
    for (let index = 0; index < tail.length; index++) {
        const char = tail[index];
        if (char === '\\' && index + 1 < tail.length) {
            current += tail[index + 1];
            index++;
            continue;
        }
        if (char === '.') {
            segments.push(current);
            current = '';
            continue;
        }
        current += char;
    }
    segments.push(current);
    return segments;
}

export function joinPathWithGlyphSeparator(path: (string | number)[]): string {
    if (path.length === 0) return '';
    if (path[0] !== 'glyphs') return encodePathTail(path);
    if (path.length === 1) return 'glyphs';
    // Glyph-root add/remove paths must terminate the name with ':' so dotted
    // names like fourFarsi-ar.locl round-trip through getPathSegments.
    if (path.length === 2) {
        return `${path[0]}.${path[1]}:`;
    }
    // Glyph-level fields are not drawing ids. A trailing colon here makes
    // format_specific.metric_left look like a drawing named metric_left.
    if (path[2] !== 'layers') {
        return `${path[0]}.${path[1]}:${encodePathTail(path.slice(2))}`;
    }
    // Separator after glyph name
    let result = path[0] + '.' + path[1] + ':' + path[2];
    if (path.length <= 3) return result;
    // Separator after drawing ID (path[3]). Later segments may contain dots
    // (Glyphs metrics-key names), so those dots are escaped.
    result += '.' + path[3] + ':' + encodePathTail(path.slice(4));
    return result;
}

/**
 * Split a change-path string that uses ':' as the separator at glyph-name
 * and drawing-ID boundaries.
 *
 * Format: glyphs.{glyphName}:layers.{layerId}:shapes.0.nodes.2.x
 * (glyph names and drawing IDs may contain dots — ':' is unambiguous.)
 */
function splitGlyphPath(path: string): string[] | null {
    if (!path.startsWith('glyphs.')) {
        return null;
    }

    const rest = path.slice('glyphs.'.length);
    const colonIdx = rest.indexOf(':');
    if (colonIdx < 0) {
        // Legacy path without ':' — fall back to dot-splitting.
        return path.split('.');
    }

    const glyphName = rest.slice(0, colonIdx);
    const afterGlyph = rest.slice(colonIdx + 1);
    if (!afterGlyph) return ['glyphs', glyphName];

    // Split drawing-id boundary: layers.{layerId}:rest.
    // Only treat ':' as a drawing boundary when the segment begins with
    // `layers.`; glyph-level properties (e.g. `format_specific.foo:bar`) may
    // contain colons and must decode as a glyph-level tail.
    const secondColonIdx = afterGlyph.indexOf(':');
    if (secondColonIdx < 0 || !afterGlyph.startsWith('layers.')) {
        // No drawing separator — remainder is a glyph-level field path.
        return ['glyphs', glyphName, ...decodePathTail(afterGlyph)];
    }

    const drawingPart = afterGlyph.slice(0, secondColonIdx); // "layers.layer.regular.v1"
    const afterDrawing = afterGlyph.slice(secondColonIdx + 1); // "shapes.0.nodes.2.x"

    const drawingSegments = drawingPart.split('.');
    // layerSegments[0] should be "layers", the rest is the drawing ID
    const drawingId = drawingSegments.slice(1).join('.');

    const segments = ['glyphs', glyphName, 'layers', drawingId];
    if (!afterDrawing) return segments;

    return [...segments, ...decodePathTail(afterDrawing)];
}

export function getPathSegments(path: string): string[] {
    if (!path || path === 'font') {
        return [];
    }

    return splitGlyphPath(path) || decodePathTail(path);
}

function derivePropertyFromPath(path: string): string {
    const segments = getPathSegments(path);
    if (!segments.length) {
        return '';
    }

    const lastSegment = segments[segments.length - 1];
    if (typeof lastSegment !== 'string') {
        return '';
    }

    const fullObject = deriveObjectInfo(segments);
    const parentObject = deriveObjectInfo(segments.slice(0, -1));
    if (
        fullObject.objectType !== parentObject.objectType ||
        fullObject.objectId !== parentObject.objectId
    ) {
        return '';
    }

    return lastSegment;
}

function derivedEntryGetter(
    derive: (path: string) => unknown
): PropertyDescriptor {
    return {
        configurable: true,
        enumerable: false,
        get(this: ChangeLogEntry) {
            return derive(this.path);
        }
    };
}

/**
 * One getter per key, shared by all entries. A closure per entry costs about
 * 2 KB each, which the log’s byte cap doesn’t count. The getters stay on the
 * entry itself: window messages only unwrap objects with a plain prototype.
 */
const DERIVED_ENTRY_ACCESSORS: PropertyDescriptorMap = {
    glyphName: derivedEntryGetter(deriveGlyphNameFromPath),
    layerId: derivedEntryGetter(deriveDrawingIdFromPath),
    objectType: derivedEntryGetter(
        (path) => deriveObjectInfoFromPath(path).objectType
    ),
    objectId: derivedEntryGetter(
        (path) => deriveObjectInfoFromPath(path).objectId
    ),
    property: derivedEntryGetter(derivePropertyFromPath),
    touchedPaths: derivedEntryGetter((path) => [path]),
    touchedGlyphNames: derivedEntryGetter((path) =>
        deriveGlyphNamesFromPaths([path])
    ),
    touchedDrawingKeys: derivedEntryGetter((path) =>
        deriveDrawingTouchKeysFromPaths([path])
    )
};

function attachDerivedEntryAccessors(entry: ChangeLogEntry): ChangeLogEntry {
    return Object.defineProperties(entry, DERIVED_ENTRY_ACCESSORS);
}

function normalizeHistoryAction(
    historyAction: HistoryAction | null | undefined
): HistoryAction {
    if (
        historyAction === 'change' ||
        historyAction === 'undo' ||
        historyAction === 'redo'
    ) {
        return historyAction;
    }
    return 'change';
}

function normalizeHistoryItemId(
    historyItemId: string | null | undefined,
    entryId: number
): string {
    if (historyItemId?.trim()) {
        return historyItemId.trim();
    }
    return `history-item-${entryId}`;
}

function getStack(map: Map<string, string[]>, scopeKey: string): string[] {
    let stack = map.get(scopeKey);
    if (!stack) {
        stack = [];
        map.set(scopeKey, stack);
    }
    return stack;
}

function removeFromStack(stack: string[], itemId: string): void {
    const index = stack.lastIndexOf(itemId);
    if (index >= 0) {
        stack.splice(index, 1);
    }
}

function deriveUndoScope(
    glyphName: string | null,
    drawingId: string | null
): UndoScope {
    if (!glyphName) {
        return 'font';
    }
    if (drawingId) {
        return 'layer';
    }
    return 'glyph';
}

function deriveHistoryItemUndoScope(item: MutableHistoryStackItem): UndoScope {
    if (item.hasFontUndoScope || item.glyphNameSet.size === 0) {
        return 'font';
    }
    if (item.glyphNameSet.size > 1) {
        // Drawing edits that cascade into dependent glyphs stay on the
        // originating drawing's stack.
        return item.originatingGlyphName &&
            item.originatingLayerId &&
            !item.hasNonLayerUndoScope &&
            !item.hasOtherDrawingOnOriginatingGlyph &&
            !item.hasFontStructuralPath
            ? 'layer'
            : 'font';
    }
    if (item.hasGlyphUndoScope) {
        return 'glyph';
    }
    if ((item.drawingIdSet?.size ?? 0) !== 1) {
        return 'glyph';
    }
    return 'layer';
}

/**
 * True for font-root edits (stations, axes, names, …). Drawing paths under
 * `glyphs.*` are not structural even when the history item is font-scoped
 * for undo (e.g. sidebearing cascades).
 */
function isFontStructuralChangePath(path: string): boolean {
    return (
        typeof path === 'string' &&
        path.length > 0 &&
        !path.startsWith('glyphs.')
    );
}

/**
 * Cloud catalog rows are room bookkeeping rewritten on save and open. A
 * one-glyph undo must never revert them, and replaying the whole catalog
 * exceeds the room's collaboration metadata limit.
 */
function isCloudCatalogPath(path: string): boolean {
    const root = getPathSegments(path)[0];
    return root === CORE_GLYPH_CATALOG_KEY || root === CORE_CODEPOINT_INDEX_KEY;
}

function stripMutableHistoryItem(
    item: MutableHistoryStackItem
): HistoryStackItem {
    // Materialize the user-visible array views once here, after every
    // entry for this item has been folded into the underlying Set/Map.
    // Materializing inside the per-entry loop in `computeHistoryState`
    // is O(N²) per item: each new path / target key / replay target
    // would re-spread the entire collection. For anchor cascades that
    // attach 30-50 replay targets per entry to history items spanning
    // 40+ entries, this dominated commit time and produced the long
    // freeze observed when switching outline→anchor→outline. See
    // COMPILATION_EDIT_POLICY.md.
    item.touchedPaths = [...item.touchedPathSet];
    item.historyTargetKeys = [...item.historyTargetKeySet];
    item.workerReplayTargets = item.workerReplayTargetMap
        ? [...item.workerReplayTargetMap.values()]
        : [];

    const {
        glyphNameSet: _glyphNameSet,
        drawingIdSet: _drawingIdSet,
        touchedPathSet: _touchedPathSet,
        touchedDrawingKeySet: _touchedDrawingKeySet,
        scopeKeys: _scopeKeys,
        historyTargetKeySet: _historyTargetKeySet,
        workerReplayTargetMap: _workerReplayTargetMap,
        hasFontUndoScope: _hasFontUndoScope,
        hasGlyphUndoScope: _hasGlyphUndoScope,
        hasNonLayerUndoScope: _hasNonLayerUndoScope,
        hasFontStructuralPath: _hasFontStructuralPath,
        hasOtherDrawingOnOriginatingGlyph: _hasOtherDrawingOnOriginatingGlyph,
        ...historyItem
    } = item;
    return historyItem;
}

type MutableHistoryStackItem = HistoryStackItem & {
    glyphNameSet: Set<string>;
    drawingIdSet: Set<string> | null;
    touchedPathSet: Set<string>;
    touchedDrawingKeySet: Set<string> | null;
    scopeKeys: Set<string>;
    historyTargetKeySet: Set<string>;
    workerReplayTargetMap: Map<string, WorkerReplayTarget> | null;
    hasFontUndoScope: boolean;
    hasGlyphUndoScope: boolean;
    hasNonLayerUndoScope: boolean;
    hasFontStructuralPath: boolean;
    hasOtherDrawingOnOriginatingGlyph: boolean;
};

type HistoryState = {
    orderedItemIds: string[];
    itemsById: Map<string, MutableHistoryStackItem>;
    activeByScope: Map<string, string[]>;
    undoneByScope: Map<string, string[]>;
    /** What `takeTransactionBack` took out of the items. */
    takenBack: Set<string>;
};

const transactionKey = (
    itemId: string | null | undefined,
    { windowId, transactionId }: ChangeLogEntry
): string => `${itemId} ${windowId} ${transactionId}`;

/** What an entry writes to, as far as its undo arrives in one packet. */
function replayPlace({ path }: ChangeLogEntry): string {
    const glyphName = deriveGlyphNameFromPath(path);
    return glyphName ? `:${glyphName}` : path.split(/[.:]/, 1)[0];
}

/** Change-log index of when an entry’s value was last written. */
export const lastWrittenSeq = (
    { entries, entrySeqs, replays }: HistoryStackItem,
    index: number
): number =>
    Math.max(
        entrySeqs[index],
        replays.get(replayPlace(entries[index]))?.seq ?? -1
    );

function makeEmptyHistoryState(): HistoryState {
    return {
        orderedItemIds: [],
        itemsById: new Map<string, MutableHistoryStackItem>(),
        activeByScope: new Map<string, string[]>(),
        undoneByScope: new Map<string, string[]>(),
        takenBack: new Set<string>()
    };
}

/**
 * Value history replay writes for `direction`. When either replay payload is
 * present both are authoritative; `oldValue`/`newValue` may be display labels.
 */
export const COMPACT_REPLAY_JSON_THRESHOLD_BYTES = 2 * 1024;

export type CompactReplayJsonValue = {
    readonly __cpCompactJson: string;
};

export function isCompactReplayJsonValue(
    value: unknown
): value is CompactReplayJsonValue {
    return (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        typeof (value as { __cpCompactJson?: unknown }).__cpCompactJson ===
            'string' &&
        Object.keys(value as Record<string, unknown>).length === 1
    );
}

/**
 * Compact large JSON-serializable replay snapshots (> 16 KiB) into a single
 * flat JSON string sentinel to slash V8 object-graph heap retention in
 * `_changeLog`. Lazily unpacked by `unpackReplayValue` / `historyReplayValue`.
 */
export function compactReplayValueIfLarge(
    value: unknown,
    approxBytes?: number
): unknown {
    if (
        value === null ||
        value === undefined ||
        typeof value !== 'object' ||
        value instanceof Uint8Array ||
        value instanceof ArrayBuffer ||
        isCompactReplayJsonValue(value)
    ) {
        return value;
    }
    if (
        approxBytes !== undefined &&
        approxBytes <= COMPACT_REPLAY_JSON_THRESHOLD_BYTES
    ) {
        return value;
    }
    try {
        const json = JSON.stringify(value);
        if (
            typeof json === 'string' &&
            json.length > COMPACT_REPLAY_JSON_THRESHOLD_BYTES
        ) {
            return { __cpCompactJson: json };
        }
    } catch {
        // Non-JSON-serializable values remain untouched.
    }
    return value;
}

export function unpackReplayValue(value: unknown): unknown {
    if (!isCompactReplayJsonValue(value)) return value;
    return JSON.parse(value.__cpCompactJson);
}

export function historyReplayValue(
    entry: ChangeLogEntry,
    direction: 'undo' | 'redo'
): unknown {
    const hasReplayPayload =
        entry.replayOldValue !== undefined ||
        entry.replayNewValue !== undefined;
    const raw =
        direction === 'undo'
            ? hasReplayPayload
                ? entry.replayOldValue
                : entry.oldValue
            : hasReplayPayload
              ? entry.replayNewValue
              : entry.newValue;
    return unpackReplayValue(raw);
}

/** Glyph roots (`glyphs.A`) and drawing roots (`glyphs.A:layers.L`). */
export function isSnapshotRootPath(path: string): boolean {
    const segments = getPathSegments(path);
    return (
        segments[0] === 'glyphs' &&
        (segments.length === 2 ||
            (segments.length === 4 && segments[2] === 'layers'))
    );
}

/**
 * A forward entry can be replayed when it carries the value its direction
 * needs (`set` needs either side; `add`/`remove` carry one side and delete
 * on the other). Snapshot roots only replay objects (null/undefined means
 * absent): metadata-only drawing packets carry label strings there instead.
 */
function compactJsonFirstNonWhitespaceChar(
    value: CompactReplayJsonValue
): string {
    const s = value.__cpCompactJson;
    for (let i = 0; i < s.length; i += 1) {
        const ch = s.charCodeAt(i);
        if (ch !== 32 && ch !== 9 && ch !== 10 && ch !== 13) {
            return s[i];
        }
    }
    return '';
}

export function isReplayableHistoryEntry(entry: ChangeLogEntry): boolean {
    const rawOld = entry.replayOldValue ?? entry.oldValue;
    const rawNew = entry.replayNewValue ?? entry.newValue;
    if (entry.op === 'add') {
        return rawNew !== undefined;
    }
    if (entry.op === 'remove') {
        return rawOld !== undefined;
    }
    if (isSnapshotRootPath(entry.path)) {
        const isSnapshot = (value: unknown): boolean => {
            if (value === undefined || value === null) return true;
            if (isCompactReplayJsonValue(value)) {
                const first = compactJsonFirstNonWhitespaceChar(value);
                return first === '{' || first === '[' || first === 'n';
            }
            return typeof value === 'object';
        };
        const isNonNullSnapshot = (value: unknown): boolean => {
            if (value === undefined || value === null) return false;
            if (isCompactReplayJsonValue(value)) {
                const first = compactJsonFirstNonWhitespaceChar(value);
                return first === '{' || first === '[';
            }
            return Boolean(value);
        };
        return (
            isSnapshot(rawOld) &&
            isSnapshot(rawNew) &&
            (isNonNullSnapshot(rawOld) || isNonNullSnapshot(rawNew))
        );
    }
    return rawOld !== undefined || rawNew !== undefined;
}

/** The item with `replace(entry)` in place of each of its entries. */
export function withHistoryEntries(
    item: HistoryStackItem,
    replace: (entry: ChangeLogEntry) => ChangeLogEntry[]
): HistoryStackItem {
    const entries: ChangeLogEntry[] = [];
    const entrySeqs: number[] = [];
    for (const [index, entry] of item.entries.entries())
        for (const next of replace(entry)) {
            entries.push(next);
            entrySeqs.push(item.entrySeqs[index]);
        }
    const touchedPaths = [...new Set(entries.map(({ path }) => path))];
    return { ...item, entries, entrySeqs, touchedPaths };
}

export const filterHistoryItem = (
    item: HistoryStackItem,
    keeps: (entry: ChangeLogEntry) => boolean
): HistoryStackItem =>
    withHistoryEntries(item, (entry) => (keeps(entry) ? [entry] : []));

/**
 * An undo that names a transaction of the item is of an edit that was
 * cancelled or failed after a part of it was committed. It takes those
 * entries out of the item for good: they can’t be redone, and what else the
 * item holds stays. Returns false for any other undo.
 */
function takeTransactionBack(
    item: MutableHistoryStackItem | undefined,
    undoEntry: ChangeLogEntry,
    state: HistoryState
): boolean {
    const { historyAction, targetHistoryItemId, transactionId, windowId } =
        undoEntry;
    // An older entry may have none at all.
    if (historyAction !== 'undo' || !transactionId) return false;
    const key = transactionKey(targetHistoryItemId, undoEntry);
    // Each entry of the same undo comes here.
    if (state.takenBack.has(key)) return true;
    if (!item) return false;
    const { entries, entrySeqs } = withHistoryEntries(item, (entry) =>
        entry.transactionId === transactionId && entry.windowId === windowId
            ? []
            : [entry]
    );
    if (entries.length === item.entries.length) return false;
    state.takenBack.add(key);
    const place = state.orderedItemIds.indexOf(item.id);
    state.orderedItemIds.splice(place, 1);
    state.itemsById.delete(item.id);
    for (const scopeKey of item.scopeKeys)
        for (const stacks of [state.activeByScope, state.undoneByScope])
            removeFromStack(getStack(stacks, scopeKey), item.id);
    if (!entries.length) return true;
    for (const [index, entry] of entries.entries())
        processHistoryEntry(entry, state, entrySeqs[index]);
    state.orderedItemIds.splice(place, 0, state.orderedItemIds.pop()!);
    return true;
}

function processHistoryEntry(
    entry: ChangeLogEntry,
    state: HistoryState,
    seq: number
): void {
    const { orderedItemIds, itemsById, activeByScope, undoneByScope } = state;

    const ensureItem = (entry: ChangeLogEntry): MutableHistoryStackItem => {
        let item = itemsById.get(entry.historyItemId);
        if (!item) {
            item = {
                id: entry.historyItemId,
                entries: [],
                entrySeqs: [],
                timestamp: entry.timestamp,
                transactionDurationMs: entry.transactionDurationMs ?? null,
                windowRoleLabel: entry.windowRoleLabel,
                transactionLabel: entry.transactionLabel,
                historySummary: entry.historySummary ?? null,
                undoScope: entry.undoScope,
                undoSurfaceAffinity: entry.undoSurfaceAffinity ?? null,
                touchedPaths: [],
                glyphNameSet: new Set<string>(),
                drawingIdSet: null,
                touchedPathSet: new Set<string>(),
                touchedDrawingKeySet: null,
                scopeKeys: new Set<string>(),
                historyTargetKeySet: new Set<string>(),
                workerReplayTargetMap: null,
                hasFontUndoScope: false,
                hasGlyphUndoScope: false,
                hasNonLayerUndoScope: false,
                hasFontStructuralPath: false,
                hasOtherDrawingOnOriginatingGlyph: false,
                isActive: true,
                lastAction: 'change',
                historyTargetKeys: [],
                workerReplayTargets: [],
                originatingGlyphName: null,
                originatingLayerId: null,
                createdSeq: seq,
                transitionSeq: seq,
                replays: new Map(),
                replayable: false
            };
            itemsById.set(entry.historyItemId, item);
            orderedItemIds.push(entry.historyItemId);
        }
        return item;
    };

    const entryGlyphName = deriveGlyphNameFromPath(entry.path);
    const entryDrawingId = deriveDrawingIdFromPath(entry.path);
    const glyphScopeKey = getGlyphScopeKey(entryGlyphName);

    if (entry.historyAction === 'change') {
        if (
            isCloudCatalogPath(entry.path) ||
            (entry.compileChangeSource &&
                NON_UNDO_COMPILE_CHANGE_SOURCES.has(entry.compileChangeSource))
        ) {
            return;
        }
        // A glyph’s part that came after the undo of another glyph’s.
        if (state.takenBack.has(transactionKey(entry.historyItemId, entry)))
            return;
        const item = ensureItem(entry);
        item.entries.push(entry);
        item.entrySeqs.push(seq);
        item.timestamp = entry.timestamp;
        item.transactionDurationMs =
            entry.transactionDurationMs ?? item.transactionDurationMs;
        item.windowRoleLabel = entry.windowRoleLabel;
        item.transactionLabel = entry.transactionLabel;
        item.historySummary = entry.historySummary ?? item.historySummary;
        item.isActive = true;
        item.lastAction = 'change';
        item.transitionSeq = seq;
        if (!item.replayable && isReplayableHistoryEntry(entry)) {
            item.replayable = true;
        }
        if (
            !item.undoSurfaceAffinity &&
            (entry.undoSurfaceAffinity === 'canvas' ||
                entry.undoSurfaceAffinity === 'overview')
        ) {
            item.undoSurfaceAffinity = entry.undoSurfaceAffinity;
        }
        if (entryGlyphName) item.glyphNameSet.add(entryGlyphName);
        if (entryDrawingId) {
            if (!item.drawingIdSet) item.drawingIdSet = new Set<string>();
            item.drawingIdSet.add(entryDrawingId);
        }
        if (!item.originatingGlyphName && !item.originatingLayerId) {
            if (entry.originatingGlyphName && entry.originatingLayerId) {
                item.originatingGlyphName = entry.originatingGlyphName;
                item.originatingLayerId = entry.originatingLayerId;
            } else if (entryGlyphName && entryDrawingId) {
                // First drawing path in the transaction is the edit origin (cascades
                // append dependents after the source write).
                item.originatingGlyphName = entryGlyphName;
                item.originatingLayerId = entryDrawingId;
            }
        }
        const prevTouchedPathSize = item.touchedPathSet.size;
        item.touchedPathSet.add(entry.path);
        if (
            item.touchedPathSet.size !== prevTouchedPathSize &&
            item.touchedPaths.length
        ) {
            item.touchedPaths = [];
        }
        const touchedDrawingKey = getDrawingTouchKey(
            entryGlyphName,
            entryDrawingId
        );
        if (touchedDrawingKey) {
            if (!item.touchedDrawingKeySet)
                item.touchedDrawingKeySet = new Set<string>();
            item.touchedDrawingKeySet.add(touchedDrawingKey);
        }
        if (entry.historyTargetKey) {
            item.historyTargetKeySet.add(entry.historyTargetKey);
        }
        for (const target of normalizeWorkerReplayTargets(
            entry.workerReplayTargets
        )) {
            const targetKey = getDrawingTouchKey(
                target.glyphName,
                target.layerId
            );
            if (targetKey) {
                if (!item.workerReplayTargetMap) {
                    item.workerReplayTargetMap = new Map<
                        string,
                        WorkerReplayTarget
                    >();
                }
                if (!item.workerReplayTargetMap.has(targetKey)) {
                    item.workerReplayTargetMap.set(targetKey, target);
                }
            }
        }
        if (entry.undoScope === 'font') {
            item.hasFontUndoScope = true;
            item.hasNonLayerUndoScope = true;
        } else if (entry.undoScope === 'glyph') {
            item.hasGlyphUndoScope = true;
            item.hasNonLayerUndoScope = true;
        } else if (entry.undoScope !== 'layer') {
            item.hasNonLayerUndoScope = true;
        }
        if (isFontStructuralChangePath(entry.path)) {
            item.hasFontStructuralPath = true;
        }
        if (
            item.originatingGlyphName &&
            entryGlyphName === item.originatingGlyphName &&
            entryDrawingId !== item.originatingLayerId
        ) {
            item.hasOtherDrawingOnOriginatingGlyph = true;
        }
        item.undoScope = deriveHistoryItemUndoScope(item);
        // Station add/remove (and similar) mix a font-root write with many
        // glyph drawing paths. Keep them on the Font undo surface — do not
        // attribute the transaction to the first touched drawing, or History
        // labels them “Drawing” and Font-context undo cannot reach them.
        if (item.hasFontStructuralPath) {
            item.originatingGlyphName = null;
            item.originatingLayerId = null;
        }

        if (!item.scopeKeys.has(glyphScopeKey)) {
            item.scopeKeys.add(glyphScopeKey);
            getStack(activeByScope, glyphScopeKey).push(item.id);
        }

        const drawingScopeKey = getDrawingScopeKey(
            entryGlyphName,
            entryDrawingId
        );
        if (
            drawingScopeKey &&
            !item.scopeKeys.has(drawingScopeKey) &&
            !item.hasFontStructuralPath
        ) {
            item.scopeKeys.add(drawingScopeKey);
            getStack(activeByScope, drawingScopeKey).push(item.id);
        }

        getStack(undoneByScope, glyphScopeKey).length = 0;
        if (drawingScopeKey && !item.hasFontStructuralPath) {
            getStack(undoneByScope, drawingScopeKey).length = 0;
        }
        return;
    }

    const sourceMap =
        entry.historyAction === 'undo' ? activeByScope : undoneByScope;
    const targetMap =
        entry.historyAction === 'undo' ? undoneByScope : activeByScope;
    const sourceStack = getStack(sourceMap, glyphScopeKey);
    const targetStack = getStack(targetMap, glyphScopeKey);
    const targetItemId =
        entry.targetHistoryItemId ?? sourceStack[sourceStack.length - 1];

    if (!targetItemId) {
        return;
    }

    const item = itemsById.get(targetItemId);
    if (takeTransactionBack(item, entry, state)) return;
    if (item) {
        const itemScopeKeys =
            item.scopeKeys.size > 0 ? [...item.scopeKeys] : [glyphScopeKey];
        for (const scopeKey of itemScopeKeys) {
            removeFromStack(getStack(sourceMap, scopeKey), targetItemId);
            getStack(targetMap, scopeKey).push(targetItemId);
        }
        item.isActive = entry.historyAction === 'redo';
        const place = replayPlace(entry);
        if (item.replays.get(place)?.action !== entry.historyAction)
            item.replays.set(place, { action: entry.historyAction, seq });
        item.lastAction = entry.historyAction;
        item.timestamp = entry.timestamp;
        item.transitionSeq = seq;
    } else {
        removeFromStack(sourceStack, targetItemId);
        targetStack.push(targetItemId);
    }
}

/**
 * Cache of computed history state, keyed by the change-log array reference.
 * Because `_changeLog` is append-only between resets (see change-bridge.ts),
 * we can incrementally fold only the new tail entries into the cached state
 * on subsequent calls. Resetting `_changeLog` reassigns the array and the
 * WeakMap entry naturally falls out, forcing a fresh computation.
 *
 * Without this cache, every history-view re-render walks the entire change
 * log from scratch (O(N) per render). On long sessions with anchor cascades,
 * this dominated commit time and produced the long freeze observed when
 * switching outline\u2192anchor\u2192outline. See COMPILATION_EDIT_POLICY.md.
 */
const historyStateCache = new WeakMap<
    ChangeLogEntry[],
    { processedLength: number; state: HistoryState }
>();

export function invalidateHistoryStateCache(entries: ChangeLogEntry[]): void {
    historyStateCache.delete(entries);
}

function computeHistoryState(entries: ChangeLogEntry[]): HistoryState {
    let cached = historyStateCache.get(entries);
    if (!cached || cached.processedLength > entries.length) {
        cached = { processedLength: 0, state: makeEmptyHistoryState() };
        historyStateCache.set(entries, cached);
    }
    for (let i = cached.processedLength; i < entries.length; i++) {
        processHistoryEntry(entries[i], cached.state, i);
    }
    cached.processedLength = entries.length;
    return cached.state;
}

type HistorySurfaceFilterOptions = {
    glyphName?: string | null;
    layerId?: string | null;
    historyTargetKey?: string | null;
    surface?: HistoryUndoSurface | null;
};

function collectMatchingHistoryItems(
    entries: ChangeLogEntry[],
    options: HistorySurfaceFilterOptions & { includeUndone?: boolean } = {}
): MutableHistoryStackItem[] {
    const includeUndone = options.includeUndone ?? true;
    const filterOptions = {
        glyphName: options.glyphName ?? null,
        layerId: options.layerId ?? null,
        historyTargetKey: options.historyTargetKey ?? null
    };
    const surface = inferHistoryUndoSurface({
        ...filterOptions,
        surface: options.surface ?? null
    });
    const state = computeHistoryState(entries);
    const matching: MutableHistoryStackItem[] = [];
    for (const itemId of state.orderedItemIds) {
        const item = state.itemsById.get(itemId);
        if (!item || (!includeUndone && !item.isActive)) {
            continue;
        }
        if (
            surface &&
            !historyItemMatchesSurface(item, surface, filterOptions)
        ) {
            continue;
        }
        matching.push(item);
    }
    return matching;
}

/**
 * The item that undo or redo replays next. The ids of the lost ones it passes
 * by on the way there are added to `lostItemIds`, the latest first.
 */
export function resolveHistoryTargetItem(
    entries: ChangeLogEntry[],
    options: HistorySurfaceFilterOptions & {
        historyAction: 'undo' | 'redo';
    },
    lostItemIds: string[] = []
): HistoryStackItem | null {
    const items = collectMatchingHistoryItems(entries, options);
    for (;;) {
        const selected = selectHistoryTarget(
            items,
            options.historyAction,
            lostItemIds
        );
        if (!selected) return null;
        if (!isLostHistoryItem(selected))
            return stripMutableHistoryItem(selected);
        lostItemIds.push(selected.id);
    }
}

/** Whether collaborators’ values stand in place of all that is here of the item. */
export function hasOnlyLostEntries({ entries }: HistoryStackItem): boolean {
    const replayable = entries.filter(isReplayableHistoryEntry);
    return (
        replayable.length > 0 &&
        replayable.every(({ replayLimit }) => replayLimit === 'lost')
    );
}

/** The same, with no part of the item still on its way. */
export function isLostHistoryItem(item: HistoryStackItem): boolean {
    if (!hasOnlyLostEntries(item)) return false;
    const arrived = new Map<string, Set<string | undefined>>();
    const entries = item.entries.filter(isReplayableHistoryEntry);
    for (const entry of entries) {
        const key = transactionKey(item.id, entry);
        if (!arrived.has(key)) arrived.set(key, new Set());
        arrived.get(key)!.add(entry.documentId);
    }
    return entries.every(
        (entry) =>
            arrived.get(transactionKey(item.id, entry))!.size >=
            (entry.stepDocuments ?? 1)
    );
}

type HistoryTargetCandidate = Pick<
    HistoryStackItem,
    'id' | 'isActive' | 'createdSeq' | 'transitionSeq' | 'replayable'
>;

function latestCreatedSeq(items: HistoryTargetCandidate[]): number {
    let latest = -1;
    for (const item of items) {
        if (item.replayable && item.createdSeq > latest) {
            latest = item.createdSeq;
        }
    }
    return latest;
}

/** An undone item stays redoable until a newer edit lands on the same surface. */
function isDiscardedRedoBranch(
    item: HistoryTargetCandidate,
    latestCreated: number
): boolean {
    return !item.isActive && item.transitionSeq < latestCreated;
}

/**
 * One LIFO stack per surface: undo takes the most recently applied
 * (changed or redone) item, redo the most recently undone one, but none of
 * `passedIds`.
 */
export function selectHistoryTarget<T extends HistoryTargetCandidate>(
    surfaceItems: T[],
    historyAction: 'undo' | 'redo',
    passedIds: readonly string[] = []
): T | null {
    const latestCreated = latestCreatedSeq(surfaceItems);
    let selected: T | null = null;
    for (const item of surfaceItems) {
        if (!item.replayable || passedIds.includes(item.id)) {
            continue;
        }
        if (historyAction === 'undo' ? !item.isActive : item.isActive) {
            continue;
        }
        if (
            historyAction === 'redo' &&
            isDiscardedRedoBranch(item, latestCreated)
        ) {
            continue;
        }
        if (!selected || item.transitionSeq > selected.transitionSeq) {
            selected = item;
        }
    }
    return selected;
}

/**
 * History item ids that belong to the current surface’s undo/redo stack.
 * Includes undone items that are still redoable so they stay bright in
 * History; redo branches discarded by a newer edit are unreachable, and so are
 * lost items.
 */
export function getUndoReachabilityForContext(
    entries: ChangeLogEntry[],
    options: HistorySurfaceFilterOptions = {}
): {
    reachableHistoryItemIds: Set<string>;
    nextUndoHistoryItemId: string | null;
} {
    const surfaceItems = buildHistoryStackItems(entries, {
        ...options,
        includeUndone: true
    });
    const latestCreated = latestCreatedSeq(surfaceItems);

    return {
        reachableHistoryItemIds: new Set(
            surfaceItems
                .filter(
                    (item) =>
                        item.replayable &&
                        !isLostHistoryItem(item) &&
                        !isDiscardedRedoBranch(item, latestCreated)
                )
                .map((item) => item.id)
        ),
        nextUndoHistoryItemId:
            resolveHistoryTargetItem(entries, {
                ...options,
                historyAction: 'undo'
            })?.id ?? null
    };
}

function inferHistoryUndoSurface(
    options: HistorySurfaceFilterOptions
): HistoryUndoSurface | null {
    if (options.surface) {
        return options.surface;
    }
    if (options.historyTargetKey) {
        return 'feature';
    }
    if (options.glyphName && options.layerId) {
        return 'canvas';
    }
    if (options.glyphName) {
        return 'overview';
    }
    // No surface / glyph / drawing / feature key → unfiltered list (tests, dumps).
    return null;
}

/**
 * Canvas Cmd+Z includes every drawing of the originating glyph that this item
 * actually wrote. Dependent glyphs in the same packet stay off that stack.
 * Editing View font-root edits (kerning, station guides, …) join via
 * `undoSurfaceAffinity === 'canvas'` only when the item has no originating
 * drawing — affinity must not make a drawing-origin packet global.
 */
function historyItemTouchesCanvasDrawing(
    item: MutableHistoryStackItem,
    glyphName: string,
    drawingId: string
): boolean {
    if (item.originatingGlyphName !== glyphName) {
        return false;
    }
    if (item.originatingLayerId === drawingId) {
        return true;
    }
    const touchKey = getDrawingTouchKey(glyphName, drawingId);
    return !!touchKey && item.touchedDrawingKeySet?.has(touchKey) === true;
}

function historyItemMatchesCanvasSurface(
    item: MutableHistoryStackItem,
    glyphName: string | null,
    drawingId: string | null
): boolean {
    if (item.originatingGlyphName) {
        if (glyphName && drawingId) {
            return historyItemTouchesCanvasDrawing(item, glyphName, drawingId);
        }
        // Text mode (no drawing): still reach drawing-origin edits for the caret glyph.
        return (
            !!glyphName &&
            item.originatingGlyphName === glyphName &&
            !!item.originatingLayerId
        );
    }
    if (item.undoSurfaceAffinity === 'canvas') {
        if (item.undoScope === 'glyph' && item.glyphNameSet.size > 0) {
            return !!glyphName && item.glyphNameSet.has(glyphName);
        }
        return true;
    }
    return false;
}

function historyItemMatchesSurface(
    item: MutableHistoryStackItem,
    surface: HistoryUndoSurface,
    options: {
        glyphName?: string | null;
        layerId?: string | null;
        historyTargetKey?: string | null;
    }
): boolean {
    const glyphName = options.glyphName ?? null;
    const drawingId = options.layerId ?? null;
    const historyTargetKey = options.historyTargetKey ?? null;

    switch (surface) {
        case 'canvas': {
            return historyItemMatchesCanvasSurface(item, glyphName, drawingId);
        }
        case 'overview': {
            if (item.undoSurfaceAffinity === 'overview') {
                return true;
            }
            if (item.undoSurfaceAffinity === 'canvas') {
                return false;
            }
            if (item.originatingLayerId) {
                return false;
            }
            if (item.historyTargetKeySet.size > 0) {
                return false;
            }
            return item.glyphNameSet.size > 0 || item.undoScope === 'glyph';
        }
        case 'font': {
            if (
                item.undoSurfaceAffinity === 'canvas' ||
                item.undoSurfaceAffinity === 'overview'
            ) {
                return false;
            }
            if (item.historyTargetKeySet.size > 0) {
                return false;
            }
            if (item.originatingLayerId) {
                return false;
            }
            // Station add/remove (and similar) rewrite glyph drawings but are
            // font-structural transactions — keep them on the Font surface.
            if (item.hasFontStructuralPath) {
                return item.undoScope === 'font';
            }
            if (item.glyphNameSet.size > 0 || item.undoScope === 'glyph') {
                return false;
            }
            return item.undoScope === 'font';
        }
        case 'feature': {
            if (!historyTargetKey) {
                return false;
            }
            return item.historyTargetKeySet.has(historyTargetKey);
        }
        case 'automation':
            return isAutomationSourcedHistoryItem(item);
        default:
            return false;
    }
}

export function buildHistoryStackItems(
    entries: ChangeLogEntry[],
    options?: HistorySurfaceFilterOptions & { includeUndone?: boolean }
): HistoryStackItem[] {
    return collectMatchingHistoryItems(entries, {
        ...options,
        includeUndone: options?.includeUndone ?? false
    }).map(stripMutableHistoryItem);
}

/**
 * Return active history items strictly later than `afterSeq` (by `transitionSeq`
 * or `createdSeq`) excluding `excludeId`, reading directly from the cached
 * `computeHistoryState` without cloning every earlier item in the session.
 */
export function getActiveHistoryItemsAfter(
    entries: ChangeLogEntry[],
    afterSeq: number,
    seqField: 'transitionSeq' | 'createdSeq',
    excludeId: string
): HistoryStackItem[] {
    return getActiveHistoryItemsAfterReadOnly(
        entries,
        afterSeq,
        seqField,
        excludeId
    ).map((item) => stripMutableHistoryItem(item as MutableHistoryStackItem));
}

/**
 * Read-only variant of `getActiveHistoryItemsAfter` that returns the cached
 * items directly without cloning/stripping each `HistoryStackItem`. Callers
 * MUST NOT mutate the returned items or their arrays.
 */
export function getActiveHistoryItemsAfterReadOnly(
    entries: ChangeLogEntry[],
    afterSeq: number,
    seqField: 'transitionSeq' | 'createdSeq',
    excludeId: string
): readonly HistoryStackItem[] {
    const state = computeHistoryState(entries);
    const out: HistoryStackItem[] = [];
    for (const itemId of state.orderedItemIds) {
        if (itemId === excludeId) {
            continue;
        }
        const item = state.itemsById.get(itemId);
        if (!item || !item.isActive) {
            continue;
        }
        if (item[seqField] > afterSeq) {
            if (item.touchedPaths.length !== item.touchedPathSet.size) {
                item.touchedPaths = [...item.touchedPathSet];
            }
            out.push(item);
        }
    }
    return out;
}

/**
 * Return earlier history items (`createdSeq < targetCreatedSeq`) whose active
 * state differs now from what it was when the target item was created
 * (`transitionSeq > targetCreatedSeq` and `isActive !== wasActiveAtTarget`).
 * Redoing the target item on top of such an overlapping item would clobber or
 * resurrect its changed state because the target’s `replayNewValue` was
 * captured against the earlier state.
 */
export function getEarlierHistoryItemsWithChangedStateSince(
    entries: ChangeLogEntry[],
    targetCreatedSeq: number,
    excludeId: string
): HistoryStackItem[] {
    return getEarlierHistoryItemsWithChangedStateSinceReadOnly(
        entries,
        targetCreatedSeq,
        excludeId
    ).map((item) => stripMutableHistoryItem(item as MutableHistoryStackItem));
}

/**
 * Read-only variant of `getEarlierHistoryItemsWithChangedStateSince` that
 * avoids cloning/stripping each `HistoryStackItem` before overlap checks.
 */
export function getEarlierHistoryItemsWithChangedStateSinceReadOnly(
    entries: ChangeLogEntry[],
    targetCreatedSeq: number,
    excludeId: string
): readonly HistoryStackItem[] {
    const state = computeHistoryState(entries);
    const candidates: MutableHistoryStackItem[] = [];
    for (const itemId of state.orderedItemIds) {
        if (itemId === excludeId) {
            continue;
        }
        const item = state.itemsById.get(itemId);
        if (
            !item ||
            item.createdSeq >= targetCreatedSeq ||
            item.transitionSeq <= targetCreatedSeq
        ) {
            continue;
        }
        candidates.push(item);
    }
    if (!candidates.length) {
        return [];
    }
    const candidateIds = new Set(candidates.map((item) => item.id));
    const activeAtTarget = new Map<string, boolean>();
    const limit = Math.min(targetCreatedSeq, entries.length);
    for (let seq = 0; seq < limit; seq++) {
        const entry = entries[seq];
        if (entry.historyAction === 'change') {
            if (entry.historyItemId && candidateIds.has(entry.historyItemId)) {
                activeAtTarget.set(entry.historyItemId, true);
            }
        } else if (
            entry.historyAction === 'undo' ||
            entry.historyAction === 'redo'
        ) {
            const targetId = entry.targetHistoryItemId;
            if (targetId && candidateIds.has(targetId)) {
                activeAtTarget.set(targetId, entry.historyAction === 'redo');
            }
        }
    }
    const out: HistoryStackItem[] = [];
    for (const item of candidates) {
        const wasActive = activeAtTarget.get(item.id) ?? false;
        if (item.isActive !== wasActive) {
            if (item.touchedPaths.length !== item.touchedPathSet.size) {
                item.touchedPaths = [...item.touchedPathSet];
            }
            out.push(item);
        }
    }
    return out;
}

export function normalizeWindowRoleLabel(
    windowRoleLabel: string | null | undefined,
    windowId: string
): string {
    if (windowRoleLabel?.trim()) {
        return windowRoleLabel.trim();
    }

    if (/^(main|primary)$/i.test(windowId)) {
        return 'Main';
    }

    const linkedMatch = windowId.match(
        /^(?:linked|secondary|remote)[- ]?(\d+)$/i
    );
    if (linkedMatch) {
        return `Linked ${linkedMatch[1]}`;
    }

    return 'Window';
}

/** Reset the ID counter (for tests). */
export function resetLogCounter(): void {
    _nextId = 1;
}

/**
 * Derive objectType and objectId from a path array.
 *
 * Path examples:
 *   ["glyphs", "A", "layers", "uuid", "shapes", 0, "nodes", 2, "x"]
 *   ["axes", 0, "tag"]
 *   ["upm"]
 */
export function deriveObjectInfo(path: (string | number)[]): {
    objectType: ChangeObjectType;
    objectId: string;
} {
    if (path.length === 0) return { objectType: 'font', objectId: '' };

    const first = path[0];

    if (first === 'glyphs' && path.length >= 2) {
        const glyphName = String(path[1]);
        if (path.length === 2)
            return { objectType: 'glyph', objectId: glyphName };
        if (path.length >= 4 && path[2] === 'layers') {
            const drawingId = String(path[3]);
            if (path.length === 4)
                return { objectType: 'layer', objectId: drawingId };
            if (path.length >= 6 && path[4] === 'shapes') {
                const shapeIdx = String(path[5]);
                if (path.length === 6)
                    return { objectType: 'shape', objectId: shapeIdx };
                if (path.length >= 8 && path[6] === 'nodes')
                    return {
                        objectType: 'node',
                        objectId: `${glyphName}/${drawingId}/shape${shapeIdx}/node${path[7]}`
                    };
                // It might be a component or path sub-property
                return { objectType: 'shape', objectId: shapeIdx };
            }
            if (path.length >= 6 && path[4] === 'anchors')
                return {
                    objectType: 'anchor',
                    objectId: `${glyphName}/${drawingId}/anchor${path[5]}`
                };
            if (path.length >= 6 && path[4] === 'guides')
                return {
                    objectType: 'guide',
                    objectId: `${glyphName}/${drawingId}/guide${path[5]}`
                };
            return { objectType: 'layer', objectId: drawingId };
        }
        return { objectType: 'glyph', objectId: glyphName };
    }

    const topLevelTypes: Record<string, ChangeObjectType> = {
        axes: 'axis',
        masters: 'master',
        instances: 'instance'
    };
    const topType =
        typeof first === 'string' ? topLevelTypes[first] : undefined;
    if (topType && path.length >= 2) {
        return { objectType: topType, objectId: String(path[1]) };
    }
    if (first === 'features' && path.length >= 3) {
        const featureTypes: Record<string, ChangeObjectType> = {
            prefixes: 'prefix',
            classes: 'class',
            features: 'feature'
        };
        const featType =
            typeof path[1] === 'string' ? featureTypes[path[1]] : undefined;
        if (featType) {
            return { objectType: featType, objectId: String(path[2]) };
        }
    }

    return { objectType: 'font', objectId: '' };
}

export function deriveGlyphName(path: (string | number)[]): string | null {
    if (path[0] === 'glyphs' && typeof path[1] === 'string') {
        return path[1];
    }
    return null;
}

export function deriveDrawingId(path: (string | number)[]): string | null {
    if (
        path[0] === 'glyphs' &&
        path[2] === 'layers' &&
        typeof path[3] === 'string'
    ) {
        return path[3];
    }
    return null;
}

export function deriveGlyphNameFromPath(path: string): string | null {
    if (!path) {
        return null;
    }
    return deriveGlyphName(getPathSegments(path));
}

export function deriveDrawingIdFromPath(path: string): string | null {
    if (!path) {
        return null;
    }
    return deriveDrawingId(getPathSegments(path));
}

export function deriveObjectInfoFromPath(path: string): {
    objectType: ChangeObjectType;
    objectId: string;
} {
    return deriveObjectInfo(getPathSegments(path));
}

function collectUniqueFromPaths(
    paths: string[],
    extract: (path: string) => string | null
): string[] {
    const unique = new Set<string>();
    for (const path of paths) {
        const value = extract(path);
        if (value) unique.add(value);
    }
    return [...unique];
}

export function deriveGlyphNamesFromPaths(paths: string[]): string[] {
    return collectUniqueFromPaths(paths, deriveGlyphNameFromPath);
}

export function deriveDrawingIdsFromPaths(paths: string[]): string[] {
    return collectUniqueFromPaths(paths, deriveDrawingIdFromPath);
}

export function deriveDrawingTouchKeysFromPaths(paths: string[]): string[] {
    return collectUniqueFromPaths(paths, (path) =>
        getDrawingTouchKey(
            deriveGlyphNameFromPath(path),
            deriveDrawingIdFromPath(path)
        )
    );
}

export function normalizeChangeLogEntry(
    entry: ChangeLogEntryLike
): ChangeLogEntry {
    return buildChangeLogEntry({
        ...entry,
        historyItemId: normalizeHistoryItemId(entry.historyItemId, entry.id),
        historyAction: normalizeHistoryAction(entry.historyAction),
        undoSurfaceAffinity:
            entry.undoSurfaceAffinity === 'canvas' ||
            entry.undoSurfaceAffinity === 'overview'
                ? entry.undoSurfaceAffinity
                : null,
        semanticChangeLogEntries: entry.semanticChangeLogEntries?.map(
            (semanticEntry) => normalizeChangeLogEntry(semanticEntry)
        ),
        windowRoleLabel: normalizeWindowRoleLabel(
            entry.windowRoleLabel,
            entry.windowId
        )
    });
}
