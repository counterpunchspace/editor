/**
 * A difference between two fonts, in the terms the documents store it.
 *
 * Comparing two fonts finds a changed list of stations, or a glyph gone and
 * another one there. The documents keep kerning apart from its station and a
 * glyph under its id, so they can’t take those as they are: kerning written
 * with a station list is ignored on purpose (a list read before the kerning
 * rooms loaded would wipe them), and a glyph removed under one name and added
 * under another is one document, written and then deleted. Everything that
 * commits such a difference goes through here first.
 */
import { cloneJsonValue, isDeepEqual } from './babelfont-model';
import type { GlyphRename, WorkerReplayTarget } from './change-log';
import {
    diffFontDataToPatchPairs,
    type FontDataPatchPair
} from './font-data-diff';
import { isPlainObject } from './yjs-prelim';

export type StorableOperation = {
    op: 'set' | 'add' | 'remove';
    path: (string | number)[];
    oldValue: unknown;
    newValue: unknown;
    replayOldValue?: unknown;
    replayNewValue?: unknown;
    glyphRenames?: GlyphRename[];
    workerReplayTargets?: WorkerReplayTarget[];
};

const KERNING_FIELDS = ['kerning', 'kerning_rtl'] as const;
/** Beyond this a station’s kerning is recorded as one map. */
const MAX_SINGLE_PAIRS = 1000;

function derivedFrom<T extends StorableOperation>(
    source: T,
    { forward, inverse }: FontDataPatchPair
): T {
    const oldValue = inverse.op === 'remove' ? undefined : inverse.value;
    const newValue = forward.op === 'remove' ? undefined : forward.value;
    const [root, glyphName, part, drawingId] = forward.path;
    return {
        ...source,
        ...(root === 'glyphs' && part === 'layers' && drawingId !== undefined
            ? {
                  workerReplayTargets: [
                      {
                          glyphName: String(glyphName),
                          layerId: String(drawingId)
                      }
                  ]
              }
            : {}),
        op: forward.op === 'replace' ? 'set' : forward.op,
        path: [...forward.path],
        oldValue,
        newValue,
        ...('replayOldValue' in source
            ? { replayOldValue: oldValue, replayNewValue: newValue }
            : {})
    };
}

function stationsById(value: unknown): Map<string, unknown> | null {
    if (!Array.isArray(value)) return null;
    const stations = new Map<string, unknown>();
    for (const station of value) {
        const id = isPlainObject(station) ? station.id : null;
        if (typeof id !== 'string' || !id || stations.has(id)) return null;
        stations.set(id, station);
    }
    return stations;
}

function kerningOperations<T extends StorableOperation>(
    source: T,
    index: number,
    was: Record<string, unknown>,
    is: Record<string, unknown>
): T[] {
    return KERNING_FIELDS.flatMap((field) => {
        const path = ['masters', index, field];
        const [before, after] = [was, is].map((station) =>
            isPlainObject(station[field]) ? station[field] : {}
        );
        const pairs = diffFontDataToPatchPairs(before, after, path);
        if (pairs.length <= MAX_SINGLE_PAIRS)
            return pairs.map((pair) => derivedFrom(source, pair));
        return [
            derivedFrom(source, {
                forward: {
                    op: 'replace',
                    path,
                    value: cloneJsonValue(after)
                },
                inverse: {
                    op: 'replace',
                    path,
                    value: cloneJsonValue(before)
                }
            })
        ];
    });
}

/** A changed station list as what changed in each station, then the list. */
function stationOperations<T extends StorableOperation>(operation: T): T[] {
    const before = stationsById(operation.oldValue);
    const after = stationsById(operation.newValue);
    if (!before || !after) return [operation];
    const withoutKerning = (station: Record<string, unknown>) => {
        const { kerning: _ltr, kerning_rtl: _rtl, ...rest } = station;
        return rest;
    };
    const ids = [...before.keys()];
    const operations = ids.flatMap((id, index) => {
        const was = before.get(id) as Record<string, unknown>;
        const is = after.get(id) as Record<string, unknown> | undefined;
        if (!is) return [];
        return [
            ...diffFontDataToPatchPairs(
                withoutKerning(was),
                withoutKerning(is),
                ['masters', index]
            ).map((pair) => derivedFrom(operation, pair)),
            ...kerningOperations(operation, index, was, is)
        ];
    });
    if (!isDeepEqual(ids, [...after.keys()]))
        operations.push(
            derivedFrom(operation, {
                forward: {
                    op: 'replace',
                    path: ['masters'],
                    value: operation.newValue
                },
                inverse: {
                    op: 'replace',
                    path: ['masters'],
                    value: ids.map((id) => after.get(id) ?? before.get(id))
                }
            })
        );
    return operations;
}

/** The glyph a whole-glyph operation removes or adds. */
function wholeGlyph(
    { path, oldValue, newValue }: StorableOperation,
    op: 'remove' | 'add'
): { name: string; id: string; glyph: Record<string, unknown> } | null {
    const glyph = op === 'remove' ? oldValue : newValue;
    return path.length === 2 &&
        path[0] === 'glyphs' &&
        isPlainObject(glyph) &&
        typeof glyph.id === 'string' &&
        glyph.id
        ? { name: String(path[1]), id: glyph.id, glyph }
        : null;
}

/** A glyph that went under one name and came under another, by its id. */
export function renamesIn<T extends StorableOperation>(
    operations: readonly T[]
): Array<{ removal: T; addition: T; oldName: string; newName: string }> {
    const removals = new Map<string, { removal: T; oldName: string }>();
    for (const operation of operations) {
        if (operation.op !== 'remove') continue;
        const found = wholeGlyph(operation, 'remove');
        if (found)
            removals.set(found.id, { removal: operation, oldName: found.name });
    }
    if (!removals.size) return [];
    return operations.flatMap((operation) => {
        if (operation.op !== 'add') return [];
        const found = wholeGlyph(operation, 'add');
        const from = found && removals.get(found.id);
        return from && from.oldName !== found.name
            ? [{ ...from, addition: operation, newName: found.name }]
            : [];
    });
}

type GlyphChange<T> = {
    /** The operation that says so. */
    source: T;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
};

/** What the operations on whole glyphs come to. */
type GlyphChanges<T> = {
    removals: T[];
    additions: T[];
    renames: Array<GlyphChange<T> & { oldName: string; newName: string }>;
    /** Glyphs whose documents go on with other content. */
    refilled: Array<GlyphChange<T> & { name: string }>;
};

/**
 * Documents are found by name while a change is stored, so a name can’t
 * stand for two glyphs in it. Where a new glyph takes the name of one that
 * was deleted or renamed, the old document goes on under the name with the
 * new content, and the renamed glyph gets the new document.
 */
function glyphChangesIn<T extends StorableOperation>(
    operations: readonly T[],
    nameOfId: (id: string) => string | undefined,
    idsToSet: Map<string, string>
): GlyphChanges<T> {
    const moved = renamesIn(operations);
    const isMoved = new Set(
        moved.flatMap(({ removal, addition }) => [removal, addition])
    );
    const removals = new Map<string, T>();
    const additions = new Map<string, { source: T; glyph: any }>();
    for (const operation of operations) {
        if (isMoved.has(operation)) continue;
        const gone =
            operation.op === 'remove' ? wholeGlyph(operation, 'remove') : null;
        const come =
            operation.op === 'add' ? wholeGlyph(operation, 'add') : null;
        if (gone) removals.set(gone.name, operation);
        if (come)
            additions.set(come.name, { source: operation, glyph: come.glyph });
    }
    const usedIds = new Set<string>();
    for (const [name, addition] of additions) {
        const { id } = addition.glyph;
        const owner = nameOfId(id);
        // A copy made with the id of the glyph it is a copy of.
        const isTaken =
            usedIds.has(id) ||
            (owner !== undefined && owner !== name && !removals.has(owner));
        if (isTaken) {
            addition.glyph = { ...addition.glyph, id: crypto.randomUUID() };
            idsToSet.set(name, addition.glyph.id);
        }
        usedIds.add(addition.glyph.id);
    }
    const renames = new Map(
        moved.map(({ removal, addition, oldName, newName }) => [
            oldName,
            {
                source: addition,
                before: removal.oldValue as Record<string, unknown>,
                after: addition.newValue as Record<string, unknown>,
                oldName,
                newName
            }
        ])
    );
    const refilled: GlyphChanges<T>['refilled'] = [];
    const refill = (
        source: T,
        name: string,
        before: Record<string, unknown>,
        after: Record<string, unknown>
    ) => {
        idsToSet.set(name, String(before.id));
        refilled.push({
            source,
            name,
            before,
            after: { ...after, id: before.id }
        });
    };
    for (const name of [...additions.keys()]) {
        let free = name;
        for (;;) {
            const rename = renames.get(free);
            if (!rename) break;
            const { source, glyph } = additions.get(free)!;
            renames.delete(free);
            additions.delete(free);
            refill(source, free, rename.before, glyph);
            free = rename.newName;
            idsToSet.set(free, glyph.id);
            additions.set(free, {
                source: rename.source,
                glyph: { ...rename.after, id: glyph.id }
            });
        }
        const removal = removals.get(free);
        const addition = additions.get(free);
        if (!removal || !addition) continue;
        removals.delete(free);
        additions.delete(free);
        refill(
            addition.source,
            free,
            removal.oldValue as Record<string, unknown>,
            addition.glyph
        );
    }
    return {
        removals: [...removals.values()],
        additions: [...additions.values()].map(({ source, glyph }) => ({
            ...source,
            newValue: glyph,
            ...('replayNewValue' in source ? { replayNewValue: glyph } : {})
        })),
        renames: [...renames.values()],
        refilled
    };
}

/**
 * `idsToSet`: ids, by name, that the font has to give its glyphs, because
 * their documents have them. `nameOfId`: the glyph that has an id so far.
 */
export function toStorableOperations<T extends StorableOperation>(
    operations: readonly T[],
    nameOfId: (id: string) => string | undefined = () => undefined,
    idsToSet: Map<string, string> = new Map()
): T[] {
    const { removals, additions, renames, refilled } = glyphChangesIn(
        operations,
        nameOfId,
        idsToSet
    );
    const changed = ({ source, before, after }: GlyphChange<T>, name: string) =>
        diffFontDataToPatchPairs({ ...before, name }, after, [
            'glyphs',
            name
        ]).map((pair) => derivedFrom(source, pair));
    const rest = operations.filter(
        (operation) =>
            !(operation.op === 'remove' && wholeGlyph(operation, 'remove')) &&
            !(operation.op === 'add' && wholeGlyph(operation, 'add'))
    );
    return [
        // A name is free before another glyph takes it, and all glyphs change
        // names at once: two can swap them.
        ...removals,
        ...renames.map(({ source, oldName, newName }) => ({
            ...derivedFrom(source, {
                forward: {
                    op: 'replace',
                    path: ['glyphs', oldName, 'name'],
                    value: newName
                },
                inverse: {
                    op: 'replace',
                    path: ['glyphs', oldName, 'name'],
                    value: oldName
                }
            }),
            glyphRenames: [{ oldName, newName }]
        })),
        ...renames.flatMap((rename) => changed(rename, rename.newName)),
        ...refilled.flatMap((glyph) => changed(glyph, glyph.name)),
        ...additions,
        ...rest.flatMap((operation) =>
            operation.op === 'set' &&
            operation.path.length === 1 &&
            operation.path[0] === 'masters'
                ? stationOperations(operation)
                : [operation]
        )
    ];
}

/**
 * The order of `names`, with those of the stored order that the font doesn’t
 * have (glyphs that aren’t loaded) after the glyph they followed.
 */
export function orderWithAll(
    names: readonly string[],
    storedOrder: readonly string[],
    renames: ReadonlyMap<string, string>,
    removed: ReadonlySet<string>
): string[] {
    const isThere = new Set(names);
    const followers = new Map<string | null, string[]>([[null, []]]);
    let previous: string | null = null;
    for (const oldName of storedOrder) {
        const name = renames.get(oldName) ?? oldName;
        if (isThere.has(name)) {
            previous = name;
            if (!followers.has(name)) followers.set(name, []);
        } else if (!removed.has(oldName)) followers.get(previous)!.push(name);
    }
    return [
        ...followers.get(null)!,
        ...names.flatMap((name) => [name, ...(followers.get(name) ?? [])])
    ];
}

/** Without what the documents leave out; lists by id, members sorted. */
function asStored(value: unknown, isMemberList = false): unknown {
    if (value == null || value === false || value === 0 || value === '')
        return null;
    if (typeof value !== 'object') return value;
    if (Array.isArray(value)) {
        if (!value.length) return null;
        if (isMemberList) return value.map(String).sort();
        const byId = stationsById(value);
        return byId
            ? asStored(Object.fromEntries(byId))
            : value.map((item) => asStored(item));
    }
    const members = Object.entries(value)
        .map(([key, item]) => [key, asStored(item, isMemberList)])
        .filter(([, item]) => item !== null);
    return members.length ? Object.fromEntries(members) : null;
}

/** Whether any part of a value that was to change is still the old one. */
function isLost(wanted: any, kept: any, old: any): boolean {
    if (isDeepEqual(wanted, kept)) return false;
    if (
        [wanted, kept, old].every(isPlainObject) ||
        ([wanted, kept, old].every(Array.isArray) &&
            wanted.length === kept.length &&
            kept.length === old.length)
    )
        return Object.keys({ ...wanted, ...kept, ...old }).some((key) =>
            isLost(wanted[key] ?? null, kept[key] ?? null, old[key] ?? null)
        );
    return isDeepEqual(kept, old);
}

type PathNode = { next: Map<string, PathNode>; isEnd: boolean };

class PathSet {
    private readonly root: PathNode = { next: new Map(), isEnd: false };
    add(path: readonly (string | number)[]): void {
        let node = this.root;
        for (const segment of path.map(String)) {
            const next = node.next.get(segment) ?? {
                next: new Map(),
                isEnd: false
            };
            node.next.set(segment, next);
            node = next;
        }
        node.isEnd = true;
    }
    /** Whether it has this path, one above it or one below it. */
    overlaps(path: readonly (string | number)[]): boolean {
        let node: PathNode | undefined = this.root;
        for (const segment of path) {
            if (node.isEnd) return true;
            node = node.next.get(String(segment));
            if (!node) return false;
        }
        return true;
    }
}

/**
 * The recorded changes that the documents don’t have: they still hold the old
 * value, or lack a glyph, or have one that is gone. A value they took in
 * another form (a rounded number) is neither the old nor the new one.
 * `recordings` come one after another, and `derived` paths were written after
 * them all: only the last change of a value counts.
 */
export function operationsNotStored<T extends StorableOperation>(
    recordings: ReadonlyArray<readonly T[]>,
    derived: ReadonlyArray<readonly (string | number)[]>,
    core: Record<string, unknown>,
    hasGlyph: (name: string) => boolean
): T[] {
    // From the last recording back: `later` holds what came after one.
    const later = new PathSet();
    derived.forEach((path) => later.add(path));
    const lost: T[][] = [];
    for (const operations of [...recordings].reverse()) {
        const added = new Set(
            operations
                .filter(({ op, path }) => op !== 'remove' && path.length === 2)
                .map(({ path }) => path[1])
        );
        const missing = operations.filter(
            ({ op, path, oldValue, newValue }) => {
                if (path[0] === 'glyphOrder') return false;
                if (path[0] === 'glyphs' && path.length !== 2) return false;
                if (later.overlaps(path)) return false;
                if (path[0] === 'glyphs') {
                    const isThere = op !== 'remove' || added.has(path[1]);
                    return hasGlyph(String(path[1])) !== isThere;
                }
                let kept: any = core;
                for (const key of path) {
                    // A list item under its tag, which the list may have twice.
                    if (Array.isArray(kept) && typeof key === 'string')
                        return false;
                    kept = kept?.[key];
                }
                const [wanted, stored, old] = [newValue, kept, oldValue].map(
                    (value) =>
                        asStored(value, /_kern_groups$/.test(String(path[0])))
                );
                return isLost(wanted, stored, old);
            }
        );
        lost.unshift(missing);
        operations.forEach(({ path }) => later.add(path));
    }
    return lost.flat();
}
