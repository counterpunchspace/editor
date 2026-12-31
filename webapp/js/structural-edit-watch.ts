/**
 * Tells this user when a simultaneous edit replaced their structural edit
 * of a drawing (CT-95).
 *
 * A drawing keeps its structure (shape order, node order, node types, closed)
 * in one map entry. Of two simultaneous structural edits one entry wins, and
 * the other person’s edit is gone whole. This module remembers which entries
 * this user wrote and, after every remote write, asks the document whether
 * the drawing’s current entry still builds on them.
 *
 * It reads only. Nothing here writes to a document, and an error in here never
 * reaches the write it watches: it is traced and means “can’t tell”.
 */
import { reconstructShapesFromGeometry } from './change-bridge-ydoc';
import {
    canonicalDrawing,
    hashString,
    recordCollabTrace
} from './collab-trace';
import { Logger } from './logger';
import {
    MovedPointsWatch,
    pointIds,
    pointIdsIn,
    type MovedPoints
} from './moved-points-watch';
import type * as Y from './rust-yrs';
import {
    structuresInUpdateV1,
    type StructureEntryStates,
    type UpdateStructures,
    type YjsItemId,
    type YjsItemRange
} from './rust-yrs';
import { isRecord } from './type-guards';
import { isYMap } from './yjs-prelim';

const console = new Logger('StructuralEditWatch');

/** Characters of remembered structures; the oldest go first. */
const MAX_STRUCTURE_CHARACTERS = 4 * 1024 * 1024;
/**
 * Drawings of own edits watched, a few numbers each. A script writes one per
 * drawing, so this holds several runs over a font; the oldest go first.
 */
export const MAX_WATCHED_EDITS = 32768;
/** Lost edits remembered, so a replayed log row is not reported again. */
const MAX_SETTLED_EDITS = 4096;

/**
 * Points remembered with own edits, for “Combine”; of the oldest edits they
 * are dropped first, which then can’t be combined if they changed a shape.
 */
const MAX_AUTHOR_POINTS = 50_000;

/** The structure an unsent edit was written over, kept with its log row. */
export type StructuralBase = { item: YjsItemId; structure: string };

export type StructuralEditAuthor = {
    windowId: string;
    /** History item of the commit, as this window names it. */
    commitId: string;
    /** The drawings its message names, for an edit whose drawing is gone. */
    drawingIds?: string[];
    /** It undoes a step. */
    isUndo?: boolean;
};

/** One drawing of one of this user’s edits that did not survive. */
export type LostStructuralEdit = {
    documentId: string;
    glyphName: string;
    /** Null when the drawing is gone and nothing names it any more. */
    drawingId: string | null;
    windowId: string;
    commitId: string;
    item: YjsItemId;
    /** Every entry lost with it, its own included. */
    lost: YjsItemRange[];
    cause:
        | 'collaborator'
        /** Another window of the same user. */
        | 'own-window'
        /** By whom isn’t known: a deletion doesn’t say who made it. */
        | 'drawing-deleted'
        /** The drawing was deleted and made again. */
        | 'drawing-recreated'
        /** Not a structural edit: points this user moved were removed. */
        | 'moved-points-removed';
    /** The author’s outline, or null when it can’t be rebuilt any more. */
    shapes: Record<string, unknown>[] | null;
    /** The edit’s commit and those lost with it. */
    commitIds: string[];
    /** What both edits were made from, and this one; null if not known. */
    structures: { base: string; ours: string } | null;
    /**
     * What the drawing held just before it was lost, of the shapes that the
     * edit changed or removed. A point that somebody else had moved after the
     * edit is left out: its author hadn’t seen that. Null if not known.
     */
    geometry: StoredGeometry | null;
    /** The glyph’s structure entries when the edit was made, if known. */
    seen: SeenEntries | null;
};

/** Point positions and shape data by id, as a drawing stores them. */
export type StoredGeometry = {
    positions: Record<string, unknown>;
    data: Record<string, unknown>;
};

type StructureShape = Record<string, unknown> & { id: string; n?: string[] };

/** Entries by drawing. */
type SeenEntries = Readonly<Record<string, YjsItemId>>;

/** Both edits of one drawing; a side that didn’t edit it has the base. */
export type DrawingVersions = {
    drawingId: string;
    base: string;
    /** The lost edit. */
    ours: string;
    /** What stands now. */
    theirs: string;
};

type DrawingRef = StructureEntryStates['drawings'][number];

type WatchedEdit = {
    /** Shared by the edits of one commit. */
    author: StructuralEditAuthor;
    item: YjsItemId;
    /** The entry it was written over. */
    base: YjsItemId | null;
    /** Set once the entry was seen in the document. */
    drawing?: DrawingRef;
    seen?: SeenEntries;
    /**
     * The shapes it changed or removed, as its author saw them. Only of an
     * edit made in this window.
     */
    geometry?: StoredGeometry;
    /** Read from the unsent-edit log. */
    restored?: boolean;
    /** Restored, and not in the document yet. */
    waiting?: boolean;
    /** Whoever deleted its drawing had it before them. */
    seenByDeleter?: boolean;
    /**
     * Set when a simultaneous edit that did the same replaced it: its result
     * stands as long as that one’s does.
     */
    twin?: {
        item: YjsItemId;
        /** `contentKey` of the structure that both replaced, if known. */
        base: string | null;
    };
};

/** The entry in the document that holds an edit’s result. */
const standingEntry = ({ item, twin }: WatchedEdit): YjsItemId =>
    twin?.item ?? item;

export type RemoteStructureApply = {
    /**
     * By entry: this user’s outline as it was before the remote write, for
     * the edits the drawing was then built on.
     */
    outlines: Map<string, Record<string, unknown>[]>;
    /** By entry too; see `LostStructuralEdit.geometry`. */
    geometry: Map<string, StoredGeometry>;
    /** Entries of the write with a structure that twins had replaced. */
    restoring: RestoringEntry[];
    /** What this user moved lately, with the outline it gave. */
    moved: Array<
        MovedPoints & {
            outline: Record<string, unknown>[] | null;
            /** The drawing’s structure entry before the remote write. */
            before: YjsItemId;
        }
    >;
};

type BeforeRemote = Pick<RemoteStructureApply, 'outlines' | 'geometry'>;

type RestoringEntry = { item: YjsItemId; content: string };

/** Where an own edit comes from. */
export type OwnEditSource =
    /** Made here; the document has it. */
    | 'local'
    /** Made in another window of this user, about to be applied. */
    | 'relayed'
    /** Read from the unsent-edit log; its document may not be loaded. */
    | 'restored';

export const itemKey = ([client, clock]: YjsItemId): string =>
    `${client}:${clock}`;

export const itemInRanges = (
    [client, clock]: YjsItemId,
    ranges: readonly YjsItemRange[]
): boolean =>
    ranges.some(
        ([rangeClient, start, length]) =>
            rangeClient === client && clock >= start && clock < start + length
    );

/** `itemInRanges` for many items and ranges. */
function rangeLookup(
    ranges: readonly YjsItemRange[]
): (item: YjsItemId) => boolean {
    const byClient = new Map<number, Array<[start: number, end: number]>>();
    for (const [client, start, length] of ranges) {
        const known = byClient.get(client);
        if (known) known.push([start, start + length]);
        else byClient.set(client, [[start, start + length]]);
    }
    for (const [client, spans] of byClient) {
        const merged: typeof spans = [];
        for (const span of spans.sort((left, right) => left[0] - right[0])) {
            const last = merged[merged.length - 1];
            if (last && span[0] <= last[1])
                last[1] = Math.max(last[1], span[1]);
            else merged.push(span);
        }
        byClient.set(client, merged);
    }
    return ([client, clock]) => {
        const spans = byClient.get(client) ?? [];
        let [low, high] = [0, spans.length];
        while (low < high) {
            const middle = (low + high) >> 1;
            if (spans[middle][1] <= clock) low = middle + 1;
            else high = middle;
        }
        return low < spans.length && spans[low][0] <= clock;
    };
}

/** Bytes that don’t decode are the integrity gate’s to refuse and report. */
function structuresIn(update: Uint8Array): UpdateStructures {
    try {
        return structuresInUpdateV1(update);
    } catch (error) {
        recordCollabTrace('structural-edit-update-unreadable', [], {
            error: String(error)
        });
        return { written: [], deleted: [] };
    }
}

/**
 * False for writes that leave every structure alone, such as a drag’s: those
 * need nothing remembered.
 */
export function mayChangeStructure(
    path: ReadonlyArray<string | number>
): boolean {
    const drawings = path.indexOf('layers');
    if (drawings < 0) return path.length <= 2;
    const [field, , part, , coordinate] = path.slice(drawings + 2);
    if (field === undefined || field === 'geometryTopology') return true;
    return (
        field === 'shapes' &&
        part !== 'transform' &&
        coordinate !== 'x' &&
        coordinate !== 'y'
    );
}

/** The structure without its generation, which counts writes. */
function structureContent(structure: string): string {
    const { g: _generation, ...content } = JSON.parse(structure) as Record<
        string,
        unknown
    >;
    return JSON.stringify(content);
}

/** Stands for the content; small enough to keep with each twin. */
function contentKey(structure: string): string {
    const content = structureContent(structure);
    return `${content.length} ${hashString(content)}`;
}

function sameStructure(
    left: string | undefined,
    right: string | undefined
): boolean {
    return (
        left !== undefined &&
        right !== undefined &&
        (left === right || structureContent(left) === structureContent(right))
    );
}

function sameOutline(
    left: Record<string, unknown>[] | null,
    right: Record<string, unknown>[] | null
): boolean {
    return (
        left !== null &&
        right !== null &&
        JSON.stringify(canonicalDrawing({ shapes: left })) ===
            JSON.stringify(canonicalDrawing({ shapes: right }))
    );
}

export function drawingMap(
    doc: Y.Doc,
    drawingId: string
): Y.Map<unknown> | null {
    const drawings = doc.getMap('glyph').get('layers') as
        Y.Map<unknown> | undefined;
    return (drawings?.get(drawingId) as Y.Map<unknown> | undefined) ?? null;
}

function readStructure(doc: Y.Doc, drawingId: string): string | undefined {
    const structure = drawingMap(doc, drawingId)?.get('geometryTopology');
    return typeof structure === 'string' ? structure : undefined;
}

/**
 * Positions and shape data of a drawing, or of its `points` and `shapes` only:
 * the document keeps those of points that are gone, so all of them grow.
 */
export function readGeometry(
    doc: Y.Doc,
    drawingId: string,
    only?: { points: readonly string[]; shapes: readonly string[] }
): StoredGeometry | null {
    const drawing = drawingMap(doc, drawingId);
    if (!drawing) return null;
    const plain = (
        key: string,
        ids?: readonly string[]
    ): Record<string, unknown> => {
        const map = drawing.get(key) as Y.Map<unknown> | undefined;
        if (!ids) return map?.toJSON() ?? {};
        return Object.fromEntries(
            ids.map((id) => {
                const value = map?.get(id);
                return [id, isYMap(value) ? value.toJSON() : value];
            })
        );
    };
    return {
        positions: plain('nodePositionsById', only?.points),
        data: plain('shapeDataById', only?.shapes)
    };
}

export const readShapes = (structure: string): StructureShape[] =>
    (JSON.parse(structure) as { shapes: StructureShape[] }).shapes;

/** As text, with the keys in one order. */
export function textOf(value: unknown): string {
    return JSON.stringify(value, (_key, entry: unknown) =>
        isRecord(entry)
            ? Object.fromEntries(
                  Object.entries(entry).sort(([one], [other]) =>
                      one < other ? -1 : 1
                  )
              )
            : entry
    );
}

const fieldsIn = ({ positions, data }: StoredGeometry): number =>
    Object.keys(positions).length + Object.keys(data).length;

/** The shapes of `base` that `ours` changed or removed, with their points. */
export function touchedShapes(
    base: string,
    ours: string
): Array<{ id: string; points: string[] }> {
    const left = new Map(readShapes(ours).map((shape) => [shape.id, shape]));
    return readShapes(base).flatMap((shape) => {
        const mine = left.get(shape.id);
        if (textOf(mine) === textOf(shape)) return [];
        const points = new Set([...(shape.n ?? []), ...(mine?.n ?? [])]);
        return [{ id: shape.id, points: [...points] }];
    });
}

/** The shapes that `ours` took out of `base`; null if it did anything else. */
function removedShapes(base: string, ours: string): string[] | null {
    const before = readShapes(base);
    const after = readShapes(ours);
    const left = new Set(after.map(({ id }) => id));
    const isAllItDid =
        textOf(before.filter(({ id }) => left.has(id))) === textOf(after);
    return isAllItDid
        ? before.flatMap(({ id }) => (left.has(id) ? [] : [id]))
        : null;
}

/**
 * The outline `structure` describes, with the positions and shape data the
 * document holds: a structural edit adds to those and never removes any.
 */
function readOutline(
    doc: Y.Doc,
    drawingId: string,
    structure = readStructure(doc, drawingId)
): Record<string, unknown>[] | null {
    const held = readGeometry(doc, drawingId);
    if (!held || structure === undefined) return null;
    return reconstructShapesFromGeometry(
        JSON.parse(structure),
        held.positions,
        held.data
    );
}

/** Whether shapes and points of two structures correspond by their place. */
function isAlike(left: string, right: string): boolean {
    const kinds = (structure: string): string =>
        JSON.stringify(
            (
                JSON.parse(structure) as { shapes: Record<string, unknown>[] }
            ).shapes.map(({ k, c, t }) => [k, c, t])
        );
    return kinds(left) === kinds(right);
}

/**
 * A structure as it is kept: all of it, or what differs from the one it was
 * written over. Most edits change a few characters of some thousand.
 */
type KeptStructure = {
    /** Up to the generation, which differs every time. */
    head: string;
    over?: KeptStructure;
    /** How many kept structures `over` leads through. */
    depth: number;
    /** Characters taken from the start and the end of the one before. */
    start: number;
    end: number;
    middle: string;
};

/** After this many differences in a row a structure is kept whole. */
const MAX_DIFFERENCES = 16;
/** What an entry takes besides its characters. */
const ENTRY_CHARACTERS = 200;

/** A part of a string would keep the whole string in memory; a copy doesn’t. */
const copyOf = (part: string): string => JSON.parse(JSON.stringify(part));

const restOf = (kept: KeptStructure): string => {
    if (!kept.over) return kept.middle;
    const before = restOf(kept.over);
    return (
        before.slice(0, kept.start) +
        kept.middle +
        before.slice(before.length - kept.end)
    );
};

function keepStructure(
    structure: string,
    written: KeptStructure | undefined
): KeptStructure {
    const cut = Math.max(
        0,
        structure.indexOf(',', Math.max(0, structure.indexOf('"g":')))
    );
    const rest = structure.slice(cut);
    const kept = { head: copyOf(structure.slice(0, cut)), start: 0, end: 0 };
    if (!written || written.depth >= MAX_DIFFERENCES)
        return { ...kept, depth: 0, middle: copyOf(rest) };
    const before = restOf(written);
    const shorter = Math.min(rest.length, before.length);
    let start = 0;
    while (start < shorter && rest[start] === before[start]) start += 1;
    let end = 0;
    while (
        end < shorter - start &&
        rest[rest.length - 1 - end] === before[before.length - 1 - end]
    )
        end += 1;
    return {
        ...kept,
        over: written,
        depth: written.depth + 1,
        start,
        end,
        middle: copyOf(rest.slice(start, rest.length - end))
    };
}

const sizeOf = ({ head, middle }: KeptStructure): number =>
    head.length + middle.length + ENTRY_CHARACTERS;

/** Structures by entry id, bounded by their total length. */
export class StructureHistory {
    private _structures = new Map<string, KeptStructure>();
    private _characters = 0;

    private _key(documentId: string, item: YjsItemId): string {
        return `${documentId} ${itemKey(item)}`;
    }

    has(documentId: string, item: YjsItemId): boolean {
        return this._structures.has(this._key(documentId, item));
    }

    get(documentId: string, item: YjsItemId | null): string | undefined {
        const kept = item && this._structures.get(this._key(documentId, item));
        return kept ? kept.head + restOf(kept) : undefined;
    }

    /** `base` is the entry it was written over, if known. */
    remember(
        documentId: string,
        item: YjsItemId,
        structure: string,
        base: YjsItemId | null = null
    ): void {
        const key = this._key(documentId, item);
        if (this._structures.has(key)) return;
        const kept = keepStructure(
            structure,
            base ? this._structures.get(this._key(documentId, base)) : undefined
        );
        this._structures.set(key, kept);
        this._characters += sizeOf(kept);
        for (const [oldest, dropped] of this._structures) {
            if (this._characters <= MAX_STRUCTURE_CHARACTERS) break;
            this._structures.delete(oldest);
            this._characters -= sizeOf(dropped);
        }
    }
}

export class StructuralEditWatch {
    private _history = new StructureHistory();
    /** Oldest first, per document. */
    private _edits = new Map<string, WatchedEdit[]>();
    private _editCount = 0;
    private _settled = new Set<string>();
    private _movedPoints = new MovedPointsWatch();
    /** Edits with `geometry`, oldest first. */
    private _withGeometry: WatchedEdit[] = [];
    private _authorPoints = 0;

    constructor(
        private _host: {
            glyphName(documentId: string): string;
            /** The document if it is live here; it is not woken for this. */
            liveDoc(documentId: string): Y.Doc | undefined;
            onLost(edit: LostStructuralEdit): void;
            onMovedPointsRemoved?(edit: LostStructuralEdit): void;
        }
    ) {}

    /** Remember the document’s structures before something overwrites them. */
    rememberCurrent(documentId: string, doc: Y.Doc): void {
        this._guard('remember', documentId, undefined, () =>
            this._rememberCurrent(documentId, doc)
        );
    }

    /**
     * An edit of this user’s. `bases` are what the unsent-edit log kept with
     * the row of a restored one.
     */
    noteOwnEdit(
        documentId: string,
        update: Uint8Array,
        author: StructuralEditAuthor,
        source: OwnEditSource,
        bases: readonly StructuralBase[] = []
    ): void {
        if (!documentId.startsWith('glyph:')) return;
        this._guard('note', documentId, undefined, () =>
            this._noteOwnEdit(documentId, update, author, source, bases)
        );
    }

    /** What the log keeps with an unsent edit: the structures it replaced. */
    basesOf(documentId: string, update: Uint8Array): StructuralBase[] {
        if (!documentId.startsWith('glyph:')) return [];
        return this._guard('bases', documentId, [], () =>
            structuresIn(update).written.flatMap(({ base }) => {
                const structure = this._history.get(documentId, base);
                return base && structure !== undefined
                    ? [{ item: base, structure }]
                    : [];
            })
        );
    }

    /**
     * Call before remote bytes are applied to a glyph document, and pass the
     * result to `report`. `doc` is null while the glyph is not loaded.
     */
    beforeRemote(
        documentId: string,
        doc: Y.Doc | null,
        parts: readonly Uint8Array[]
    ): RemoteStructureApply | null {
        if (!documentId.startsWith('glyph:')) return null;
        if (!doc && !this._edits.has(documentId)) return null;
        return this._guard('before', documentId, null, () => {
            const found = parts.map(structuresIn);
            const before = this._beforeRemote(documentId, doc, found);
            const moved =
                doc && found.some(({ written }) => written.length)
                    ? this._movedLately(documentId, doc)
                    : [];
            if (!before && !moved.length) return null;
            return {
                outlines: new Map(),
                geometry: new Map(),
                restoring: [],
                ...before,
                moved
            };
        });
    }

    /**
     * Report which of this user’s edits the document no longer builds on;
     * after a remote write, with what `beforeRemote` returned.
     */
    report(
        documentId: string,
        doc: Y.Doc,
        before: RemoteStructureApply = {
            outlines: new Map(),
            geometry: new Map(),
            restoring: [],
            moved: []
        }
    ): void {
        this._guard('report', documentId, undefined, () => {
            const told = this._report(documentId, doc, before);
            this._reportMoved(documentId, doc, before.moved, told);
        });
    }

    /**
     * Call when remote bytes for a glyph that is deleted already are not
     * applied. Edits in drawings they delete are lost all the same.
     */
    reportRefused(
        documentId: string,
        doc: Y.Doc | null,
        parts: readonly Uint8Array[]
    ): void {
        if (!this._edits.has(documentId)) return;
        this._guard('refused', documentId, undefined, () => {
            const found = parts.map(structuresIn);
            const before = this._beforeRemote(documentId, doc, found);
            if (!before) return;
            const isDeleted = rangeLookup(
                found.flatMap((part) => part.deleted)
            );
            const [gone, kept] = [true, false].map((isGone) =>
                (this._edits.get(documentId) ?? []).filter(
                    ({ drawing }) =>
                        (!!drawing?.map && isDeleted(drawing.map)) === isGone
                )
            );
            this._settleLost(documentId, doc, [], gone, kept, before);
        });
    }

    /**
     * Every drawing of a glyph with both edits, for the edits of it that were
     * lost together, or null when a version isn’t known (any more).
     */
    versionsOf(
        documentId: string,
        doc: Y.Doc,
        lost: readonly LostStructuralEdit[]
    ): DrawingVersions[] | null {
        return this._guard('versions', documentId, null, () =>
            this._versionsOf(documentId, doc, lost)
        );
    }

    private _versionsOf(
        documentId: string,
        doc: Y.Doc,
        lost: readonly LostStructuralEdit[]
    ): DrawingVersions[] | null {
        const commits = new Set(lost.flatMap(({ commitIds }) => commitIds));
        const seen: SeenEntries = Object.assign(
            {},
            ...lost.map((edit) => edit.seen)
        );
        const entries = doc.structureEntries();
        const versions: DrawingVersions[] = [];
        /** Drawings nothing is known of but what they are now. */
        const unknown: string[] = [];
        for (const { drawing, item } of entries) {
            const current = readStructure(doc, drawing);
            if (current === undefined) return null;
            const add = (base: string, ours: string, theirs: string): void =>
                void versions.push({ drawingId: drawing, base, ours, theirs });
            const edit = lost.find(({ drawingId }) => drawingId === drawing);
            if (edit) {
                if (!edit.structures) return null;
                add(edit.structures.base, edit.structures.ours, current);
                continue;
            }
            // Our edit stands here. What was built on it can’t be told apart.
            const own = (this._edits.get(documentId) ?? []).filter(
                (other) =>
                    other.drawing?.drawing === drawing &&
                    commits.has(other.author.commitId)
            );
            if (own.length) {
                const base = this._history.get(documentId, own[0].base);
                const last = own[own.length - 1];
                if (base === undefined || itemKey(last.item) !== itemKey(item))
                    return null;
                add(base, current, base);
                continue;
            }
            const before = this._history.get(documentId, seen[drawing] ?? null);
            if (before === undefined) {
                unknown.push(current);
                add(current, current, current);
                continue;
            }
            const [state] = doc.structureEntryStates(
                [seen[drawing]],
                []
            ).states;
            // Something of ours was lost here too, and told elsewhere.
            if (typeof state === 'number' || !state[1]) return null;
            add(before, before, current);
        }
        if (
            !lost.every((edit) =>
                versions.some((v) => v.drawingId === edit.drawingId)
            )
        )
            return null;
        // Someone may have edited them at the same time, which matters where
        // their points correspond to those of a drawing with a lost edit.
        const contested = versions.filter(({ drawingId }) =>
            lost.some((edit) => edit.drawingId === drawingId)
        );
        return unknown.some((structure) =>
            contested.some(
                ({ base, theirs }) =>
                    isAlike(base, structure) || isAlike(theirs, structure)
            )
        )
            ? null
            : versions;
    }

    private _guard<T>(
        stage: string,
        documentId: string,
        cannotTell: T,
        run: () => T
    ): T {
        try {
            return run();
        } catch (error) {
            console.error(`Could not ${stage} for ${documentId}:`, error);
            recordCollabTrace('structural-edit-watch-failed', [], {
                document: documentId,
                stage,
                error: String(error)
            });
            return cannotTell;
        }
    }

    /** Null when the outline can’t be rebuilt. */
    private _outline(
        documentId: string,
        doc: Y.Doc,
        drawingId: string,
        structure?: string
    ): Record<string, unknown>[] | null {
        return this._guard('outline', documentId, null, () =>
            readOutline(doc, drawingId, structure)
        );
    }

    private _rememberCurrent(documentId: string, doc: Y.Doc): void {
        for (const { drawing, item } of doc.structureEntries()) {
            if (this._history.has(documentId, item)) continue;
            const structure = readStructure(doc, drawing);
            if (structure !== undefined)
                this._history.remember(documentId, item, structure);
        }
    }

    private _noteOwnEdit(
        documentId: string,
        update: Uint8Array,
        author: StructuralEditAuthor,
        source: OwnEditSource,
        bases: readonly StructuralBase[]
    ): void {
        const { written, deleted } = structuresIn(update);
        this._movedPoints.note(
            documentId,
            update,
            author,
            !written.length && !author.isUndo
        );
        for (const { item, structure } of bases)
            this._history.remember(documentId, item, structure);
        const isDeleted = rangeLookup(deleted);
        const isLocal = source === 'local';
        if (isLocal && deleted.length) {
            // This window had seen everything in a drawing it deletes.
            const known = this._edits.get(documentId) ?? [];
            const kept = known.filter(
                ({ drawing }) => !drawing?.map || !isDeleted(drawing.map)
            );
            if (kept.length < known.length) this._setEdits(documentId, kept);
        }
        if (source === 'restored')
            // A later row of the same log: its window had seen them.
            for (const edit of this._edits.get(documentId) ?? [])
                if (isDeleted(edit.item)) edit.seenByDeleter = true;
        if (!written.length) return;
        let edits = [...(this._edits.get(documentId) ?? [])];
        const byKey = new Map(edits.map((edit) => [itemKey(edit.item), edit]));
        const doc = isLocal ? this._host.liveDoc(documentId) : undefined;
        const current = doc?.structureEntries();
        const seen =
            current &&
            Object.fromEntries(
                current.map((entry) => [entry.drawing, entry.item])
            );
        for (const { item, base, structure } of written) {
            const key = itemKey(item);
            this._history.remember(documentId, item, structure, base);
            if (this._settled.has(`${documentId} ${key}`)) continue;
            const known = byKey.get(key);
            if (known) {
                if (source === 'restored')
                    known.restored = known.waiting = true;
                continue;
            }
            const entry = current?.find((entry) => itemKey(entry.item) === key);
            // Overwritten or deleted again in the same update.
            if (current && !entry) continue;
            // From here on, this user goes on from what the drawing shows.
            if (entry)
                edits = this._withoutTwins(
                    documentId,
                    edits,
                    ({ drawing }) => drawing?.drawing === entry.drawing
                );
            const edit: WatchedEdit = {
                author,
                item,
                base,
                seen,
                ...(entry && {
                    drawing: {
                        map: entry.map,
                        drawing: entry.drawing,
                        deleted: false
                    }
                }),
                ...(source === 'restored' && {
                    restored: true,
                    waiting: true
                })
            };
            edits.push(edit);
            if (entry) this._noteGeometry(documentId, doc!, edit, structure);
        }
        this._setEdits(documentId, edits);
        this._dropOldestEdits();
    }

    /**
     * Keep how the author saw what they changed. Later is too late: somebody
     * else’s move may come in before the edit that replaces this one.
     */
    private _noteGeometry(
        documentId: string,
        doc: Y.Doc,
        edit: WatchedEdit,
        structure: string
    ): void {
        const base = this._history.get(documentId, edit.base);
        if (base === undefined) return;
        const touched = touchedShapes(base, structure);
        if (!touched.length) return;
        const geometry = readGeometry(doc, edit.drawing!.drawing!, {
            points: touched.flatMap(({ points }) => points),
            shapes: touched.map(({ id }) => id)
        });
        if (!geometry) return;
        edit.geometry = geometry;
        this._withGeometry.push(edit);
        this._authorPoints += fieldsIn(edit.geometry);
        while (this._authorPoints > MAX_AUTHOR_POINTS) {
            const oldest = this._withGeometry.shift()!;
            this._authorPoints -= fieldsIn(oldest.geometry!);
            delete oldest.geometry;
        }
    }

    /**
     * What a drawing holds now of the shapes that `edits` changed or removed,
     * without what somebody else has moved since. The user’s own later moves
     * count as seen.
     */
    private _asAuthorSaw(
        documentId: string,
        doc: Y.Doc,
        drawingId: string,
        edits: readonly WatchedEdit[]
    ): StoredGeometry | null {
        // Of several edits of a shape, the last one’s author saw it last.
        const known: StoredGeometry = { positions: {}, data: {} };
        for (const { drawing, geometry } of edits) {
            if (drawing?.drawing !== drawingId || !geometry) continue;
            Object.assign(known.positions, geometry.positions);
            Object.assign(known.data, geometry.data);
        }
        if (!fieldsIn(known)) return null;
        const points = Object.keys(known.positions);
        const held = readGeometry(doc, drawingId, {
            points,
            shapes: Object.keys(known.data)
        });
        if (!held) return null;
        const positions = drawingMap(doc, drawingId)!.get(
            'nodePositionsById'
        ) as Y.Map<unknown> | undefined;
        const items = positions?.itemIds(points) ?? [];
        const own = new Set(
            points.filter(
                (_id, index) =>
                    items[index] &&
                    this._movedPoints.wrote(documentId, items[index])
            )
        );
        const isSame = (key: keyof StoredGeometry, id: string): boolean =>
            textOf(held[key][id]) === textOf(known[key][id]);
        const seen: StoredGeometry = { positions: {}, data: {} };
        for (const id of points)
            if (isSame('positions', id) || own.has(id))
                seen.positions[id] = held.positions[id];
        for (const id of Object.keys(known.data))
            if (isSame('data', id)) seen.data[id] = held.data[id];
        return seen;
    }

    private _beforeRemote(
        documentId: string,
        doc: Y.Doc | null,
        found: readonly UpdateStructures[]
    ): Omit<RemoteStructureApply, 'moved'> | null {
        const written = found.flatMap((part) => part.written);
        const deleted = found.flatMap((part) => part.deleted);
        if (written.length) {
            if (doc) this._rememberCurrent(documentId, doc);
            for (const { item, base, structure } of written)
                this._history.remember(documentId, item, structure, base);
        }
        const edits = this._edits.get(documentId);
        if (!edits) return null;
        // Moving a point deletes its old position, so nearly every update
        // deletes something; only what is watched here counts.
        const isDeleted = rangeLookup(deleted);
        const concerns = (edit: WatchedEdit): boolean =>
            !edit.drawing?.map ||
            isDeleted(edit.drawing.map) ||
            isDeleted(standingEntry(edit));
        if (!written.length && !(deleted.length && edits.some(concerns)))
            return null;
        const outlines: RemoteStructureApply['outlines'] = new Map();
        const geometry: RemoteStructureApply['geometry'] = new Map();
        const geometryOf = new Map<string, StoredGeometry | null>();
        // Who deletes a drawing deletes the entry they see in it, or one
        // they wrote over it just before.
        const seen = [
            ...deleted,
            ...written.flatMap(({ item, base }): YjsItemRange[] =>
                base && isDeleted(item) ? [[...base, 1]] : []
            )
        ];
        const states = doc ? this._locate(doc, edits, seen) : [];
        // Whoever deletes a drawing may have seen a twin’s own entry, and not
        // the one that holds its result now.
        const twins = deleted.length ? edits.filter(({ twin }) => twin) : [];
        const twinStates =
            doc && twins.length
                ? doc.structureEntryStates(
                      twins.map(({ item }) => item),
                      seen
                  ).states
                : [];
        const seenTwins = new Set(
            twins.filter((_edit, index) => {
                const state = twinStates[index];
                return typeof state !== 'number' && state?.[2];
            })
        );
        const ofDrawing = new Map<string, Record<string, unknown>[] | null>();
        for (const [index, edit] of edits.entries()) {
            const state = states[index];
            const { drawing } = edit;
            if (!state || !drawing?.map || !drawing.drawing) {
                if (isDeleted(edit.item)) edit.seenByDeleter = true;
                continue;
            }
            if ((state.seen || seenTwins.has(edit)) && isDeleted(drawing.map))
                edit.seenByDeleter = true;
            if (!state.kept || drawing.deleted) continue;
            let outline = ofDrawing.get(drawing.drawing);
            if (outline === undefined) {
                outline = this._outline(documentId, doc!, drawing.drawing);
                ofDrawing.set(drawing.drawing, outline);
            }
            if (outline) outlines.set(itemKey(edit.item), outline);
            if (!geometryOf.has(drawing.drawing))
                geometryOf.set(
                    drawing.drawing,
                    this._asAuthorSaw(documentId, doc!, drawing.drawing, edits)
                );
            const held = geometryOf.get(drawing.drawing);
            if (held) geometry.set(itemKey(edit.item), held);
        }
        return {
            outlines,
            geometry,
            restoring: this._restoring(doc, edits, written)
        };
    }

    /** The new entries with a structure that twins of `edits` replaced. */
    private _restoring(
        doc: Y.Doc | null,
        edits: readonly WatchedEdit[],
        written: UpdateStructures['written']
    ): RestoringEntry[] {
        const bases = new Set(edits.flatMap(({ twin }) => twin?.base ?? []));
        if (!doc || !bases.size) return [];
        const found = written.flatMap(({ item, structure }) => {
            const content = contentKey(structure);
            return bases.has(content) ? [{ item, content }] : [];
        });
        if (!found.length) return [];
        const { states } = doc.structureEntryStates(
            found.map(({ item }) => item),
            []
        );
        return found.filter((_entry, index) => states[index] === 0);
    }

    /**
     * The twins whose result was taken back: the structure both replaced is
     * there again, or was for a moment. `isOwn` when this user did it.
     */
    private _restoredTwins(
        documentId: string,
        doc: Y.Doc,
        edits: readonly WatchedEdit[],
        restoring: readonly RestoringEntry[]
    ): Map<WatchedEdit, { isOwn: boolean }> {
        const found = new Map<WatchedEdit, { isOwn: boolean }>();
        const twins = edits.filter(({ twin }) => twin?.base);
        if (!twins.length) return found;
        const { drawings, states } = doc.structureEntryStates(
            restoring.map(({ item }) => item),
            []
        );
        const entries = [
            ...doc.structureEntries().flatMap(({ drawing, item }) => {
                const isWatched = twins.some(
                    (edit) => edit.drawing?.drawing === drawing
                );
                const structure = isWatched && readStructure(doc, drawing);
                return structure
                    ? [{ drawing, item, content: contentKey(structure) }]
                    : [];
            }),
            ...restoring.flatMap((entry, index) => {
                const state = states[index];
                return typeof state !== 'number' && state[1]
                    ? [{ ...entry, drawing: drawings[state[0]].drawing }]
                    : [];
            })
        ];
        for (const edit of twins) {
            const entry = entries.find(
                ({ drawing, content }) =>
                    drawing === edit.drawing?.drawing &&
                    content === edit.twin!.base
            );
            if (entry)
                found.set(edit, { isOwn: this._isOwn(documentId, entry.item) });
        }
        return found;
    }

    private _isOwn(documentId: string, item: YjsItemId): boolean {
        const key = itemKey(item);
        return (
            this._settled.has(`${documentId} ${key}`) ||
            !!this._edits
                .get(documentId)
                ?.some((edit) => itemKey(edit.item) === key)
        );
    }

    /** `edits` without the twins that `isOver` picks, which are settled. */
    private _withoutTwins(
        documentId: string,
        edits: WatchedEdit[],
        isOver: (edit: WatchedEdit) => boolean
    ): WatchedEdit[] {
        return edits.filter((edit) => {
            if (!edit.twin || !isOver(edit)) return true;
            this._settle(documentId, edit.item);
            return false;
        });
    }

    /**
     * Where each edit stands, null for one the document does not hold (any
     * more); notes the drawings they belong to. One call for all of them.
     */
    private _locate(
        doc: Y.Doc,
        edits: readonly WatchedEdit[],
        ranges: readonly YjsItemRange[] = []
    ): Array<{ kept: boolean; seen: boolean; isGone?: boolean } | null> {
        const { drawings, states } = doc.structureEntryStates(
            edits.map(standingEntry),
            ranges
        );
        return states.map((state, index) => {
            const edit = edits[index];
            if (state === 0) return null;
            edit.waiting = false;
            if (state === 1) return { kept: false, seen: false, isGone: true };
            const [drawing, kept, seen] = state;
            edit.drawing = drawings[drawing];
            return { kept, seen, isGone: drawings[drawing].deleted };
        });
    }

    private _report(
        documentId: string,
        doc: Y.Doc,
        { restoring, ...before }: RemoteStructureApply
    ): LostStructuralEdit[] {
        const known = this._edits.get(documentId);
        if (!known?.length) return [];
        const restored = this._restoredTwins(documentId, doc, known, restoring);
        const edits = this._withoutTwins(
            documentId,
            known,
            (edit) => !!restored.get(edit)?.isOwn
        );
        if (edits.length < known.length) this._setEdits(documentId, edits);
        const states = this._locate(doc, edits);
        // Restored edits come back one by one. Only the last says what the
        // author was left with, so the earlier ones wait for it.
        const isRestoring = edits.some(({ waiting }) => waiting);
        const kept: WatchedEdit[] = [];
        const replaced: WatchedEdit[] = [];
        const gone: WatchedEdit[] = [];
        for (const [index, edit] of edits.entries()) {
            const state = states[index];
            if (state && !state.isGone) edit.seenByDeleter = undefined;
            if (!state || (edit.restored && isRestoring)) kept.push(edit);
            else if (state.isGone) gone.push(edit);
            else if (state.kept && !restored.has(edit)) kept.push(edit);
            else replaced.push(edit);
        }
        return this._settleLost(documentId, doc, replaced, gone, kept, before);
    }

    private _movedLately(
        documentId: string,
        doc: Y.Doc
    ): RemoteStructureApply['moved'] {
        const items = new Map<string, YjsItemId>();
        const drawings = () =>
            doc.structureEntries().map(({ drawing, item }) => {
                items.set(drawing, item);
                return [drawing, drawingMap(doc, drawing)!] as const;
            });
        return this._movedPoints.find(documentId, drawings).map((moved) => ({
            ...moved,
            outline: this._outline(documentId, doc, moved.drawingId),
            before: items.get(moved.drawingId)!
        }));
    }

    /**
     * Whether a move was seen by whoever removed its point. `written` are the
     * drawing’s structures since it last had the point, newest first.
     */
    private _seenByRemover(
        documentId: string,
        doc: Y.Doc,
        written: readonly YjsItemId[]
    ): (moved: MovedPoints['points'][0]) => boolean {
        const pointsOf = written.map((item) => {
            const structure = this._history.get(documentId, item);
            return structure === undefined
                ? null
                : new Set(pointIdsIn(structure));
        });
        const seenBy = new Map<YjsItemId, Map<number, number>>();
        return ({ id, item: [client, clock] }) => {
            // Gone since the oldest structure without it; one that isn’t
            // known may have removed it.
            const had = pointsOf.findIndex((points) => points?.has(id));
            const remover = written[(had < 0 ? written.length : had) - 1];
            // In another window of this user, it is no news to them.
            if (!remover || this._isOwn(documentId, remover)) return true;
            let seen = seenBy.get(remover);
            if (!seen) {
                seen = doc.commitsSeenByWriter(remover);
                seenBy.set(remover, seen);
            }
            // A commit’s revision comes after its moves.
            return (seen.get(client) ?? -1) > clock;
        };
    }

    /** Tell of points this user moved that a remote write removed. */
    private _reportMoved(
        documentId: string,
        doc: Y.Doc,
        moved: RemoteStructureApply['moved'],
        told: readonly LostStructuralEdit[]
    ): void {
        const entries = moved.length ? doc.structureEntries() : [];
        for (const { drawingId, points, outline, before } of moved) {
            const entry = entries.find(({ drawing }) => drawing === drawingId);
            // The notice of a lost structural edit has the moved points too.
            const isTold = told.some((edit) => edit.drawingId === drawingId);
            if (!entry || isTold) continue;
            const left = new Set(pointIds(drawingMap(doc, drawingId)!));
            const gone = points.filter(({ id }) => !left.has(id));
            if (!gone.length) continue;
            const wasSeen = this._seenByRemover(
                documentId,
                doc,
                doc.structureEntriesSince(entry.item, before)
            );
            const removed = gone.filter((point) => !wasSeen(point));
            if (!removed.length) continue;
            const { item } = removed[0];
            const { author } = removed[removed.length - 1].commit;
            recordCollabTrace(
                'moved-points-removed',
                [this._host.glyphName(documentId)],
                { drawing: drawingId, points: removed.map(({ id }) => id) }
            );
            this._host.onMovedPointsRemoved?.({
                documentId,
                glyphName: this._host.glyphName(documentId),
                drawingId,
                windowId: author.windowId,
                commitId: author.commitId,
                commitIds: [author.commitId],
                item,
                lost: removed.map((point) => [...point.item, 1]),
                cause: 'moved-points-removed',
                shapes: outline,
                structures: null,
                geometry: null,
                seen: null
            });
        }
    }

    /** Tell of the lost edits, once each, and stop watching them. */
    private _settleLost(
        documentId: string,
        doc: Y.Doc | null,
        replaced: readonly WatchedEdit[],
        gone: readonly WatchedEdit[],
        kept: readonly WatchedEdit[],
        before: BeforeRemote
    ): LostStructuralEdit[] {
        if (!replaced.length && !gone.length) return [];
        const reports: LostStructuralEdit[] = [];
        const twins: WatchedEdit[] = [];
        // An edit stands for those of its window it was built on.
        const covered = new Map<string, YjsItemRange[]>();
        const settle = (
            edit: WatchedEdit,
            outcomeOf: () => {
                lost: YjsItemRange[];
                common?: YjsItemId | null;
                outcome: LostStructuralEdit | string;
            }
        ): void => {
            // Restored edits may come from several earlier windows.
            const windowId = edit.restored ? '' : edit.author.windowId;
            const ranges = covered.get(windowId) ?? [];
            if (!itemInRanges(edit.item, ranges)) {
                const { lost, common, outcome } = outcomeOf();
                covered.set(windowId, [...ranges, ...lost]);
                if (typeof outcome === 'string')
                    this._traceSuppressed(
                        documentId,
                        edit,
                        outcome,
                        lost,
                        common
                    );
                else reports.unshift(outcome);
            }
        };
        for (const edit of [...replaced].reverse())
            settle(edit, () => {
                const found = this._replaced(documentId, edit, doc!, before);
                edit.twin = found.twin;
                if (edit.twin) twins.push(edit);
                return found;
            });
        if (gone.length) {
            const byKey = new Map(
                gone.map((edit) => [itemKey(edit.item), edit])
            );
            const goneMaps = new Set(
                gone.flatMap(({ drawing }) =>
                    drawing?.map ? [itemKey(drawing.map)] : []
                )
            );
            const drawings = new Set(
                (doc?.structureEntries() ?? [])
                    .filter(({ map }) => !goneMaps.has(itemKey(map)))
                    .map(({ drawing }) => drawing)
            );
            for (const edit of [...gone].reverse())
                settle(edit, () =>
                    this._drawingGone(
                        documentId,
                        edit,
                        byKey,
                        drawings,
                        doc !== null,
                        before.outlines
                    )
                );
        }
        const lost = [...replaced, ...gone];
        const watched = new Set([...kept, ...twins]);
        for (const edit of lost)
            if (!watched.has(edit)) this._settle(documentId, edit.item);
        this._setEdits(
            documentId,
            (this._edits.get(documentId) ?? []).filter((edit) =>
                watched.has(edit)
            )
        );
        for (const report of reports) {
            const inNewer = reports.some(
                (other) =>
                    other !== report && itemInRanges(report.item, other.lost)
            );
            if (inNewer) continue;
            recordCollabTrace('structural-edit-lost', [report.glyphName], {
                drawing: report.drawingId,
                item: itemKey(report.item),
                lost: report.lost,
                commit: report.commitId,
                window: report.windowId,
                cause: report.cause,
                outline: report.shapes !== null
            });
            this._host.onLost(report);
        }
        return reports;
    }

    /** The loss, or why it is none to the author. */
    private _replaced(
        documentId: string,
        edit: WatchedEdit,
        doc: Y.Doc,
        { outlines, geometry }: BeforeRemote
    ): {
        lost: YjsItemRange[];
        common: YjsItemId | null;
        outcome: LostStructuralEdit | string;
        /** What the edit goes on as, when another did the same. */
        twin?: WatchedEdit['twin'];
    } {
        const drawingId = edit.drawing!.drawing!;
        const relation = doc.mapEntryRelation(edit.item)!;
        const { current, common, lost } = relation;
        const own = this._history.get(documentId, edit.item);
        const base = this._history.get(documentId, common);
        if (sameStructure(own, base))
            return { lost, common, outcome: 'nothing-changed' };
        if (
            base === undefined &&
            this._isRemovalInEffect(documentId, doc, drawingId, lost, common)
        )
            return { lost, common, outcome: 'already-removed' };
        const shapes =
            outlines.get(itemKey(edit.item)) ??
            (own === undefined
                ? null
                : this._outline(documentId, doc, drawingId, own));
        if (
            sameStructure(own, readStructure(doc, drawingId)) ||
            sameOutline(shapes, this._outline(documentId, doc, drawingId))
        )
            return {
                lost,
                common,
                outcome: 'same-result',
                twin: current
                    ? {
                          item: current,
                          base: base === undefined ? null : contentKey(base)
                      }
                    : undefined
            };
        return {
            lost,
            common,
            outcome: this._describe(documentId, edit, {
                drawingId,
                lost,
                cause:
                    relation.rival && this._isOwn(documentId, relation.rival)
                        ? 'own-window'
                        : 'collaborator',
                shapes,
                structures:
                    own === undefined || base === undefined
                        ? null
                        : { base, ours: own },
                geometry: geometry.get(itemKey(edit.item)) ?? null
            })
        };
    }

    /**
     * Whether all this user did in what was lost was to remove shapes that
     * came with it, and they are gone. It tells where the structure that both
     * edits were made from isn’t known, because this window was away while
     * it was replaced.
     */
    private _isRemovalInEffect(
        documentId: string,
        doc: Y.Doc,
        drawingId: string,
        lost: readonly YjsItemRange[],
        common: YjsItemId | null
    ): boolean {
        const current = readStructure(doc, drawingId);
        if (current === undefined || !common) return false;
        const removed: string[] = [];
        for (const { item, base } of this._edits.get(documentId) ?? []) {
            if (!itemInRanges(item, lost)) continue;
            const before = this._history.get(documentId, base);
            const after = this._history.get(documentId, item);
            if (before === undefined || after === undefined) return false;
            const shapes = removedShapes(before, after);
            if (!shapes) return false;
            removed.push(...shapes);
        }
        const left = new Set(readShapes(current).map(({ id }) => id));
        if (removed.some((id) => left.has(id))) return false;
        // One that was there before both edits comes back when the other
        // person undoes theirs.
        const seen = doc.commitsSeenByWriter(common);
        const data = drawingMap(doc, drawingId)?.get('shapeDataById') as
            Y.Map<unknown> | undefined;
        if (!seen.size || !data) return false;
        return data.itemIds(removed).every((item) => {
            if (!item) return false;
            const [client, clock] = item;
            // What the font was opened with came in no commit.
            const isOfCommit = doc.commitsSeenByWriter(item).has(client);
            return isOfCommit && clock > (seen.get(client) ?? -1);
        });
    }

    private _drawingGone(
        documentId: string,
        edit: WatchedEdit,
        gone: ReadonlyMap<string, WatchedEdit>,
        drawings: ReadonlySet<string>,
        isLoaded: boolean,
        outlines: RemoteStructureApply['outlines']
    ): { lost: YjsItemRange[]; outcome: LostStructuralEdit | string } {
        const chain = new Set<WatchedEdit>();
        for (
            let at: WatchedEdit | undefined = edit;
            at && !chain.has(at);
            at = at.base ? gone.get(itemKey(at.base)) : undefined
        )
            chain.add(at);
        const lost = [...chain].map(({ item }): YjsItemRange => [...item, 1]);
        if (edit.seenByDeleter) return { lost, outcome: 'seen-by-deleter' };
        if (!isLoaded) return { lost, outcome: 'glyph-not-loaded' };
        const named = edit.author.drawingIds;
        const drawingId =
            edit.drawing?.drawing ?? (named?.length === 1 ? named[0] : null);
        return {
            lost,
            outcome: this._describe(documentId, edit, {
                drawingId,
                lost,
                cause:
                    drawingId !== null && drawings.has(drawingId)
                        ? 'drawing-recreated'
                        : 'drawing-deleted',
                shapes: outlines.get(itemKey(edit.item)) ?? null,
                structures: null,
                geometry: null
            })
        };
    }

    private _describe(
        documentId: string,
        edit: WatchedEdit,
        loss: Pick<
            LostStructuralEdit,
            | 'drawingId'
            | 'lost'
            | 'cause'
            | 'shapes'
            | 'structures'
            | 'geometry'
        >
    ): LostStructuralEdit {
        return {
            documentId,
            glyphName: this._host.glyphName(documentId),
            windowId: edit.author.windowId,
            commitId: edit.author.commitId,
            commitIds: [
                ...new Set([
                    edit.author.commitId,
                    ...(this._edits.get(documentId) ?? [])
                        .filter(({ item }) => itemInRanges(item, loss.lost))
                        .map(({ author }) => author.commitId)
                ])
            ],
            item: edit.item,
            seen: edit.seen ?? null,
            ...loss
        };
    }

    private _traceSuppressed(
        documentId: string,
        edit: WatchedEdit,
        reason: string,
        lost: readonly YjsItemRange[],
        common?: YjsItemId | null
    ): void {
        recordCollabTrace(
            'structural-edit-loss-suppressed',
            [this._host.glyphName(documentId)],
            {
                drawing: edit.drawing?.drawing ?? null,
                item: itemKey(edit.item),
                commit: edit.author.commitId,
                lost,
                common: common ?? null,
                reason
            }
        );
    }

    private _setEdits(documentId: string, edits: WatchedEdit[]): void {
        this._editCount +=
            edits.length - (this._edits.get(documentId)?.length ?? 0);
        // Set anew, so the document edited last is the last to be dropped.
        this._edits.delete(documentId);
        if (edits.length) this._edits.set(documentId, edits);
    }

    private _dropOldestEdits(): void {
        while (this._editCount > MAX_WATCHED_EDITS) {
            const [documentId, edits] = this._edits.entries().next().value!;
            const dropped = edits.splice(
                0,
                this._editCount - MAX_WATCHED_EDITS
            );
            this._editCount -= dropped.length;
            if (!edits.length) this._edits.delete(documentId);
            recordCollabTrace(
                'structural-edits-unwatched',
                [this._host.glyphName(documentId)],
                { items: dropped.map(({ item }) => itemKey(item)) }
            );
        }
    }

    private _settle(documentId: string, item: YjsItemId): void {
        this._settled.add(`${documentId} ${itemKey(item)}`);
        if (this._settled.size > MAX_SETTLED_EDITS)
            this._settled.delete(this._settled.values().next().value!);
    }
}
