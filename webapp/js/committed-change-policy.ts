import { DRAWING_SHAPE_DATA_KEY } from './change-bridge-ydoc';
import {
    deriveDrawingId,
    deriveGlyphName,
    deriveGlyphNamesFromPaths,
    getDrawingTouchKey,
    getPathSegments,
    historyReplayValue,
    isKerningGroupPath,
    isSidebearingKeyMetadataPath,
    isStationKerningPath,
    normalizeWorkerReplayTargets,
    unpackReplayValue,
    type ChangeLogEntry,
    type HistoryStackItem,
    type WorkerReplayTarget
} from './change-log';
import { isRecord } from './type-guards';
import type { Font } from './babelfont-model';
import type { CompileEditStamp } from './edit-intent';
import {
    FONT_DEPS_ENTRY_PATH,
    type TransactionBufferedOperation
} from './patch-sync-engine';

export type CommittedCompileEditType = CompileEditStamp;

export type NonGlyphChangeHint =
    | 'feature-code'
    | 'kerning-value'
    | 'kerning-groups'
    | 'masters'
    | 'cache-neutral'
    | `top-level:${string}`;

export interface ComponentReferenceInspection {
    changed: boolean;
    added: boolean;
}

export function isAnchorPath(path: (string | number)[]): boolean {
    return (
        path.length >= 5 &&
        path[0] === 'glyphs' &&
        path[2] === 'layers' &&
        path[4] === 'anchors'
    );
}

export function isWidthPath(path: (string | number)[]): boolean {
    return (
        path.length === 5 &&
        path[0] === 'glyphs' &&
        path[2] === 'layers' &&
        path[4] === 'width'
    );
}

export function drawingSnapshotTouchesCascade(snapshot: unknown): boolean {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot))
        return false;
    const drawingSnapshot = snapshot as Record<string, unknown>;
    return 'width' in drawingSnapshot || 'anchors' in drawingSnapshot;
}

function drawingMapFromGlyphSnapshot(
    snapshot: unknown
): Map<string, Record<string, unknown>> {
    const layers = (snapshot as { layers?: unknown } | null | undefined)
        ?.layers;
    const drawings = Array.isArray(layers)
        ? (layers as Array<Record<string, unknown>>)
        : [];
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
    if (!glyphName) return [];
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
        )
            targets.push({ glyphName, layerId: drawingId });
    }
    return targets;
}

export function collectCascadeTriggerSourceTargets(
    operations: TransactionBufferedOperation[]
): WorkerReplayTarget[] {
    const targets: WorkerReplayTarget[] = [];
    for (const operation of operations) {
        const applyPath = operation.applyPath ?? operation.path;
        if (isWidthPath(applyPath) || isAnchorPath(applyPath)) {
            const glyphName = deriveGlyphName(applyPath);
            const drawingId = deriveDrawingId(applyPath);
            if (glyphName && drawingId)
                targets.push({ glyphName, layerId: drawingId });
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
        )
            targets.push(...collectGlyphSnapshotCascadeTargets(operation));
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
        if (glyphName && drawingId)
            targets.push({ glyphName, layerId: drawingId });
        else if (glyphName) {
            // A glyph-level or glyph-root mutation (exported, codepoints,
            // category, production_name, direction, format_specific,
            // layerOrder, etc.) cannot be applied through Rust's sparse
            // layer-target patch path, which skips whole-glyph snapshot
            // replacement for any already-known glyph listed in layerTargets.
            wholeGlyphNames.add(glyphName);
        }
    }
    if (wholeGlyphNames.size === 0)
        return normalizeWorkerReplayTargets(targets);
    return normalizeWorkerReplayTargets(
        targets.filter((target) => !wholeGlyphNames.has(target.glyphName))
    );
}

export function flattenCommittedSemanticEntries(
    entries: ChangeLogEntry[]
): ChangeLogEntry[] {
    const flattened: ChangeLogEntry[] = [];
    for (const entry of entries) {
        if (entry.semanticChangeLogEntries?.length)
            flattened.push(...entry.semanticChangeLogEntries);
        else flattened.push(entry);
    }
    return flattened;
}

export function shouldInvalidateLayoutClosureForCommittedEntries(
    changeLogEntries: ChangeLogEntry[]
): boolean {
    for (const entry of flattenCommittedSemanticEntries(changeLogEntries)) {
        const path = typeof entry.path === 'string' ? entry.path : '';
        const hasReplayTargets =
            normalizeWorkerReplayTargets(entry.workerReplayTargets).length > 0;
        if (!path) continue;
        if (
            entry.transactionLabel === 'Reinterpolate drawing batch sync' &&
            hasReplayTargets
        )
            continue;
        // Component graph additions alter the transitive source glyph closure.
        // Pure component removals (decompose/delete) keep the existing closed
        // set a valid superset (PM-264).
        if (addsComponentReferences(entry)) return true;
        // Visual drawing-scoped paths must NOT invalidate layout closure.
        // This covers outline, anchor, sidebearing, component transforms,
        // guide, and drawing-visual edits that only change data inside the
        // existing closed glyph set.
        if (path.includes('.layers.') || path.includes(':layers.')) continue;
        if (path === 'features' || path.startsWith('features.')) return true;
        if (path.startsWith('glyphs.')) {
            // Glyph-level metrics-key metadata only changes width inheritance
            // formulas. It does not add/remove glyphs from the closed set, so
            // clearing SUBSET_JSON_CACHE would race later editing compiles.
            if (isSidebearingKeyMetadataPath(path)) continue;
            // CW-22: Pure codepoint edits update cmap only and do not alter
            // the transitive glyph layout closure.
            if (path.endsWith('.codepoints') || path.endsWith(':codepoints'))
                continue;
            // PM-332 / PM-343: Pure glyph-root add/remove without component
            // references cannot expand the transitive closure of any existing
            // subset (features edits hit line 213; Rust checks subset/topology/FEA
            // independently).
            if (
                (entry.op === 'add' || entry.op === 'remove') &&
                getPathSegments(path).length === 2
            ) {
                continue;
            }
            return true;
        }
    }
    return false;
}

/**
 * GUI-complete packets must carry replay targets that claim the operation's own
 * glyph.
 */
export function operationCarriesCompleteGuiReplayTargets(
    operation: TransactionBufferedOperation
): boolean {
    const applyPath = operation.applyPath ?? operation.path;
    const replayTargets = normalizeWorkerReplayTargets(
        operation.workerReplayTargets
    );
    if (!replayTargets.length) return false;
    const glyphName = deriveGlyphName(applyPath);
    const drawingId = deriveDrawingId(applyPath);
    if (!glyphName || !drawingId) return false;
    return replayTargets.some((target) => target.glyphName === glyphName);
}

/**
 * Cascade producers that stamp multi-target workerReplayTargets must also
 * write at least one claimed downstream drawing in the same transaction.
 */
export function operationsIncludeSnapshotsForClaimedCascade(
    operations: TransactionBufferedOperation[]
): boolean {
    const replayTargets = normalizeWorkerReplayTargets(
        operations.flatMap((op) => op.workerReplayTargets || [])
    );
    if (replayTargets.length <= 1) return true;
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
        if (!glyphName || !drawingId) return false;
        const targetKey = getDrawingTouchKey(glyphName, drawingId);
        return (
            !!targetKey &&
            replayTargetKeys.has(targetKey) &&
            !sourceTargetKeys.has(targetKey)
        );
    });
}

export function pathTouchesRtlKerningFormatSpecific(path: string): boolean {
    const segments = getPathSegments(path);
    if (segments[0] !== 'format_specific' || segments.length < 2) return false;
    const rest = segments.slice(1).join('.');
    return (
        rest === 'com.schriftgestalt.Glyphs.kerningRTL' ||
        rest.startsWith('com.schriftgestalt.Glyphs.kerningRTL.')
    );
}

export function pathTouchesGlyphOrDrawing(path: string): boolean {
    return (
        path === 'glyphs' ||
        path.startsWith('glyphs.') ||
        path.includes('.layers.') ||
        path.includes(':layers.')
    );
}

export function kerningHintFromPath(path: string): CommittedCompileEditType {
    if (isKerningGroupPath(path)) return 'kerning-groups';
    if (isStationKerningPath(path) || pathTouchesRtlKerningFormatSpecific(path))
        return 'kerning-value';
    return null;
}

export function packetMixesKerningAndGlyphEdits(
    entries: ChangeLogEntry[]
): boolean {
    let hasKerningChange = false;
    let hasGlyphOrDrawingChange = false;
    for (const entry of entries) {
        const path = entry.path ?? '';
        if (
            entry.compileEditType === 'kerning-value' ||
            entry.compileEditType === 'kerning-groups' ||
            kerningHintFromPath(path)
        )
            hasKerningChange = true;
        if (pathTouchesGlyphOrDrawing(path)) hasGlyphOrDrawingChange = true;
        if (hasKerningChange && hasGlyphOrDrawingChange) return true;
    }
    return false;
}

export function isEditorTabsFormatSpecificPath(
    path: string | undefined
): boolean {
    if (!path) return false;
    const segments = getPathSegments(path);
    if (segments[0] !== 'format_specific' || segments.length < 2) return false;
    const rest = segments.slice(1).join('.');
    return (
        rest === 'com.counterpunch.tabs' ||
        rest.startsWith('com.counterpunch.tabs.') ||
        rest === 'com.schriftgestalt.Glyphs.displayStrings' ||
        rest.startsWith('com.schriftgestalt.Glyphs.displayStrings.')
    );
}

export function collectNonGlyphChangeHints(
    entries: ChangeLogEntry[]
): NonGlyphChangeHint[] {
    const hints = new Set<NonGlyphChangeHint>();
    for (const entry of flattenCommittedSemanticEntries(entries)) {
        const path = entry.path ?? '';
        const isStationGuidePath =
            path.startsWith('masters.') &&
            (() => {
                const segs = path.split('.');
                return segs.length >= 3 && segs[2] === 'guides';
            })();
        if (
            path === 'glyphRevisions' ||
            path.startsWith('glyphRevisions.') ||
            path === FONT_DEPS_ENTRY_PATH ||
            isStationGuidePath ||
            isEditorTabsFormatSpecificPath(path) ||
            entry.compileChangeSource === 'editor-tabs' ||
            entry.compileChangeSource === 'editor-tabs-passive'
        ) {
            // The worker still applies it, so its copy has no gap; no
            // compile cache reads these keys.
            hints.add('cache-neutral');
            continue;
        }
        const pathKerningHint = kerningHintFromPath(path);
        const kerningEditType =
            pathKerningHint ??
            (entry.compileEditType === 'kerning-value' ||
            entry.compileEditType === 'kerning-groups'
                ? entry.compileEditType
                : null);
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
            if (topLevelKey && topLevelKey !== 'glyphs')
                hints.add(`top-level:${topLevelKey}`);
        }
    }
    return [...hints];
}

export function isDirectSidebearingTransactionLabel(
    transactionLabel: string | null | undefined
): boolean {
    return (
        transactionLabel === 'Set LSB' ||
        transactionLabel === 'Set RSB' ||
        transactionLabel === 'Set sidebearing'
    );
}

export function isSidebearingKeyCommittedEntry(entry: ChangeLogEntry): boolean {
    const label = (entry.transactionLabel ?? '').toLowerCase();
    if (!label.includes('sidebearing')) return false;
    const path = entry.path ?? '';
    return (
        entry.visualAnchorSide === 'left' ||
        entry.visualAnchorSide === 'right' ||
        path.includes('.layers.') ||
        path.includes(':layers.') ||
        isSidebearingKeyMetadataPath(path)
    );
}

export function isExplicitSidebearingCompileSource(
    source: string | null | undefined
): boolean {
    return (
        source === 'mouse-drag-sidebearing' || source === 'keyboard-sidebearing'
    );
}

export function isIdleSidebearingLockEntry(entry: ChangeLogEntry): boolean {
    return (
        isDirectSidebearingTransactionLabel(entry.transactionLabel) ||
        isSidebearingKeyCommittedEntry(entry) ||
        isExplicitSidebearingCompileSource(entry.editSource) ||
        isExplicitSidebearingCompileSource(entry.compileChangeSource)
    );
}

export function hasSidebearingVisualAnchor(entries: ChangeLogEntry[]): boolean {
    return flattenCommittedSemanticEntries(entries).some(
        isIdleSidebearingLockEntry
    );
}

export function isDirectSidebearingUndoRedo(
    historyItem: HistoryStackItem | null
): boolean {
    return (
        isDirectSidebearingTransactionLabel(historyItem?.transactionLabel) ||
        hasSidebearingVisualAnchor(historyItem?.entries ?? [])
    );
}

export function isUndoRedoCommittedPacket(entries: ChangeLogEntry[]): boolean {
    return entries.some(
        (entry) =>
            entry.historyAction === 'undo' || entry.historyAction === 'redo'
    );
}

export function hasLocalLiveAdvancePreview(entries: ChangeLogEntry[]): boolean {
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
export function shouldApplyCommittedLiveAdvanceRefresh(
    editType: CommittedCompileEditType
): boolean {
    return editType === 'outline';
}

export function committedPacketLocksKerningPair(
    entries: ChangeLogEntry[]
): boolean {
    return flattenCommittedSemanticEntries(entries).some(
        (entry) =>
            entry.compileEditType === 'kerning-value' ||
            entry.compileEditType === 'kerning-groups' ||
            entry.compileChangeSource === 'keyboard-kerning-value' ||
            isStationKerningPath(entry.path)
    );
}

export function collectChangedGlyphNamesFromEntries(
    entries: ChangeLogEntry[]
): Set<string> {
    const changedGlyphNames = new Set<string>();
    for (const entry of entries) {
        for (const target of normalizeWorkerReplayTargets(
            entry.workerReplayTargets
        )) {
            if (target.glyphName) changedGlyphNames.add(target.glyphName);
        }
    }
    const entryPaths = entries
        .map((e) => e.path)
        .filter((p): p is string => !!p);
    for (const glyphName of deriveGlyphNamesFromPaths(entryPaths))
        changedGlyphNames.add(glyphName);
    return changedGlyphNames;
}

export function entryChangesGlyphListIdentity(
    entry: ChangeLogEntry,
    options?: { includeGlyphOrder?: boolean }
): boolean {
    const path = getPathSegments(entry.path);
    if (options?.includeGlyphOrder === true && path[0] === 'glyphOrder')
        return true;
    return (
        path[0] === 'glyphs' &&
        (path.length === 1 ||
            path[2] === 'name' ||
            (path.length === 2 &&
                (entry.op === 'add' || entry.op === 'remove')))
    );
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
    'codepointIndex',
    'glyphOrder',
    'custom_ot_values',
    FONT_DEPS_ENTRY_PATH
]);

const OVERVIEW_OUTLINE_UNAFFECTED_STATION_FIELDS = new Set([
    'name',
    'guides',
    'format_specific'
]);

function formatSpecificObjectTouchesInktrap(value: unknown): boolean {
    if (!isRecord(value)) return false;
    return (
        Object.prototype.hasOwnProperty.call(
            value,
            'com.counterpunch.inktraps'
        ) ||
        Object.prototype.hasOwnProperty.call(
            value,
            'com.schriftgestalt.Glyphs.userData'
        )
    );
}

function entryTouchesInktrapFormatSpecific(
    segments: string[],
    entry: ChangeLogEntry
): boolean {
    if (segments[0] !== 'format_specific') return false;
    if (segments.length >= 2) {
        const rest = segments.slice(1).join('.');
        return (
            rest === 'com.counterpunch.inktraps' ||
            rest.startsWith('com.counterpunch.inktraps.') ||
            rest === 'com.schriftgestalt.Glyphs.userData' ||
            rest.startsWith('com.schriftgestalt.Glyphs.userData.')
        );
    }
    // PM-310: Whole-object `font.format_specific = fs` assignments (including
    // `setInktrapConfig` and remote `font-core` syncedEntries) emit
    // `path === 'format_specific'` (`segments.length === 1`). Treat as
    // inktrap-affecting unless both sides are inspectable objects and neither
    // carries inktrap keys.
    const oldVal = historyReplayValue(entry, 'undo');
    const newVal = historyReplayValue(entry, 'redo');
    const oldObj = isRecord(oldVal) ? oldVal : null;
    const newObj = isRecord(newVal) ? newVal : null;
    if (!oldObj && !newObj) return true;
    return (
        formatSpecificObjectTouchesInktrap(oldObj) ||
        formatSpecificObjectTouchesInktrap(newObj)
    );
}

/**
 * A committed entry whose change cannot alter any glyph's rendered overview
 * outline or tile membership (kerning, kern groups, font metadata, features,
 * instances, glyph catalog metadata, or station name/guides/format_specific).
 */
export function isOverviewOutlineUnaffectedEntry(
    entry: ChangeLogEntry
): boolean {
    const semantic = entry.semanticChangeLogEntries;
    if (semantic?.length)
        return semantic.every(isOverviewOutlineUnaffectedEntry);
    const path = entry.path ?? '';
    if (!path) return false;
    if (isStationKerningPath(path) || isKerningGroupPath(path)) return true;
    const segments = getPathSegments(path);
    if (!segments.length) return false;
    // PM-296 / PM-310: Automatic Inktraps settings live under font
    // `format_specific` (`com.counterpunch.inktraps` /
    // `com.schriftgestalt.Glyphs.userData`) and directly change compiled glyph
    // outlines on overview & canvas.
    if (
        segments[0] === 'format_specific' &&
        entryTouchesInktrapFormatSpecific(segments, entry)
    )
        return false;
    if (OVERVIEW_OUTLINE_UNAFFECTED_ROOTS.has(segments[0])) return true;
    if (
        segments[0] === 'masters' &&
        segments.length >= 3 &&
        OVERVIEW_OUTLINE_UNAFFECTED_STATION_FIELDS.has(segments[2])
    )
        return true;
    // PM-7: Metadata-only glyph edits (codepoints, production_name, note) do
    // not alter rendered overview outlines or tile membership.
    if (
        segments[0] === 'glyphs' &&
        segments.length >= 3 &&
        (segments[2] === 'codepoints' ||
            segments[2] === 'production_name' ||
            segments[2] === 'note')
    )
        return true;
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
    if (!entries.length) return true;
    return entries.some((entry) => {
        if (entry.glyphRenames?.length) return true;
        if (entry.semanticChangeLogEntries?.length) {
            return syncedEntriesTouchGlyphTopology(
                entry.semanticChangeLogEntries
            );
        }
        const path = entry.path ?? '';
        if (!path) return true;
        const segments = getPathSegments(path);
        if (!segments.length) return true;
        const root = segments[0];
        if (root === 'font' || root === 'glyphOrder' || root === 'glyphCatalog')
            return true;
        if (root !== 'glyphs') return false;
        if (segments.length <= 2) return true;
        if (segments[2] === 'name') return true;
        if (segments[2] === 'layers') {
            if (segments.length <= 4) return true;
            const drawingField = segments[4];
            if (
                drawingField === 'shapes' ||
                drawingField === DRAWING_SHAPE_DATA_KEY ||
                drawingField === 'shapeOrder'
            )
                return true;
        }
        return false;
    });
}

function getComponentRefFromShape(value: unknown): string | null {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return null;
    const record = value as Record<string, unknown>;
    if (typeof record.reference === 'string') return record.reference;
    const nested = record.Component as Record<string, unknown> | undefined;
    return typeof nested?.reference === 'string' ? nested.reference : null;
}

function collectComponentRefSetFromShapes(shapes: unknown): Set<string> {
    const refs = new Set<string>();
    if (!Array.isArray(shapes)) return refs;
    for (const shape of shapes) {
        const ref = getComponentRefFromShape(shape);
        if (ref !== null) refs.add(ref);
    }
    return refs;
}

function refSetsDiffer(a: Set<string>, b: Set<string>): boolean {
    if (a.size !== b.size) return true;
    for (const ref of a) {
        if (!b.has(ref)) return true;
    }
    return false;
}

function hasAddedRef(oldRefs: Set<string>, newRefs: Set<string>): boolean {
    for (const ref of newRefs) {
        if (!oldRefs.has(ref)) return true;
    }
    return false;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function collectComponentRefSetFromGlyph(value: unknown): Set<string> {
    const refs = new Set<string>();
    if (!isPlainObject(value) || !Array.isArray(value.layers)) return refs;
    for (const layer of value.layers) {
        if (!isPlainObject(layer)) continue;
        for (const ref of collectComponentRefSetFromShapes(layer.shapes)) {
            refs.add(ref);
        }
    }
    return refs;
}

/**
 * Shared inspector for whether a committed entry changed or added component
 * references, backing both `changesComponentReferences` and
 * `addsComponentReferences`.
 */
export function inspectComponentReferenceChange(
    entry: ChangeLogEntry
): ComponentReferenceInspection {
    const segments = getPathSegments(entry.path);
    const oldVal = unpackReplayValue(entry.replayOldValue ?? entry.oldValue);
    const newVal = unpackReplayValue(entry.replayNewValue ?? entry.newValue);
    // 2-segment glyph snapshot: glyphs.<name>
    if (segments.length === 2 && segments[0] === 'glyphs') {
        const oldRefs = collectComponentRefSetFromGlyph(oldVal);
        const newRefs = collectComponentRefSetFromGlyph(newVal);
        const changed = refSetsDiffer(oldRefs, newRefs);
        const added = isPlainObject(newVal)
            ? isPlainObject(oldVal)
                ? hasAddedRef(oldRefs, newRefs)
                : newRefs.size > 0
            : false;
        return { changed, added };
    }
    // 4-segment drawing snapshot: glyphs.<name>.layers.<id>
    if (
        segments.length === 4 &&
        segments[0] === 'glyphs' &&
        segments[2] === 'layers'
    ) {
        const oldShapes = isPlainObject(oldVal) ? oldVal.shapes : undefined;
        const newShapes = isPlainObject(newVal) ? newVal.shapes : undefined;
        const oldRefs = collectComponentRefSetFromShapes(oldShapes);
        const newRefs = collectComponentRefSetFromShapes(newShapes);
        const changed = refSetsDiffer(oldRefs, newRefs);
        const added = isPlainObject(newVal)
            ? isPlainObject(oldVal)
                ? hasAddedRef(oldRefs, newRefs)
                : newRefs.size > 0
            : false;
        return { changed, added };
    }
    const shapeContainerIndex = segments.findIndex(
        (segment) => segment === 'shapes' || segment === DRAWING_SHAPE_DATA_KEY
    );
    if (shapeContainerIndex < 0) return { changed: false, added: false };
    const tail = segments.slice(shapeContainerIndex + 1);
    // 5-segment shapes array replacement: glyphs.<name>.layers.<id>.shapes
    if (tail.length === 0) {
        const oldRefs = collectComponentRefSetFromShapes(oldVal);
        const newRefs = collectComponentRefSetFromShapes(newVal);
        const changed = refSetsDiffer(oldRefs, newRefs);
        if (Array.isArray(oldVal) && Array.isArray(newVal)) {
            return { changed, added: hasAddedRef(oldRefs, newRefs) };
        }
        if (newVal === undefined || newVal === null) {
            return { changed, added: false };
        }
        return { changed, added: changed };
    }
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
        return { changed: true, added: true };
    }
    if (tail.length !== 1) return { changed: false, added: false };
    const oldRef = getComponentRefFromShape(oldVal);
    const newRef = getComponentRefFromShape(newVal);
    return {
        changed: oldRef !== null || newRef !== null,
        added: newRef !== null && newRef !== oldRef
    };
}

/** Detect whether a committed entry changed the component graph of its glyph. */
export function changesComponentReferences(entry: ChangeLogEntry): boolean {
    return inspectComponentReferenceChange(entry).changed;
}

/**
 * True when a committed entry adds a component reference absent from the
 * previous state (or conservatively when payloads are missing / leaf
 * `reference` changed). Pure component removals return `false` (PM-264).
 */
export function addsComponentReferences(entry: ChangeLogEntry): boolean {
    return inspectComponentReferenceChange(entry).added;
}

/**
 * PM-350: Inspect committed entries to determine whether they only touch
 * non-topology paths (or add statically extractable component references).
 *
 * Returns:
 * - `null` if ANY entry invalidates layout closure / sparse topology for a
 *   reason other than adding statically extractable component references on a
 *   glyph (e.g. `features.*`, `axes.*`, `masters.*`, glyph-level metadata like
 *   `codepoints`/`exported`/`category`/`production_name`/`name`, or opaque
 *   component-reference payloads). Callers MUST bump sparse topology version.
 * - `string[]` (deduplicated, possibly empty) of newly added component
 *   reference glyph names when no other topology-invalidating change occurred.
 */
export function collectAddedComponentReferencesForSparseTopology(
    entries: readonly ChangeLogEntry[]
): string[] | null {
    const addedRefs = new Set<string>();
    for (const entry of flattenCommittedSemanticEntries([...entries])) {
        const path = typeof entry.path === 'string' ? entry.path : '';
        if (!path) continue;
        const hasReplayTargets =
            normalizeWorkerReplayTargets(entry.workerReplayTargets).length > 0;
        if (
            entry.transactionLabel === 'Reinterpolate drawing batch sync' &&
            hasReplayTargets
        )
            continue;
        const segments = getPathSegments(path);
        const root = segments[0];
        if (
            root === 'features' ||
            root === 'axes' ||
            root === 'masters' ||
            path === 'features' ||
            path.startsWith('features.')
        ) {
            return null;
        }
        if (root !== 'glyphs') {
            continue;
        }
        const oldVal = unpackReplayValue(
            entry.replayOldValue ?? entry.oldValue
        );
        const newVal = unpackReplayValue(
            entry.replayNewValue ?? entry.newValue
        );
        if (path.includes('.layers.') || path.includes(':layers.')) {
            // 4-segment drawing snapshot: glyphs.<name>.layers.<id>
            if (segments.length === 4 && segments[2] === 'layers') {
                if (isPlainObject(newVal)) {
                    const oldRefs = collectComponentRefSetFromShapes(
                        isPlainObject(oldVal) ? oldVal.shapes : undefined
                    );
                    const newRefs = collectComponentRefSetFromShapes(
                        newVal.shapes
                    );
                    for (const ref of newRefs) {
                        if (!isPlainObject(oldVal) || !oldRefs.has(ref)) {
                            addedRefs.add(ref);
                        }
                    }
                } else if (newVal !== undefined && newVal !== null) {
                    return null;
                }
                continue;
            }
            const shapeContainerIndex = segments.findIndex(
                (segment) =>
                    segment === 'shapes' || segment === DRAWING_SHAPE_DATA_KEY
            );
            if (shapeContainerIndex < 0) continue;
            const tail = segments.slice(shapeContainerIndex + 1);
            // 5-segment shapes array replacement: glyphs.<name>.layers.<id>.shapes
            if (tail.length === 0) {
                if (Array.isArray(newVal)) {
                    const oldRefs = collectComponentRefSetFromShapes(oldVal);
                    const newRefs = collectComponentRefSetFromShapes(newVal);
                    for (const ref of newRefs) {
                        if (!Array.isArray(oldVal) || !oldRefs.has(ref)) {
                            addedRefs.add(ref);
                        }
                    }
                } else if (newVal !== undefined && newVal !== null) {
                    return null;
                }
                continue;
            }
            // Single shape entry: shapes.<idx> or shapeDataById.<id>
            if (tail.length === 1) {
                const oldRef = getComponentRefFromShape(oldVal);
                const newRef = getComponentRefFromShape(newVal);
                if (newRef !== null && newRef !== oldRef) {
                    addedRefs.add(newRef);
                } else if (
                    newVal !== undefined &&
                    newVal !== null &&
                    !isPlainObject(newVal)
                ) {
                    return null;
                }
                continue;
            }
            // Nested shape property: e.g. shapes.<idx>.reference or shapes.<idx>.Component.reference
            if (
                tail.length >= 2 &&
                tail
                    .slice(1)
                    .some(
                        (segment) =>
                            segment === 'reference' || segment === 'Component'
                    )
            ) {
                const last = tail[tail.length - 1];
                if (
                    last === 'reference' &&
                    typeof newVal === 'string' &&
                    newVal.length > 0
                ) {
                    if (newVal !== oldVal) addedRefs.add(newVal);
                    continue;
                }
                if (
                    last === 'Component' &&
                    isPlainObject(newVal) &&
                    typeof newVal.reference === 'string' &&
                    newVal.reference.length > 0
                ) {
                    const oldCompRef =
                        isPlainObject(oldVal) &&
                        typeof oldVal.reference === 'string'
                            ? oldVal.reference
                            : null;
                    if (newVal.reference !== oldCompRef) {
                        addedRefs.add(newVal.reference);
                    }
                    continue;
                }
                // Cannot statically extract the added reference name.
                return null;
            }
            continue;
        }
        // Glyph-level / glyph-root paths (non-layer)
        if (isSidebearingKeyMetadataPath(path)) continue;
        if (
            (entry.op === 'add' || entry.op === 'remove') &&
            segments.length === 2
        ) {
            if (entry.op === 'add') {
                if (isPlainObject(newVal)) {
                    for (const ref of collectComponentRefSetFromGlyph(newVal)) {
                        addedRefs.add(ref);
                    }
                } else if (newVal !== undefined && newVal !== null) {
                    return null;
                }
            }
            continue;
        }
        // Any other glyph-level metadata (codepoints, exported, category,
        // production_name, name, etc.) invalidates sparse topology.
        return null;
    }
    return [...addedRefs];
}

/** Detect Font Info / model axis topology edits that require slider rebuild. */
export function committedEntriesTouchAxes(entries: ChangeLogEntry[]): boolean {
    return flattenCommittedSemanticEntries(entries).some((entry) => {
        const path = entry.path ?? '';
        return path === 'axes' || path.startsWith('axes.');
    });
}

export function entriesTouchMasters(entries: ChangeLogEntry[]): boolean {
    return entries.some((entry) => {
        if (entry.semanticChangeLogEntries?.length)
            return entriesTouchMasters(entry.semanticChangeLogEntries);
        const segments = getPathSegments(entry.path ?? '');
        return segments[0] === 'masters';
    });
}

export function entriesTouchMasterLocationOrTopology(
    entries: ChangeLogEntry[]
): boolean {
    return entries.some((entry) => {
        if (entry.semanticChangeLogEntries?.length)
            return entriesTouchMasterLocationOrTopology(
                entry.semanticChangeLogEntries
            );
        const segments = getPathSegments(entry.path ?? '');
        return (
            segments[0] === 'masters' &&
            (segments.length <= 2 || segments[2] === 'location')
        );
    });
}

export function entriesTouchOnlyGlyphs(entries: ChangeLogEntry[]): boolean {
    if (entries.length === 0) return false;
    return entries.every((entry) => {
        if (entry.glyphRenames?.length) return false;
        if (entry.semanticChangeLogEntries?.length)
            return entriesTouchOnlyGlyphs(entry.semanticChangeLogEntries);
        const segments = getPathSegments(entry.path ?? '');
        return segments.length >= 2 && segments[0] === 'glyphs';
    });
}

function isBackgroundDrawingRootEntry(
    entry: ChangeLogEntry,
    segments: string[],
    fontModel?: Font | null
): boolean {
    if (
        segments.length !== 4 ||
        segments[0] !== 'glyphs' ||
        segments[2] !== 'layers'
    )
        return false;
    if (
        (isRecord(entry.oldValue) && entry.oldValue.is_background === true) ||
        (isRecord(entry.newValue) && entry.newValue.is_background === true)
    )
        return true;
    // If both snapshots are present and explicitly non-background, avoid
    // hitting the RustDoc proxy via `findGlyph().findDrawingById()`.
    if (
        (entry.oldValue === undefined || isRecord(entry.oldValue)) &&
        (entry.newValue === undefined || isRecord(entry.newValue)) &&
        (isRecord(entry.oldValue) || isRecord(entry.newValue))
    ) {
        return false;
    }
    return (
        fontModel?.findGlyph?.(segments[1])?.findDrawingById?.(segments[3])
            ?.is_background === true
    );
}

/**
 * PM-10: Return true only when every semantic entry in `entries` touches
 * exclusively background drawings (or a foreground drawing's
 * `background_layer_id` link, or a glyph's `layerOrder` accompanied by a
 * background drawing add/remove). Background drawings are never compiled into
 * the editing/export font binary, so edits that touch only background drawings
 * can skip font compilation while still syncing to the worker for export and
 * repainting the canvas overlay.
 */
export function entriesTouchOnlyBackgroundDrawings(
    entries: ChangeLogEntry[],
    fontModel?: Font | null
): boolean {
    const flatEntries = flattenCommittedSemanticEntries(entries);
    if (flatEntries.length === 0) return false;
    let hasBackgroundDrawingAddOrRemove = false;
    let hasLayerOrder = false;
    for (const entry of flatEntries) {
        if (entry.glyphRenames?.length) return false;
        const path = typeof entry.path === 'string' ? entry.path : '';
        if (!path) return false;
        const segments = getPathSegments(path);
        if (
            segments.length >= 4 &&
            segments[0] === 'glyphs' &&
            segments[2] === 'layers'
        ) {
            if (isBackgroundDrawingRootEntry(entry, segments, fontModel)) {
                hasBackgroundDrawingAddOrRemove = true;
                continue;
            }
            if (segments.length === 5 && segments[4] === 'background_layer_id')
                continue;
            if (
                segments.length > 4 &&
                fontModel
                    ?.findGlyph?.(segments[1])
                    ?.findDrawingById?.(segments[3])?.is_background === true
            )
                continue;
            return false;
        }
        if (
            segments.length === 3 &&
            segments[0] === 'glyphs' &&
            segments[2] === 'layerOrder'
        ) {
            hasLayerOrder = true;
            continue;
        }
        return false;
    }
    if (hasLayerOrder && !hasBackgroundDrawingAddOrRemove) return false;
    return true;
}
