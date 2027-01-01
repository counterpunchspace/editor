import {
    METRICS_KEY_FIELDS,
    cloneJsonValue,
    isDeepEqual
} from '../babelfont-model';
import {
    createSyntheticOperationsFromRustDocHandles,
    type SyntheticChangeOperation
} from '../python-post-execution';
import {
    closeRustDoc,
    copyRustDoc,
    createRustDocRootView,
    getRustDocBackend,
    getRustReferencingGlyphCandidates,
    isSandboxWriteGuardActive,
    reorderRustGlyphs,
    restoreRustDocFromHandle
} from '../rust-doc-store';
import { renamesIn } from '../storable-operations';
import { isPlainObject } from '../yjs-prelim';
import type { FontDiff } from './font-diff-model';
import {
    keysOfList,
    mergeOrder,
    mergeValue,
    type MergeConflict
} from './three-way-merge';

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

/** What is where in the font the operations are for. */
class FontView {
    readonly root: Record<string, unknown>;
    private places: {
        byName: Map<string, number>;
        byId: Map<unknown, number>;
    } | null = null;

    constructor(handle: number) {
        this.root = createRustDocRootView(handle) as Record<string, unknown>;
    }

    get glyphs(): unknown[] {
        return Array.isArray(this.root.glyphs) ? this.root.glyphs : [];
    }

    /** After glyphs went, moved or changed names. */
    forgetPlaces(): void {
        this.places = null;
    }

    private get glyphPlaces() {
        if (!this.places) {
            this.places = { byName: new Map(), byId: new Map() };
            this.glyphs.forEach((glyph, place) => this.place(glyph, place));
        }
        return this.places;
    }

    private place(glyph: unknown, place: number): void {
        if (!isPlainObject(glyph)) return;
        this.places!.byName.set(String(glyph.name), place);
        if (glyph.id) this.places!.byId.set(glyph.id, place);
    }

    /** Every glyph’s name with its place. */
    get glyphNames(): ReadonlyMap<string, number> {
        return this.glyphPlaces.byName;
    }

    addGlyph(glyph: unknown): void {
        void this.glyphPlaces;
        this.place(glyph, this.glyphs.push(glyph) - 1);
    }

    /** Only the glyphs at these places, in this order. */
    keepGlyphs(places: readonly number[]): void {
        const { glyphs } = this;
        if (!reorderRustGlyphs(glyphs, [...places]))
            this.root.glyphs = places.map((place) =>
                cloneJsonValue(glyphs[place])
            );
        this.forgetPlaces();
    }

    removeGlyphs(places: readonly number[]): void {
        if (!places.length) return;
        const gone = new Set(places);
        this.keepGlyphs(
            [...this.glyphs.keys()].filter((place) => !gone.has(place))
        );
    }

    /**
     * The glyph with this id, whatever its name; else the one so named, if
     * that isn’t known to be another glyph.
     */
    placeOfGlyph(name: string, id?: string): number {
        const { byName, byId } = this.glyphPlaces;
        const named = byName.get(name) ?? -1;
        if (!id) return named;
        const place = byId.get(id);
        if (place !== undefined) return place;
        return named >= 0 && !(this.glyphs[named] as { id?: unknown }).id
            ? named
            : -1;
    }

    /**
     * Where the value is now; null when the glyph, drawing or feature it is
     * in is gone.
     */
    locate(
        operation: Pick<
            SyntheticChangeOperation,
            'path' | 'glyphId' | 'featureKey'
        >
    ): (string | number)[] | null {
        const path = [...operation.path];
        if (path[0] === 'glyphs' && typeof path[1] === 'string') {
            const place = this.placeOfGlyph(path[1], operation.glyphId);
            if (place < 0) return null;
            path[1] = place;
            if (path[2] === 'layers' && typeof path[3] === 'string') {
                const glyph = this.glyphs[place] as Record<string, unknown>;
                const drawings = Array.isArray(glyph.layers)
                    ? glyph.layers
                    : [];
                const index = drawings.findIndex(
                    (drawing) =>
                        isPlainObject(drawing) && drawing.id === path[3]
                );
                if (index < 0) return null;
                path[3] = index;
            }
        } else if (
            path[0] === 'features' &&
            path[1] === 'features' &&
            typeof path[2] === 'number' &&
            operation.featureKey
        ) {
            const features = (
                this.root.features as Record<string, unknown> | undefined
            )?.features;
            const keys = Array.isArray(features)
                ? keysOfList(['features', 'features'], cloneJsonValue(features))
                : null;
            const index = keys?.indexOf(operation.featureKey) ?? -1;
            if (index < 0) return null;
            path[2] = index;
        }
        return path;
    }

    read(path: readonly (string | number)[]): unknown {
        let cursor: unknown = this.root;
        for (const segment of path) {
            if (cursor == null || typeof cursor !== 'object') return undefined;
            cursor = (cursor as Record<string | number, unknown>)[segment];
        }
        return cursor;
    }

    write(path: readonly (string | number)[], value: unknown): void {
        let cursor = this.root as Record<string | number, unknown>;
        path.slice(0, -1).forEach((segment, index) => {
            if (cursor[segment] == null) {
                if (value === undefined) return;
                cursor[segment] = typeof path[index + 1] === 'number' ? [] : {};
            }
            cursor = cursor[segment] as Record<string | number, unknown>;
        });
        const last = path[path.length - 1]!;
        if (value !== undefined) cursor[last] = value;
        else if (Array.isArray(cursor) && typeof last === 'number')
            cursor.splice(last, 1);
        else delete cursor[last];
    }
}

/**
 * Resolve a synthetic operation path (which keys `glyphs` by name and `layers`
 * by id) against a `RustDoc` root view, returning the current value at that path.
 */
export function readKeyedPathFromRustDoc(
    handle: number,
    path: readonly (string | number)[]
): unknown {
    const view = new FontView(handle);
    const at = view.locate({ path: [...path] });
    return at ? view.read(at) : undefined;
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

const CHANGED_SINCE =
    'Modified in the live font since the staged copy was created.';
const GONE =
    'Deleted in the live font since the staged copy was created. It stays deleted.';
const ADDED_TOO = 'Added concurrently in the live font with a different value.';

type FoundConflict = MergeConflict & { opIndex: number; reason: string };

/** A glyph or drawing is there or it isn’t; its parts don’t merge with that. */
function isWholeItem(path: readonly (string | number)[]): boolean {
    return (
        path[0] === 'glyphs' &&
        (path.length === 2 || (path.length === 4 && path[2] === 'layers'))
    );
}

/** The old places of `keys` in their new order; null when that is the same. */
function reordered(
    keys: readonly string[],
    before: unknown,
    after: unknown
): number[] | null {
    if (!Array.isArray(before) || !Array.isArray(after)) return null;
    const was = new Set(before);
    const added = new Set(after.filter((key) => !was.has(key)));
    const order = mergeOrder(
        // What these operations added stands at the end, not at its place.
        keys.filter((key) => !added.has(key)),
        before.map(String),
        after.map(String)
    );
    const places = new Map(keys.map((key, index) => [key, index]));
    const next = order.flatMap((key) => places.get(key) ?? []);
    return next.length !== keys.length ||
        next.every((place, index) => place === index)
        ? null
        : next;
}

/** Names of glyphs that are gone, where the live font still uses them. */
function followRenames(view: FontView, renames: Map<string, string>): void {
    const gone = new Map(
        [...renames].filter(([oldName]) => !view.glyphNames.has(oldName))
    );
    if (!gone.size) return;
    const wasm = getRustDocBackend();
    const renamesJson = JSON.stringify(Object.fromEntries(gone));
    const follow = (name: string) => gone.get(name) ?? name;
    const update = (
        path: (string | number)[],
        change: (value: any) => void
    ) => {
        const before = view.read(path);
        if (before == null) return;
        const next = cloneJsonValue(before);
        change(next);
        if (!isDeepEqual(before, next)) view.write(path, next);
    };
    const followKeys = (owner: Record<string, unknown>) => {
        const keys = owner.format_specific;
        if (!isPlainObject(keys)) return;
        for (const field of METRICS_KEY_FIELDS)
            if (
                typeof keys[field] === 'string' &&
                wasm.core_rewrite_metrics_key_for_rename
            )
                keys[field] = wasm.core_rewrite_metrics_key_for_rename(
                    keys[field],
                    renamesJson
                );
    };
    const candidates = getRustReferencingGlyphCandidates(
        view.root,
        gone.keys()
    );
    view.glyphNames.forEach((index, name) => {
        if (candidates && !candidates.has(name)) return;
        update(['glyphs', index], (glyph) => {
            followKeys(glyph);
            for (const drawing of glyph.layers ?? []) {
                followKeys(drawing);
                for (const shape of drawing.shapes ?? [])
                    if (typeof shape.reference === 'string')
                        shape.reference = follow(shape.reference);
            }
        });
    });
    update(['masters'], (stations) => {
        for (const station of stations)
            for (const field of ['kerning', 'kerning_rtl']) {
                if (!isPlainObject(station[field])) continue;
                station[field] = Object.fromEntries(
                    Object.entries(station[field]).map(([pair, value]) => [
                        pair.split(':').map(follow).join(':'),
                        value
                    ])
                );
            }
    });
    for (const groups of ['first_kern_groups', 'second_kern_groups'])
        update([groups], (lists) => {
            for (const name of Object.keys(lists))
                lists[name] = lists[name].map(follow);
        });
    update(['features'], (features) => {
        const followCode = (item: any) => {
            if (item?.code && wasm.core_rewrite_feature_code_for_rename)
                item.code = wasm.core_rewrite_feature_code_for_rename(
                    item.code,
                    renamesJson
                );
        };
        for (const [, code] of features.features ?? []) followCode(code);
        for (const part of ['classes', 'prefixes'])
            Object.values(features[part] ?? {}).forEach(followCode);
    });
}

/**
 * Add what `operations` changed to the font at `handle`, and say where that
 * font had changed the same.
 */
function mergeOperations(
    handle: number,
    operations: readonly SyntheticChangeOperation[]
): FoundConflict[] {
    const view = new FontView(handle);
    const found: FoundConflict[] = [];
    const places = new Map(operations.map((op, index) => [op, index]));
    const removed: number[] = [];
    const report = (
        operation: SyntheticChangeOperation,
        conflict: MergeConflict,
        reason = CHANGED_SINCE
    ) => found.push({ ...conflict, opIndex: places.get(operation)!, reason });
    const whole = (operation: SyntheticChangeOperation, live: unknown) => ({
        path: operation.path,
        before: operation.oldValue,
        live,
        after: operation.newValue
    });
    const merge = (
        operation: SyntheticChangeOperation,
        path: readonly (string | number)[],
        at: (string | number)[],
        before: unknown,
        after: unknown
    ) => {
        const live = cloneJsonValue(view.read(at));
        const conflicts: MergeConflict[] = [];
        const next = mergeValue(path, live, before, after, conflicts);
        for (const conflict of conflicts)
            report(
                operation,
                conflict,
                conflict.before === undefined ? ADDED_TOO : CHANGED_SINCE
            );
        if (!isDeepEqual(live, next)) view.write(at, next);
    };

    const renames = renamesIn(operations);
    const renamed = new Set(
        renames.flatMap(({ removal, addition }) => [removal, addition])
    );
    const newNames = new Map(
        renames.map(({ oldName, newName }) => [oldName, newName])
    );
    const applyOne = (operation: SyntheticChangeOperation) => {
        const { path, oldValue, newValue } = operation;
        if (path.length === 1 && path[0] === 'glyphOrder') {
            const next = reordered(
                view.glyphs.map((glyph) => String((glyph as any).name)),
                (oldValue as string[]).map(
                    (name) => newNames.get(name) ?? name
                ),
                newValue
            );
            if (next) view.keepGlyphs(next);
            return;
        }
        // A glyph deleted and made again stays where it is.
        const first =
            operation.op === 'add' && path.length === 2
                ? remade.get(path[1])
                : undefined;
        const at = view.locate(first ?? operation);
        if (
            path[0] === 'glyphs' &&
            path.length === 3 &&
            path[2] === 'layerOrder'
        ) {
            const drawings = at && [...at.slice(0, 2), 'layers'];
            const list = drawings && view.read(drawings);
            const next =
                Array.isArray(list) &&
                reordered(
                    list.map((drawing) => String(drawing?.id)),
                    oldValue,
                    newValue
                );
            if (next)
                view.write(
                    drawings!,
                    next.map((place) => cloneJsonValue(list[place]))
                );
            return;
        }
        if (isWholeItem(path)) {
            const live = at ? cloneJsonValue(view.read(at)) : undefined;
            if (operation.op === 'remove') {
                if (!at) return;
                if (!isDeepEqual(live, oldValue))
                    report(operation, whole(operation, live));
                if (path.length === 2) removed.push(at[1] as number);
                else view.write(at, undefined);
            } else if (at) {
                if (isDeepEqual(live, newValue)) return;
                const before = first ? first.oldValue : oldValue;
                if (!isDeepEqual(live, before))
                    report(
                        operation,
                        { ...whole(operation, live), before },
                        before === undefined ? ADDED_TOO : CHANGED_SINCE
                    );
                // The documents keep an item under its id.
                const id = (live as { id?: unknown }).id;
                view.write(at, {
                    ...(cloneJsonValue(newValue) as object),
                    ...(id === undefined ? {} : { id })
                });
            } else if (oldValue !== undefined) {
                report(operation, whole(operation, live), GONE);
            } else if (path.length === 4) {
                const glyph = view.placeOfGlyph(
                    String(path[1]),
                    operation.glyphId
                );
                if (glyph < 0) report(operation, whole(operation, live), GONE);
                else {
                    const owner = view.glyphs[glyph] as Record<string, unknown>;
                    if (!Array.isArray(owner.layers)) owner.layers = [];
                    (owner.layers as unknown[]).push(cloneJsonValue(newValue));
                }
            } else view.addGlyph(cloneJsonValue(newValue));
            return;
        }
        if (!at) {
            report(operation, whole(operation, undefined), GONE);
            return;
        }
        merge(operation, path, at, oldValue, newValue);
    };

    const isGlyphRemoval = ({ op, path }: SyntheticChangeOperation) =>
        op === 'remove' && path[0] === 'glyphs' && path.length === 2;
    const others = operations.filter((operation) => !renamed.has(operation));
    const remade = new Map(
        others
            .filter(isGlyphRemoval)
            .map((removal) => [removal.path[1], removal])
    );
    const added = new Set(
        others
            .filter(({ op, path }) => op === 'add' && path.length === 2)
            .map(({ path }) => path[1])
    );
    for (const [name, removal] of remade)
        if (!added.has(name)) {
            applyOne(removal);
            remade.delete(name);
        }
    view.removeGlyphs(removed);
    // All at once: two glyphs can swap their names.
    const targets = renames.map(({ removal, oldName }) =>
        view.placeOfGlyph(oldName, (removal.oldValue as { id: string }).id)
    );
    const isTarget = new Set(targets);
    const evicted: number[] = [];
    renames.forEach(({ removal, addition, newName }, index) => {
        const target = targets[index]!;
        if (target < 0) {
            report(removal, whole(removal, undefined), GONE);
            return;
        }
        const taken = view.placeOfGlyph(newName);
        if (taken >= 0 && !isTarget.has(taken)) {
            report(
                addition,
                whole(addition, cloneJsonValue(view.glyphs[taken])),
                ADDED_TOO
            );
            evicted.push(taken);
        }
        merge(
            addition,
            ['glyphs', newName],
            ['glyphs', target],
            removal.oldValue,
            addition.newValue
        );
    });
    view.removeGlyphs(evicted);
    view.forgetPlaces();
    others.filter((operation) => !isGlyphRemoval(operation)).forEach(applyOne);
    if (renames.length) followRenames(view, newNames);
    return found;
}

/**
 * Where both the staged copy and the live font changed the same value. These
 * are the values an Apply would overwrite; everything else merges.
 */
export function detectFontDiffConflicts(
    diff: FontDiff,
    liveHandle: number
): FontDiffConflict[] {
    if (diff.isEmpty) return [];
    // On a copy: what one operation meets depends on those before it.
    const copy = copyRustDoc(liveHandle);
    let found: FoundConflict[];
    try {
        found = mergeOperations(copy, diff.operations);
    } finally {
        closeRustDoc(copy);
    }
    return found.map(({ path, before, live, after, opIndex, reason }) => ({
        itemId: resolveItemIdForPath(
            path,
            opIndex,
            diff,
            liveHandle,
            diff.operations[opIndex]
        ),
        path: path.map(String).join('.'),
        reason,
        baseValue: cloneJsonValue(before),
        liveValue: cloneJsonValue(live),
        proposedValue: cloneJsonValue(after)
    }));
}

/**
 * Replay `SyntheticChangeOperation[]` directly onto a mutable sandbox `RustDoc`
 * handle (used when waking and rebasing a hibernated `StagedFontWorkspace`).
 */
export function applyOperationsToRustDocHandle(
    targetHandle: number,
    operations: readonly SyntheticChangeOperation[]
): void {
    mergeOperations(targetHandle, operations);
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
    let historyItemId: string | null = null;
    const before = copyRustDoc(options.liveHandle);
    try {
        // The model first, as a script does. What is then recorded is how it
        // differs from the live font, not from the copy the change was made
        // on: with that, an undo would bring back the copy’s old state, and
        // an overwritten outline would be stored as a mix of both.
        applyOperationsToRustDocHandle(options.liveHandle, diff.operations);
        const operations = createSyntheticOperationsFromRustDocHandles(
            before,
            options.liveHandle,
            null,
            createRustDocRootView(options.liveHandle) as Record<string, unknown>
        );
        if (operations.length)
            options.bridge.applySyntheticChangeSet(
                options.label,
                operations.map((operation) => ({
                    ...operation,
                    editSource: compileChangeSource
                })),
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
        restoreRustDocFromHandle(options.liveHandle, before);
        if (
            startedTxn &&
            typeof options.bridge.abortTransaction === 'function'
        ) {
            options.bridge.abortTransaction();
        }
        throw err;
    } finally {
        closeRustDoc(before);
        releaseSuppression?.();
    }
    return { applied: true, conflicts, historyItemId };
}
