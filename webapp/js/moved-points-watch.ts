/**
 * Points this user moved, to tell when a simultaneous edit by somebody else
 * removed them (CT-98). Splitting a curve, for one, gives it new handles, so
 * a drag of the old ones stays in the document without effect.
 *
 * One rule tells whether the other person had seen the move: every commit
 * writes the glyph’s revision over the one its author had, so a move was seen
 * if its commit is in the history of the revision of the very commit that
 * removed the points. What can’t be told counts as not seen, since a notice
 * too many does less harm than one too few:
 * - Two commits crossed and the mover’s revision is the one that nobody built
 *   upon, until the mover commits again.
 * - Several structures came in one update and only the last one’s content is
 *   left: any of them may have removed the points, so the first counts.
 * - The removing commit has no revision.
 */
import { DRAWING_GEOMETRY_TOPOLOGY_KEY } from './change-bridge-ydoc';
import type * as Y from './rust-yrs';
import { inspectYjsUpdateV1, type YjsItemId } from './rust-yrs';
import type { StructuralEditAuthor } from './structural-edit-watch';

/** What is forgotten is not told; the oldest go first. */
const MAX_COMMITS_PER_GLYPH = 256;
const MAX_GLYPHS = 2048;

type OwnCommit = {
    author: StructuralEditAuthor;
    client: number;
    /** Its first clock and the one after its last. */
    start: number;
    end: number;
    /** False if it wrote positions for another reason, such as undo. */
    isMove: boolean;
};

type MovedPoint = { id: string; item: YjsItemId; commit: OwnCommit };

export type MovedPoints = { drawingId: string; points: MovedPoint[] };

/** A map of the document, with the item of each entry. */
export type MapWithItems = {
    _map: {
        get(key: string): { id: { client: number; clock: number } } | undefined;
    };
};

/** Ids of the points in a drawing’s structure. */
export function pointIds(drawing: Y.Map<unknown>): string[] {
    const structure = drawing.get(DRAWING_GEOMETRY_TOPOLOGY_KEY);
    return typeof structure === 'string' ? pointIdsIn(structure) : [];
}

export function pointIdsIn(structure: string): string[] {
    const { shapes } = JSON.parse(structure) as { shapes: { n?: string[] }[] };
    return shapes.flatMap(({ n }) => n ?? []);
}

export class MovedPointsWatch {
    /** By document, in the order they came. */
    private _commits = new Map<string, OwnCommit[]>();

    note(
        documentId: string,
        update: Uint8Array,
        author: StructuralEditAuthor,
        isMove: boolean
    ): void {
        const { minClocks, maxClocks } = inspectYjsUpdateV1(update);
        const commits = this._commits.get(documentId) ?? [];
        for (const [client, start] of Object.entries(minClocks))
            commits.push({
                author,
                client: Number(client),
                start,
                end: maxClocks[client],
                isMove
            });
        // Set anew, so the glyph edited last is the last to be dropped.
        this._commits.delete(documentId);
        this._commits.set(documentId, commits.slice(-MAX_COMMITS_PER_GLYPH));
        if (this._commits.size > MAX_GLYPHS)
            this._commits.delete(this._commits.keys().next().value!);
    }

    /** The points in the glyph that were last placed by this user’s move. */
    find(
        documentId: string,
        drawingsOf: () => Iterable<readonly [string, Y.Map<unknown>]>
    ): MovedPoints[] {
        const commits = this._commits.get(documentId);
        if (!commits?.some(({ isMove }) => isMove)) return [];
        const byClient = new Map<number, OwnCommit[]>();
        for (const commit of commits) {
            const known = byClient.get(commit.client);
            if (known) known.push(commit);
            else byClient.set(commit.client, [commit]);
        }
        // Rows of the unsent-edit log may come after later edits.
        for (const own of byClient.values())
            own.sort((one, other) => one.start - other.start);
        const commitOf = ({
            client,
            clock
        }: {
            client: number;
            clock: number;
        }) => {
            const own = byClient.get(client);
            if (!own) return undefined;
            let [low, high] = [0, own.length];
            while (low < high) {
                const middle = (low + high) >> 1;
                if (own[middle].end <= clock) low = middle + 1;
                else high = middle;
            }
            return own[low]?.start <= clock ? own[low] : undefined;
        };
        const found: MovedPoints[] = [];
        for (const [drawingId, drawing] of drawingsOf()) {
            const positions = drawing.get('nodePositionsById') as
                MapWithItems | undefined;
            if (!positions) continue;
            const points: MovedPoint[] = [];
            for (const id of pointIds(drawing)) {
                const item = positions._map.get(id)?.id;
                const commit = item && commitOf(item);
                if (commit?.isMove)
                    points.push({
                        id,
                        item: [item!.client, item!.clock],
                        commit
                    });
            }
            if (points.length) found.push({ drawingId, points });
        }
        return found;
    }

    /** Whether one of this user’s commits wrote the item. */
    wrote(documentId: string, [client, clock]: YjsItemId): boolean {
        return !!this._commits
            .get(documentId)
            ?.some(
                (commit) =>
                    commit.client === client &&
                    commit.start <= clock &&
                    clock < commit.end
            );
    }
}
