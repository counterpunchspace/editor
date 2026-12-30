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
import { canonicalDrawing, recordCollabTrace } from './collab-trace';
import { Logger } from './logger';
import type * as Y from './rust-yrs';
import {
    structuresInUpdateV1,
    type StructureEntryStates,
    type UpdateStructures,
    type YjsItemId,
    type YjsItemRange
} from './rust-yrs';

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

/** The structure an unsent edit was written over, kept with its log row. */
export type StructuralBase = { item: YjsItemId; structure: string };

export type StructuralEditAuthor = {
    windowId: string;
    /** History item of the commit, as this window names it. */
    commitId: string;
    /** The drawings its message names, for an edit whose drawing is gone. */
    drawingIds?: string[];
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
        | 'drawing-recreated';
    /** The author’s outline, or null when it can’t be rebuilt any more. */
    shapes: Record<string, unknown>[] | null;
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
    /** Read from the unsent-edit log. */
    restored?: boolean;
    /** Restored, and not in the document yet. */
    waiting?: boolean;
    /** Whoever deleted its drawing had it before them. */
    seenByDeleter?: boolean;
};

export type RemoteStructureApply = {
    /**
     * By entry: this user’s outline as it was before the remote write, for
     * the edits the drawing was then built on.
     */
    outlines: Map<string, Record<string, unknown>[]>;
};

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

function drawingMap(doc: Y.Doc, drawingId: string): Y.Map<unknown> | null {
    const drawings = doc.getMap('glyph').get('layers') as
        Y.Map<unknown> | undefined;
    return (drawings?.get(drawingId) as Y.Map<unknown> | undefined) ?? null;
}

function readStructure(doc: Y.Doc, drawingId: string): string | undefined {
    const structure = drawingMap(doc, drawingId)?.get('geometryTopology');
    return typeof structure === 'string' ? structure : undefined;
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
    const drawing = drawingMap(doc, drawingId);
    if (!drawing || structure === undefined) return null;
    const plain = (key: string): Record<string, unknown> =>
        (drawing.get(key) as Y.Map<unknown> | undefined)?.toJSON() ?? {};
    return reconstructShapesFromGeometry(
        JSON.parse(structure),
        plain('nodePositionsById'),
        plain('shapeDataById')
    );
}

/** Structures by entry id, bounded by their total length. */
class StructureHistory {
    private _structures = new Map<string, string>();
    private _characters = 0;

    private _key(documentId: string, item: YjsItemId): string {
        return `${documentId} ${itemKey(item)}`;
    }

    has(documentId: string, item: YjsItemId): boolean {
        return this._structures.has(this._key(documentId, item));
    }

    get(documentId: string, item: YjsItemId | null): string | undefined {
        return item
            ? this._structures.get(this._key(documentId, item))
            : undefined;
    }

    remember(documentId: string, item: YjsItemId, structure: string): void {
        const key = this._key(documentId, item);
        if (this._structures.has(key)) return;
        this._structures.set(key, structure);
        this._characters += structure.length;
        for (const [oldest, dropped] of this._structures) {
            if (this._characters <= MAX_STRUCTURE_CHARACTERS) break;
            this._structures.delete(oldest);
            this._characters -= dropped.length;
        }
    }
}

export class StructuralEditWatch {
    private _history = new StructureHistory();
    /** Oldest first, per document. */
    private _edits = new Map<string, WatchedEdit[]>();
    private _editCount = 0;
    private _settled = new Set<string>();

    constructor(
        private _host: {
            glyphName(documentId: string): string;
            /** The document if it is live here; it is not woken for this. */
            liveDoc(documentId: string): Y.Doc | undefined;
            onLost(edit: LostStructuralEdit): void;
            /** Drawings where someone else’s structure replaced this user’s. */
            onReplaced(documentId: string, drawingIds: string[]): void;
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
        return this._guard('before', documentId, null, () =>
            this._beforeRemote(documentId, doc, parts.map(structuresIn))
        );
    }

    /**
     * Report which of this user’s edits the document no longer builds on;
     * after a remote write, with what `beforeRemote` returned.
     */
    report(
        documentId: string,
        doc: Y.Doc,
        { outlines }: RemoteStructureApply = { outlines: new Map() }
    ): void {
        this._guard('report', documentId, undefined, () =>
            this._report(documentId, doc, outlines)
        );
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
            const deleted = found.flatMap((part) => part.deleted);
            const [gone, kept] = [true, false].map((isGone) =>
                (this._edits.get(documentId) ?? []).filter(
                    ({ drawing }) =>
                        !!drawing?.map &&
                        itemInRanges(drawing.map, deleted) === isGone
                )
            );
            this._settleLost(documentId, doc, [], gone, kept, before.outlines);
        });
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
        for (const { item, structure } of bases)
            this._history.remember(documentId, item, structure);
        const isLocal = source === 'local';
        if (isLocal && deleted.length) {
            // This window had seen everything in a drawing it deletes.
            const known = this._edits.get(documentId) ?? [];
            const kept = known.filter(
                ({ drawing }) =>
                    !drawing?.map || !itemInRanges(drawing.map, deleted)
            );
            if (kept.length < known.length) this._setEdits(documentId, kept);
        }
        if (source === 'restored')
            // A later row of the same log: its window had seen them.
            for (const edit of this._edits.get(documentId) ?? [])
                if (itemInRanges(edit.item, deleted)) edit.seenByDeleter = true;
        if (!written.length) return;
        const edits = [...(this._edits.get(documentId) ?? [])];
        const byKey = new Map(edits.map((edit) => [itemKey(edit.item), edit]));
        const doc = isLocal ? this._host.liveDoc(documentId) : undefined;
        const current = doc?.structureEntries();
        for (const { item, base, structure } of written) {
            const key = itemKey(item);
            this._history.remember(documentId, item, structure);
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
            edits.push({
                author,
                item,
                base,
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
            });
        }
        this._setEdits(documentId, edits);
        this._dropOldestEdits();
    }

    private _beforeRemote(
        documentId: string,
        doc: Y.Doc | null,
        found: readonly UpdateStructures[]
    ): RemoteStructureApply | null {
        const written = found.flatMap((part) => part.written);
        const deleted = found.flatMap((part) => part.deleted);
        if (written.length) {
            if (doc) this._rememberCurrent(documentId, doc);
            for (const { item, structure } of written)
                this._history.remember(documentId, item, structure);
        }
        const edits = this._edits.get(documentId);
        if (!edits) return null;
        // Moving a point deletes its old position, so nearly every update
        // deletes something; only what is watched here counts.
        const concerns = ({ item, drawing }: WatchedEdit): boolean =>
            !drawing?.map ||
            itemInRanges(drawing.map, deleted) ||
            itemInRanges(item, deleted);
        if (!written.length && !(deleted.length && edits.some(concerns)))
            return null;
        const outlines: RemoteStructureApply['outlines'] = new Map();
        // Who deletes a drawing deletes the entry they see in it, or one
        // they wrote over it just before.
        const seen = [
            ...deleted,
            ...written.flatMap(({ item, base }): YjsItemRange[] =>
                base && itemInRanges(item, deleted) ? [[...base, 1]] : []
            )
        ];
        const states = doc ? this._locate(doc, edits, seen) : [];
        const ofDrawing = new Map<string, Record<string, unknown>[] | null>();
        for (const [index, edit] of edits.entries()) {
            const state = states[index];
            const { drawing } = edit;
            if (!state || !drawing?.map || !drawing.drawing) {
                if (itemInRanges(edit.item, deleted)) edit.seenByDeleter = true;
                continue;
            }
            if (state.seen && itemInRanges(drawing.map, deleted))
                edit.seenByDeleter = true;
            if (!state.kept || drawing.deleted) continue;
            let outline = ofDrawing.get(drawing.drawing);
            if (outline === undefined) {
                outline = this._outline(documentId, doc!, drawing.drawing);
                ofDrawing.set(drawing.drawing, outline);
            }
            if (outline) outlines.set(itemKey(edit.item), outline);
        }
        return { outlines };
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
            edits.map(({ item }) => item),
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
        outlines: RemoteStructureApply['outlines']
    ): void {
        const edits = this._edits.get(documentId);
        if (!edits?.length) return;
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
            else if (state.kept) kept.push(edit);
            else replaced.push(edit);
        }
        this._settleLost(documentId, doc, replaced, gone, kept, outlines);
    }

    /** Tell of the lost edits, once each, and stop watching them. */
    private _settleLost(
        documentId: string,
        doc: Y.Doc | null,
        replaced: readonly WatchedEdit[],
        gone: readonly WatchedEdit[],
        kept: WatchedEdit[],
        outlines: RemoteStructureApply['outlines']
    ): void {
        if (!replaced.length && !gone.length) return;
        const reports: LostStructuralEdit[] = [];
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
            settle(edit, () =>
                this._replaced(documentId, edit, doc!, outlines)
            );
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
                        outlines
                    )
                );
        }
        const lost = [...replaced, ...gone];
        for (const { item } of lost) this._settle(documentId, item);
        this._setEdits(documentId, kept);
        this._host.onReplaced(documentId, [
            ...new Set(lost.flatMap(({ drawing }) => drawing?.drawing ?? []))
        ]);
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
    }

    /** The loss, or why it is none to the author. */
    private _replaced(
        documentId: string,
        edit: WatchedEdit,
        doc: Y.Doc,
        outlines: RemoteStructureApply['outlines']
    ): {
        lost: YjsItemRange[];
        common: YjsItemId | null;
        outcome: LostStructuralEdit | string;
    } {
        const drawingId = edit.drawing!.drawing!;
        const relation = doc.mapEntryRelation(edit.item)!;
        const { lost, common } = relation;
        const own = this._history.get(documentId, edit.item);
        const base = this._history.get(documentId, common);
        if (sameStructure(own, base))
            return { lost, common, outcome: 'nothing-changed' };
        const shapes =
            outlines.get(itemKey(edit.item)) ??
            (own === undefined
                ? null
                : this._outline(documentId, doc, drawingId, own));
        if (
            sameStructure(own, readStructure(doc, drawingId)) ||
            sameOutline(shapes, this._outline(documentId, doc, drawingId))
        )
            return { lost, common, outcome: 'same-result' };
        const isOwn = (item: YjsItemId): boolean =>
            this._settled.has(`${documentId} ${itemKey(item)}`) ||
            !!this._edits
                .get(documentId)
                ?.some((other) => itemKey(other.item) === itemKey(item));
        return {
            lost,
            common,
            outcome: this._describe(documentId, edit, {
                drawingId,
                lost,
                cause:
                    relation.rival && isOwn(relation.rival)
                        ? 'own-window'
                        : 'collaborator',
                shapes
            })
        };
    }

    private _drawingGone(
        documentId: string,
        edit: WatchedEdit,
        gone: ReadonlyMap<string, WatchedEdit>,
        drawings: ReadonlySet<string>,
        isLoaded: boolean,
        outlines: RemoteStructureApply['outlines']
    ): { lost: YjsItemRange[]; outcome: LostStructuralEdit | string } {
        const lost: YjsItemRange[] = [];
        for (
            let at: WatchedEdit | undefined = edit;
            at;
            at = at.base ? gone.get(itemKey(at.base)) : undefined
        )
            lost.push([...at.item, 1]);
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
                shapes: outlines.get(itemKey(edit.item)) ?? null
            })
        };
    }

    private _describe(
        documentId: string,
        edit: WatchedEdit,
        loss: Pick<
            LostStructuralEdit,
            'drawingId' | 'lost' | 'cause' | 'shapes'
        >
    ): LostStructuralEdit {
        return {
            documentId,
            glyphName: this._host.glyphName(documentId),
            windowId: edit.author.windowId,
            commitId: edit.author.commitId,
            item: edit.item,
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
