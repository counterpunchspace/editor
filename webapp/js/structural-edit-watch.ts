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
 * It reads only. Nothing here writes to a document.
 */
import { reconstructShapesFromGeometry } from './change-bridge-ydoc';
import { canonicalDrawing, recordCollabTrace } from './collab-trace';
import type * as Y from './rust-yrs';
import {
    structuresInUpdateV1,
    type MapEntryRelation,
    type UpdateStructures,
    type YjsItemId,
    type YjsItemRange
} from './rust-yrs';

/** Characters of remembered structures; the oldest go first. */
const MAX_STRUCTURE_CHARACTERS = 4 * 1024 * 1024;
/** Own structural edits watched, and settled ones remembered; oldest go first. */
const MAX_WATCHED_EDITS = 4096;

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
        | 'drawing-deleted'
        /** The drawing was deleted and made again. */
        | 'drawing-recreated';
    /** The author’s outline, or null when it can’t be rebuilt any more. */
    shapes: Record<string, unknown>[] | null;
};

type WatchedEdit = StructuralEditAuthor & {
    documentId: string;
    item: YjsItemId;
    /** Set once the entry was seen in the document. */
    drawingId?: string;
    map?: YjsItemId;
};

/** `relation` is null when the drawing itself is gone. */
type LostEntry = { edit: WatchedEdit; relation: MapEntryRelation | null };

export type RemoteStructureApply = {
    /** This user’s outline per drawing, as it was before the remote write. */
    outlines: Map<string, Record<string, unknown>[]>;
    deleted: YjsItemRange[];
};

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
    } catch {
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
    try {
        return reconstructShapesFromGeometry(
            JSON.parse(structure),
            plain('nodePositionsById'),
            plain('shapeDataById')
        );
    } catch {
        return null;
    }
}

/** Where the edit’s entry stands; notes the drawing it belongs to. */
function locate(doc: Y.Doc, edit: WatchedEdit): MapEntryRelation | null {
    const relation = doc.mapEntryRelation(edit.item);
    if (relation) {
        edit.drawingId = relation.mapKey ?? undefined;
        edit.map = relation.map ?? undefined;
    }
    return relation;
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
    /** Lost edits already reported, so a replayed row is not reported again. */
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
        for (const { drawing, item } of doc.structureEntries()) {
            if (this._history.has(documentId, item)) continue;
            const structure = readStructure(doc, drawing);
            if (structure !== undefined)
                this._history.remember(documentId, item, structure);
        }
    }

    /**
     * An edit of this user’s: made here, relayed from a linked window, or
     * restored from the unsent-edit log (possibly before its document is
     * loaded; `bases` are what the log kept with the row).
     */
    noteOwnEdit(
        documentId: string,
        update: Uint8Array,
        author: StructuralEditAuthor,
        bases: readonly StructuralBase[] = []
    ): void {
        if (!documentId.startsWith('glyph:')) return;
        const { written, deleted } = structuresIn(update);
        for (const { item, structure } of bases)
            this._history.remember(documentId, item, structure);
        const known = this._edits.get(documentId);
        if (known && deleted.length) {
            // Drawings this user deleted: nothing of theirs is left to lose.
            const isDeleted = ({ map }: WatchedEdit): boolean =>
                map !== undefined && itemInRanges(map, deleted);
            for (const edit of known) if (isDeleted(edit)) this._settle(edit);
            this._setEdits(
                documentId,
                known.filter((edit) => !isDeleted(edit))
            );
        }
        for (const { item, structure } of written) {
            this._history.remember(documentId, item, structure);
            const key = `${documentId} ${itemKey(item)}`;
            const edits = this._edits.get(documentId) ?? [];
            if (
                this._settled.has(key) ||
                edits.some((edit) => itemKey(edit.item) === itemKey(item))
            )
                continue;
            const edit: WatchedEdit = { ...author, documentId, item };
            const doc = this._host.liveDoc(documentId);
            const relation = doc && locate(doc, edit);
            // Written and deleted with its drawing in one update.
            if (relation?.mapDeleted) continue;
            this._setEdits(documentId, [...edits, edit]);
        }
        this._dropOldestEdits();
    }

    /** What the log keeps with an unsent edit: the structures it replaced. */
    basesOf(documentId: string, update: Uint8Array): StructuralBase[] {
        if (!documentId.startsWith('glyph:')) return [];
        return structuresIn(update).written.flatMap(({ base }) => {
            const structure = this._history.get(documentId, base);
            return base && structure !== undefined
                ? [{ item: base, structure }]
                : [];
        });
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
        const edits = this._edits.get(documentId);
        if (!documentId.startsWith('glyph:') || (!doc && !edits)) return null;
        const found = parts.map(structuresIn);
        const written = found.flatMap((part) => part.written);
        const deleted = found.flatMap((part) => part.deleted);
        if (written.length) {
            if (doc) this.rememberCurrent(documentId, doc);
            for (const { item, structure } of written)
                this._history.remember(documentId, item, structure);
        }
        if (!edits || (!written.length && !deleted.length)) return null;
        const outlines: RemoteStructureApply['outlines'] = new Map();
        if (doc) {
            for (const edit of edits) {
                const relation = locate(doc, edit);
                const drawingId = edit.drawingId;
                if (
                    !relation ||
                    relation.mapDeleted ||
                    relation.lost.length ||
                    drawingId === undefined ||
                    outlines.has(drawingId)
                )
                    continue;
                const outline = readOutline(doc, drawingId);
                if (outline) outlines.set(drawingId, outline);
            }
        }
        return { outlines, deleted };
    }

    /**
     * Report which of this user’s edits the document no longer builds on;
     * after a remote write, with what `beforeRemote` returned.
     */
    report(
        documentId: string,
        doc: Y.Doc,
        { outlines, deleted }: RemoteStructureApply = {
            outlines: new Map(),
            deleted: []
        }
    ): void {
        const edits = this._edits.get(documentId);
        if (!edits?.length) return;
        const current = new Map(
            doc.structureEntries().map((entry) => [entry.drawing, entry])
        );
        const isHere = ({ item }: WatchedEdit): boolean =>
            doc.getStateClock(item[0]) > item[1];
        // Restored edits come back one by one. Only the last says what the
        // author was left with, so the earlier ones wait for it.
        const restoring = new Set(
            edits
                .filter((edit) => !isHere(edit))
                .map(({ windowId }) => windowId)
        );
        const kept: WatchedEdit[] = [];
        const lost: LostEntry[] = [];
        for (const edit of edits) {
            if (restoring.has(edit.windowId)) {
                kept.push(edit);
                continue;
            }
            const relation = locate(doc, edit);
            const entry =
                edit.drawingId === undefined
                    ? undefined
                    : current.get(edit.drawingId);
            const drawingGone = relation
                ? relation.mapDeleted
                : edit.map
                  ? !entry || itemKey(entry.map) !== itemKey(edit.map)
                  : true;
            if (drawingGone) lost.push({ edit, relation: null });
            else if (relation?.lost.length) lost.push({ edit, relation });
            else kept.push(edit);
        }
        if (!lost.length) return;
        // The newest edit of a drawing stands for those it was built on.
        const newest = new Map<string, LostEntry>();
        for (const entry of lost) {
            const { drawingId, windowId } = entry.edit;
            newest.set(`${drawingId} ${windowId}`, entry);
        }
        const reports: LostStructuralEdit[] = [];
        for (const entry of newest.values()) {
            const { edit, relation } = entry;
            const outcome = relation
                ? this._replaced(edit, relation, doc, edits, outlines)
                : this._drawingGone(edit, deleted, current, outlines);
            if (typeof outcome === 'string') {
                recordCollabTrace(
                    'structural-edit-loss-suppressed',
                    [this._host.glyphName(documentId)],
                    {
                        drawing: edit.drawingId ?? null,
                        item: itemKey(edit.item),
                        commit: edit.commitId,
                        reason: outcome
                    }
                );
            } else reports.push(outcome);
        }
        for (const { edit } of lost) this._settle(edit);
        this._setEdits(documentId, kept);
        this._host.onReplaced(documentId, [
            ...new Set(lost.flatMap(({ edit }) => edit.drawingId ?? []))
        ]);
        for (const report of reports) {
            const inNewer = reports.some(
                (other) =>
                    other !== report &&
                    other.drawingId === report.drawingId &&
                    itemInRanges(report.item, other.lost)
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
        edit: WatchedEdit,
        relation: MapEntryRelation,
        doc: Y.Doc,
        edits: readonly WatchedEdit[],
        outlines: RemoteStructureApply['outlines']
    ): LostStructuralEdit | string {
        const drawingId = edit.drawingId!;
        const own = this._history.get(edit.documentId, edit.item);
        const base = this._history.get(edit.documentId, relation.common);
        if (sameStructure(own, base)) return 'nothing-changed';
        const shapes =
            outlines.get(drawingId) ??
            (own === undefined ? null : readOutline(doc, drawingId, own));
        if (
            sameStructure(own, readStructure(doc, drawingId)) ||
            sameOutline(shapes, readOutline(doc, drawingId))
        )
            return 'same-result';
        const winner = relation.current && itemKey(relation.current);
        const byOwnWindow = edits.some(
            (other) => itemKey(other.item) === winner
        );
        return this._describe(edit, {
            drawingId,
            lost: relation.lost,
            cause: byOwnWindow ? 'own-window' : 'collaborator',
            shapes
        });
    }

    private _drawingGone(
        edit: WatchedEdit,
        deleted: readonly YjsItemRange[],
        current: ReadonlyMap<string, unknown>,
        outlines: RemoteStructureApply['outlines']
    ): LostStructuralEdit | string {
        // Who deletes a drawing deletes every entry they see in it.
        if (itemInRanges(edit.item, deleted)) return 'seen-by-deleter';
        const named = edit.drawingIds?.length === 1 ? edit.drawingIds[0] : null;
        const drawingId = edit.drawingId ?? named;
        return this._describe(edit, {
            drawingId,
            lost: [[edit.item[0], edit.item[1], 1]],
            cause:
                drawingId !== null && current.has(drawingId)
                    ? 'drawing-recreated'
                    : 'drawing-deleted',
            shapes:
                drawingId === null ? null : (outlines.get(drawingId) ?? null)
        });
    }

    private _describe(
        edit: WatchedEdit,
        loss: Pick<
            LostStructuralEdit,
            'drawingId' | 'lost' | 'cause' | 'shapes'
        >
    ): LostStructuralEdit {
        return {
            documentId: edit.documentId,
            glyphName: this._host.glyphName(edit.documentId),
            windowId: edit.windowId,
            commitId: edit.commitId,
            item: edit.item,
            ...loss
        };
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
            const dropped = Math.min(
                edits.length,
                this._editCount - MAX_WATCHED_EDITS
            );
            this._editCount -= dropped;
            if (dropped === edits.length) this._edits.delete(documentId);
            else edits.splice(0, dropped);
        }
    }

    private _settle(edit: WatchedEdit): void {
        this._settled.add(`${edit.documentId} ${itemKey(edit.item)}`);
        if (this._settled.size > MAX_WATCHED_EDITS)
            this._settled.delete(this._settled.values().next().value!);
    }
}
