/**
 * Points this user moved, to tell when a simultaneous edit by somebody else
 * removed them (CT-98). Splitting a curve, for one, gives it new handles, so
 * a drag of the old ones stays in the document without effect.
 *
 * What the other person had seen is in the document: every commit writes the
 * glyph’s revision over the one its author had, so theirs builds on the
 * revision of each commit they had, however late it is sent. Only when two
 * commits crossed, one of the two revisions is built upon by nobody; then a
 * short time has to decide.
 */
import { DRAWING_GEOMETRY_TOPOLOGY_KEY } from './change-bridge-ydoc';
import {
    GLYPH_SYNC_MAP_KEY,
    GLYPH_SYNC_REVISION_KEY
} from './filesystem-plugins/cloud-document-set';
import type * as Y from './rust-yrs';
import APP_SETTINGS from './settings';
import { inspectYjsUpdateV1, type YjsItemId } from './rust-yrs';
import type { StructuralEditAuthor } from './structural-edit-watch';

/** What is forgotten is not told; the oldest go first. */
const MAX_COMMITS_PER_GLYPH = 256;
const MAX_GLYPHS = 2048;
/** Commits after a move whose revisions tell that it was seen. */
const MAX_LATER_COMMITS = 16;
/**
 * After two commits crossed, both people have both once the one that came
 * first is followed by the other: a cloud send may be held as long as a burst
 * of edits lasts, and then takes a second or two there and back.
 */
const CROSSING_MS = APP_SETTINGS.EDIT_BURST_MAX_MS + 2000;
/** A commit ends with its revision, and the generation if that changed. */
const REVISION_FROM_END = 2;

type OwnCommit = {
    author: StructuralEditAuthor;
    client: number;
    /** Its first clock and the one after its last. */
    start: number;
    end: number;
    /** False if it wrote positions for another reason, such as undo. */
    isMove: boolean;
    /** When somebody else’s edit of the glyph first came in after it. */
    answeredAt?: number;
    /** Somebody else’s revision had replaced its own before. */
    isCrossed?: boolean;
    revision?: YjsItemId;
};

type MovedPoint = { id: string; item: YjsItemId; commit: OwnCommit };

export type MovedPoints = { drawingId: string; points: MovedPoint[] };

/** A map of the document, with the item of each entry. */
type MapWithItems = {
    _map: {
        get(key: string): { id: { client: number; clock: number } } | undefined;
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
    /** By document; those of one client in the order of their clocks. */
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
        // Rows of the unsent-edit log may come after later edits.
        commits.sort((one, other) => one.start - other.start);
        // Set anew, so the glyph edited last is the last to be dropped.
        this._commits.delete(documentId);
        this._commits.set(documentId, commits.slice(-MAX_COMMITS_PER_GLYPH));
        if (this._commits.size > MAX_GLYPHS)
            this._commits.delete(this._commits.keys().next().value!);
    }

    /** Call when an edit by somebody else comes in. */
    noteRemote(documentId: string): void {
        for (const commit of this._commits.get(documentId) ?? [])
            commit.answeredAt ??= Date.now();
    }

    /** Call with what `find` found, before the edit is applied. */
    noteCrossed(doc: Y.Doc, moved: readonly MovedPoints[]): void {
        const commits = [
            ...new Set(
                moved.flatMap(({ points }) =>
                    points.map(({ commit }) => commit)
                )
            )
        ].filter((commit) => this._revisionOf(doc, commit));
        if (!commits.length) return;
        const { states } = doc.structureEntryStates(
            commits.map(({ revision }) => revision!),
            []
        );
        for (const [index, commit] of commits.entries()) {
            const state = states[index];
            commit.isCrossed = typeof state !== 'number' && !state[1];
        }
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

    /**
     * Whether the writer of the structure entry `by` had this user’s commit.
     * True also when the commit has no revision: then nothing can be told.
     */
    wasSeen(
        documentId: string,
        doc: Y.Doc,
        commit: OwnCommit,
        by: YjsItemId
    ): boolean {
        const own = (this._commits.get(documentId) ?? []).filter(
            ({ client, start }) =>
                client === commit.client && start >= commit.start
        );
        // Whoever had a later commit of this client had this one.
        const revisions = own
            .slice(0, MAX_LATER_COMMITS)
            .map((later) => this._revisionOf(doc, later))
            .filter((item): item is YjsItemId => item !== null);
        if (!revisions.length) return true;
        const [client, clock] = by;
        // Their revision is behind the structure in the same commit.
        const { states } = doc.structureEntryStates(revisions, [
            [client, clock, 0x7fffffff]
        ]);
        if (states.some((state) => typeof state !== 'number' && state[2]))
            return true;
        return (
            !!commit.isCrossed &&
            Date.now() - (commit.answeredAt ?? Date.now()) > CROSSING_MS
        );
    }

    /** The entry `commit` wrote as the glyph’s revision. */
    private _revisionOf(doc: Y.Doc, commit: OwnCommit): YjsItemId | null {
        if (commit.revision) return commit.revision;
        const sync = doc.getMap(GLYPH_SYNC_MAP_KEY) as unknown as MapWithItems;
        const current = sync._map.get(GLYPH_SYNC_REVISION_KEY)?.id;
        if (!current) return null;
        const first = Math.max(commit.start, commit.end - REVISION_FROM_END);
        for (let clock = commit.end - 1; clock >= first; clock -= 1) {
            const item: YjsItemId = [commit.client, clock];
            const newest = doc.mapEntryRelation(item)?.current;
            if (newest?.[0] === current.client && newest[1] === current.clock)
                return (commit.revision = item);
        }
        return null;
    }
}
