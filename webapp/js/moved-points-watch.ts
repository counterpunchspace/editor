/**
 * Points this user moved lately, to tell when somebody else’s simultaneous
 * edit removed them (CT-98). Splitting a curve, for one, gives it new
 * handles, so a drag of the old ones stays in the document without effect.
 *
 * An update doesn’t say what its author had seen. A move counts as
 * simultaneous for a short time, and for as long as it may not have been
 * sent.
 */
import { DRAWING_GEOMETRY_TOPOLOGY_KEY } from './change-bridge-ydoc';
import type * as Y from './rust-yrs';
import { inspectYjsUpdateV1, type YjsItemId } from './rust-yrs';
import type { StructuralEditAuthor } from './structural-edit-watch';

/** Time for a move to reach the others and for their edits to come back. */
const SIMULTANEOUS_MS = 10_000;
const MAX_COMMITS_PER_GLYPH = 256;
const MAX_GLYPHS = 2048;

type OwnCommit = {
    author: StructuralEditAuthor;
    /** Its first clock and the one after its last, by client. */
    start: Record<string, number>;
    end: Record<string, number>;
    at: number;
    /** False if it wrote positions for another reason, such as undo. */
    isMove: boolean;
};

export type MovedPoints = {
    drawingId: string;
    author: StructuralEditAuthor;
    points: { id: string; item: YjsItemId }[];
};

type PositionsMap = {
    _map: {
        get(id: string): { id: { client: number; clock: number } } | undefined;
    };
};

/** Ids of the points in a drawing’s structure. */
export function pointIds(drawing: Y.Map<unknown>): string[] {
    const structure = drawing.get(DRAWING_GEOMETRY_TOPOLOGY_KEY);
    if (typeof structure !== 'string') return [];
    const { shapes } = JSON.parse(structure) as { shapes: { n?: string[] }[] };
    return shapes.flatMap(({ n }) => n ?? []);
}

export class MovedPointsWatch {
    /** Oldest first, by document. */
    private _commits = new Map<string, OwnCommit[]>();

    constructor(private _hasUnsentEdits: () => boolean) {}

    note(
        documentId: string,
        update: Uint8Array,
        author: StructuralEditAuthor,
        isMove: boolean
    ): void {
        this._forgetSeen(documentId);
        const { minClocks: start, maxClocks: end } = inspectYjsUpdateV1(update);
        const commits = this._commits.get(documentId) ?? [];
        commits.push({ author, start, end, at: Date.now(), isMove });
        // Set anew, so the glyph edited last is the last to be dropped.
        this._commits.delete(documentId);
        this._commits.set(documentId, commits.slice(-MAX_COMMITS_PER_GLYPH));
        if (this._commits.size > MAX_GLYPHS)
            this._commits.delete(this._commits.keys().next().value!);
    }

    /** The points in the glyph that were last placed by such a move. */
    find(
        documentId: string,
        drawingsOf: () => Iterable<readonly [string, Y.Map<unknown>]>
    ): MovedPoints[] {
        this._forgetSeen(documentId);
        const commits = this._commits.get(documentId);
        if (!commits?.some(({ isMove }) => isMove)) return [];
        const found: MovedPoints[] = [];
        for (const [drawingId, drawing] of drawingsOf()) {
            const positions = drawing.get('nodePositionsById') as
                PositionsMap | undefined;
            const points = !positions
                ? []
                : pointIds(drawing).flatMap((id) => {
                      const item = positions._map.get(id)?.id;
                      const commit =
                          item &&
                          commits.find(
                              ({ start, end }) =>
                                  start[item.client] <= item.clock &&
                                  item.clock < end[item.client]
                          );
                      return commit?.isMove
                          ? [{ id, item: item!, author: commit.author }]
                          : [];
                  });
            if (points.length)
                found.push({
                    drawingId,
                    author: points[points.length - 1].author,
                    points: points.map(({ id, item }) => ({
                        id,
                        item: [item.client, item.clock]
                    }))
                });
        }
        return found;
    }

    private _forgetSeen(documentId: string): void {
        const commits = this._commits.get(documentId);
        if (!commits || this._hasUnsentEdits()) return;
        const recent = commits.filter(
            ({ at }) => Date.now() - at < SIMULTANEOUS_MS
        );
        if (recent.length) this._commits.set(documentId, recent);
        else this._commits.delete(documentId);
    }
}
