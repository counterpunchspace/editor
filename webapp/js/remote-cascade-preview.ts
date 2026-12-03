/**
 * Collaborator cascades, shown before their documents arrive.
 *
 * When a collaborator edits a glyph that is live in this window (its room
 * socket is open here), the edit arrives at once. The drawings it recomposes
 * in other glyphs (automatically aligned composites, metrics-key widths)
 * live in their own glyph documents. Those reach this window later, by HTTP
 * catch-up after the sender has uploaded them, so composites lagged behind
 * the base glyph.
 *
 * This window therefore recomposes those drawings itself, with the same
 * cascade the sender ran, as a preview: in its model without recording a
 * change, and in its worker as a preview overlay for the compile. Nothing
 * is written to the documents or sent anywhere. The stored drawings stay the
 * authority:
 *
 * - When a catch-up (or a live packet) brings a previewed drawing, the
 *   documents replace the preview. If the base glyph has moved on in the
 *   meantime, the drawing is recomposed again from the current base.
 * - A preview whose stored drawing never catches up within
 *   `REMOTE_CASCADE_PREVIEW_MAX_MS` is settled: recomposed again from the
 *   current base by the cascade that made it, and written to the documents
 *   when this window may edit, else reverted to them. That happens when two
 *   collaborators recomposed one drawing at once, each from a view missing
 *   the other's source edit, and the stored result went stale. Every window
 *   that saw both edits recomposes the same drawing, so their writes agree.
 */
import type { RecompositionEditKind } from './recomposition-closure';
import { deriveEditKindsFromChangeLogEntries } from './recomposition-closure';
import {
    deriveGlyphNameFromPath,
    deriveDrawingIdFromPath,
    getPathSegments
} from './change-log';
import { recordCollabTrace } from './collab-trace';

export type CascadeDrawingTarget = { glyphName: string; layerId: string };

export type CascadeSource = CascadeDrawingTarget & {
    editKinds: Set<RecompositionEditKind>;
};

export type CascadeEntry = {
    path: string;
    oldValue?: unknown;
    newValue?: unknown;
    replayOldValue?: unknown;
    replayNewValue?: unknown;
    compileEditType?: string | null;
};

export type RemoteCascadePreviewHost = {
    /** This window is in a drag or burst of its own; it keeps its own state. */
    isBusyLocally(): boolean;
    /**
     * Recompose what depends on these source drawings, in the model and
     * without recording. Returns the dependent drawings whose stored data
     * this window now shows ahead of its documents.
     */
    recompose(sources: CascadeSource[]): CascadeDrawingTarget[];
    /** Stage these drawings in the worker overlay; true when staged. */
    stageOverlay(
        targets: CascadeDrawingTarget[],
        shouldCommit?: () => boolean
    ): Promise<boolean>;
    /** Clear the worker preview overlay when a staged preview is invalidated mid-flight. */
    clearOverlay?(): void | Promise<void>;
    /** Compile with the overlay; the text repaints when it lands. */
    requestCompile(): void;
    /** Redraw what shows these glyphs from the model. */
    repaint(glyphNames: string[]): void;
    /**
     * Write these previewed drawings to the documents, or revert them when
     * this window may not edit. `sources` are the collaborator's edits that
     * recomposed them, to recompose them again from the current base;
     * `stillPending` are previews that stay. Returns the drawings written.
     */
    settle(
        targets: CascadeDrawingTarget[],
        sources: CascadeSource[],
        stillPending: CascadeDrawingTarget[]
    ): CascadeDrawingTarget[];
    /**
     * Write the automatic composites among these glyphs, and those built on
     * them, whose stored drawings differ from what their components make
     * now; leave `stillPending` previews alone. Returns the drawings
     * written.
     */
    repairComposites(
        glyphNames: string[],
        stillPending: CascadeDrawingTarget[]
    ): CascadeDrawingTarget[];
    /**
     * Resident glyph names that hold multi-component automatic ligatures,
     * checked when remote kerning or kerning-group edits arrive.
     */
    listAutomaticLigatureGlyphNames?(): string[];
    /**
     * True while an HTTP catch-up for `glyphName` is actively in flight so
     * `expire()` defers settling until the slow catch-up finishes (bounded by
     * `REMOTE_CASCADE_CATCH_UP_MAX_WAIT_MS`).
     */
    isCatchUpInFlight?(glyphName: string): boolean;
};

export type RemoteCascadeClock = {
    now(): number;
    setTimer(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
    clearTimer(handle: ReturnType<typeof setTimeout>): void;
    queue(callback: () => void): void;
};

const realClock: RemoteCascadeClock = {
    now: () =>
        typeof performance !== 'undefined' ? performance.now() : Date.now(),
    setTimer: (callback, ms) => setTimeout(callback, ms),
    clearTimer: (handle) => clearTimeout(handle),
    queue: (callback) => queueMicrotask(callback)
};

/**
 * How long a preview may stay ahead of the documents. It matches the
 * longest time a sender holds a core stamp for its uploads, after which the
 * stored drawings are normally here.
 */
export const REMOTE_CASCADE_PREVIEW_MAX_MS = 10_000;

/**
 * The composite check waits for stored changes to be quiet, but no longer
 * than this after the first change it has not checked yet.
 */
export const REMOTE_CASCADE_CHECK_MAX_WAIT_MS = 60_000;

/** A revert waits this long while the window is busy with its own edit. */
export const REMOTE_CASCADE_BUSY_RETRY_MS = 500;

/** Upper bound on deferring settle while a glyph's HTTP catch-up is in flight. */
export const REMOTE_CASCADE_CATCH_UP_MAX_WAIT_MS =
    REMOTE_CASCADE_PREVIEW_MAX_MS * 3;

function targetKey(target: CascadeDrawingTarget): string {
    return `${target.glyphName}\u0000${target.layerId}`;
}

/** `glyph/drawing` for a key from targetKey, for the collaboration trace. */
function readableKey(key: string): string {
    return key.replace('\u0000', '/');
}

/** The glyph and drawing an entry path writes; drawing null for glyph-wide paths. */
function entryTarget(
    path: string
): { glyphName: string; layerId: string | null } | null {
    const glyphName = deriveGlyphNameFromPath(path);
    if (!glyphName) {
        return null;
    }
    return { glyphName, layerId: deriveDrawingIdFromPath(path) };
}

/** True for a path that replaces the whole glyph (and so all its drawings). */
function isGlyphRootPath(path: string): boolean {
    const segments = getPathSegments(path);
    return segments[0] === 'glyphs' && segments.length <= 2;
}

type RemoteCascadeTimerState =
    | { kind: 'idle' }
    | {
          kind: 'armed';
          handle: ReturnType<typeof setTimeout>;
          dueAt: number;
      };

type PendingCascadeEntry = {
    target: CascadeDrawingTarget;
    expiresAt: number;
    maxExpiresAt: number;
    /** The edits whose cascade last recomposed it. */
    sources: CascadeSource[];
};

export type RemoteCascadePreviewState =
    | {
          kind: 'active';
          sources: Map<string, { source: CascadeSource; expiresAt: number }>;
          pending: Map<string, PendingCascadeEntry>;
          /**
           * Glyphs whose stored drawings changed from outside lately. Once they
           * are quiet, the automatic composites among them and built on them are
           * checked against their components: two collaborators can store a
           * composite at once, each from a view missing the other's component
           * edit, and the stale write can win.
           */
          toCheck: Set<string>;
          checkDueAt: number;
          firstUncheckedAt: number;
          refreshQueued: boolean;
          stageGeneration: number;
          timer: RemoteCascadeTimerState;
      }
    | { kind: 'destroyed' };

export class RemoteCascadePreview {
    private state: RemoteCascadePreviewState = {
        kind: 'active',
        sources: new Map(),
        pending: new Map(),
        toCheck: new Set(),
        checkDueAt: Number.POSITIVE_INFINITY,
        firstUncheckedAt: Number.POSITIVE_INFINITY,
        refreshQueued: false,
        stageGeneration: 0,
        timer: { kind: 'idle' }
    };

    constructor(
        private readonly host: RemoteCascadePreviewHost,
        private readonly clock: RemoteCascadeClock = realClock
    ) {}

    /** Current cascade preview lifecycle state. */
    get lifecycleState(): RemoteCascadePreviewState {
        return this.state;
    }

    /** Glyphs whose composites this window still has to check. */
    get pendingChecks(): string[] {
        return this.state.kind === 'active' ? [...this.state.toCheck] : [];
    }

    /**
     * Immediately run any queued stored-composite repair checks without
     * waiting for the debounce timer. Returns the number of repaired drawings
     * (`0` when nothing needed repair or nothing was queued), or `-1` when
     * skipped because destroyed or locally busy.
     */
    flushPendingChecks(): number {
        if (this.state.kind !== 'active' || this.host.isBusyLocally()) {
            return -1;
        }
        if (!this.state.toCheck.size) {
            return 0;
        }
        const repairedCount = this.runPendingChecks();
        this.armTimer();
        return repairedCount;
    }

    /** Drawings this window shows ahead of its documents. */
    get pendingTargets(): CascadeDrawingTarget[] {
        return this.state.kind === 'active'
            ? [...this.state.pending.values()].map((entry) => entry.target)
            : [];
    }

    /**
     * A collaborator’s live edit of a glyph arrived (by its room socket, or
     * relayed from the main window). Its drawings become cascade sources.
     */
    noteCollaboratorEdit(entries: CascadeEntry[]): void {
        if (this.state.kind !== 'active' || !entries.length) {
            return;
        }
        this.noteStoredChange(entries);
        if (this.state.kind !== 'active') {
            return;
        }
        const editKinds = deriveEditKindsFromChangeLogEntries(entries);
        if (!editKinds.size) {
            return;
        }
        const expiresAt = this.clock.now() + REMOTE_CASCADE_PREVIEW_MAX_MS;
        let added = false;
        for (const entry of entries) {
            const target = entryTarget(String(entry.path || ''));
            if (!target?.layerId) {
                continue;
            }
            const source: CascadeSource = {
                glyphName: target.glyphName,
                layerId: target.layerId,
                editKinds: new Set(editKinds)
            };
            const key = targetKey(source);
            const existing = this.state.sources.get(key);
            if (existing) {
                for (const kind of editKinds) {
                    existing.source.editKinds.add(kind);
                }
                existing.expiresAt = expiresAt;
            } else {
                this.state.sources.set(key, { source, expiresAt });
            }
            added = true;
        }
        if (added) {
            recordCollabTrace(
                'cascade-source',
                [...this.state.sources.values()].map(
                    (entry) => entry.source.glyphName
                ),
                {
                    kinds: [...editKinds],
                    sources: [...this.state.sources.keys()].map(readableKey)
                }
            );
            this.queueRefresh();
        }
    }

    /**
     * The documents changed from outside (a catch-up, or any remote
     * packet). Previewed drawings they now hold are theirs again.
     */
    noteStoredChange(entries: CascadeEntry[]): void {
        if (this.state.kind !== 'active') {
            return;
        }
        this.noteToCheck(entries);
        if (this.state.kind !== 'active' || !this.state.pending.size) {
            return;
        }
        const replaced: string[] = [];
        for (const entry of entries) {
            const path = String(entry.path || '');
            const target = entryTarget(path);
            if (!target) {
                continue;
            }
            if (!isGlyphRootPath(path) && target.layerId) {
                const key = targetKey({
                    glyphName: target.glyphName,
                    layerId: target.layerId
                });
                if (this.state.pending.delete(key)) {
                    replaced.push(readableKey(key));
                }
                continue;
            }
            for (const [key, pendingEntry] of this.state.pending) {
                if (
                    pendingEntry.target.glyphName === target.glyphName &&
                    (target.layerId === pendingEntry.target.layerId ||
                        isGlyphRootPath(path))
                ) {
                    this.state.pending.delete(key);
                    replaced.push(readableKey(key));
                }
            }
        }
        if (replaced.length) {
            recordCollabTrace(
                'cascade-stored',
                replaced.map((key) => key.split('/')[0]),
                { replaced }
            );
        }
        // Recompose again from the current base, since a newer edit may still
        // be ahead of what just arrived. Previews that stay are restaged:
        // any update the worker takes drops its overlay.
        this.queueRefresh();
    }

    destroy(): void {
        if (this.state.kind === 'active') {
            this.clearTimer();
            this.state.sources.clear();
            this.state.pending.clear();
            this.state.toCheck.clear();
        }
        this.state = { kind: 'destroyed' };
    }

    private noteToCheck(entries: CascadeEntry[]): void {
        if (this.state.kind !== 'active') {
            return;
        }
        let added = false;
        let touchesKerningOrGroups = false;
        for (const entry of entries) {
            const path = String(entry.path || '');
            const target = entryTarget(path);
            if (target) {
                this.state.toCheck.add(target.glyphName);
                added = true;
                continue;
            }
            const segs = getPathSegments(path);
            if (
                (segs[0] === 'masters' &&
                    (segs[2] === 'kerning' || segs[2] === 'kerning_rtl')) ||
                segs[0] === 'first_kern_groups' ||
                segs[0] === 'second_kern_groups'
            ) {
                touchesKerningOrGroups = true;
            }
        }
        if (touchesKerningOrGroups) {
            for (const glyphName of this.host.listAutomaticLigatureGlyphNames?.() ??
                []) {
                if (glyphName) {
                    this.state.toCheck.add(glyphName);
                    added = true;
                }
            }
        }
        if (added) {
            const now = this.clock.now();
            this.state.firstUncheckedAt = Math.min(
                this.state.firstUncheckedAt,
                now
            );
            this.state.checkDueAt = Math.min(
                now + REMOTE_CASCADE_PREVIEW_MAX_MS,
                this.state.firstUncheckedAt + REMOTE_CASCADE_CHECK_MAX_WAIT_MS
            );
            this.armTimer();
        }
    }

    private queueRefresh(): void {
        if (this.state.kind !== 'active' || this.state.refreshQueued) {
            return;
        }
        this.state.refreshQueued = true;
        this.clock.queue(() => {
            if (this.state.kind !== 'active') {
                return;
            }
            this.state.refreshQueued = false;
            this.refresh();
        });
    }

    private refresh(): void {
        if (this.state.kind !== 'active') {
            return;
        }
        const state = this.state;
        const now = this.clock.now();
        for (const [key, entry] of state.sources) {
            if (entry.expiresAt <= now) {
                state.sources.delete(key);
            }
        }
        if (this.host.isBusyLocally()) {
            recordCollabTrace('cascade-busy', [], {
                sources: [...state.sources.keys()].map(readableKey)
            });
            // The window’s own drag owns the model and the overlay; its
            // commit, and the catch-ups, bring the stored drawings.
            this.armTimer();
            return;
        }
        let changed: CascadeDrawingTarget[] = [];
        const sources = [...state.sources.values()].map((entry) => ({
            ...entry.source,
            editKinds: new Set(entry.source.editKinds)
        }));
        if (sources.length) {
            // A cascade that cannot be recomposed throws: it means a drawing
            // it reads is incomplete, which no preview may hide.
            changed = this.host.recompose(sources);
        }
        const expiresAt = now + REMOTE_CASCADE_PREVIEW_MAX_MS;
        for (const target of changed) {
            const key = targetKey(target);
            const prev = state.pending.get(key);
            state.pending.set(key, {
                target,
                expiresAt,
                maxExpiresAt: prev
                    ? prev.maxExpiresAt
                    : now + REMOTE_CASCADE_CATCH_UP_MAX_WAIT_MS,
                sources
            });
        }
        this.armTimer();
        if (!state.pending.size) {
            return;
        }
        const targets = this.pendingTargets;
        const glyphNames = [...new Set(targets.map((t) => t.glyphName))];
        this.host.repaint(glyphNames);
        const gen = ++state.stageGeneration;
        const isStillCurrent = (): boolean =>
            this.state.kind === 'active' &&
            gen === this.state.stageGeneration &&
            !this.host.isBusyLocally() &&
            this.state.pending.size > 0;
        void this.host
            .stageOverlay(targets, isStillCurrent)
            .then((staged) => {
                recordCollabTrace('cascade-staged', glyphNames, {
                    staged,
                    targets: targets.map((t) => `${t.glyphName}/${t.layerId}`)
                });
                if (staged && isStillCurrent()) {
                    // Views that read the worker (overview tiles) may have
                    // fetched while the overlay waited for worker updates.
                    this.host.repaint(glyphNames);
                    this.host.requestCompile();
                } else if (
                    staged &&
                    !this.host.isBusyLocally() &&
                    (this.state.kind === 'destroyed' ||
                        (this.state.pending.size === 0 &&
                            gen === this.state.stageGeneration))
                ) {
                    // A settle, stored-change, or destroy invalidated this
                    // preview while staging was in flight and no newer preview
                    // superseded it: clear the stranded worker overlay.
                    void this.host.clearOverlay?.();
                }
            })
            .catch((error) => {
                console.error(
                    '[RemoteCascadePreview] Failed to stage preview overlay:',
                    error
                );
            });
    }

    private armTimer(): void {
        if (this.state.kind !== 'active') {
            return;
        }
        let dueAt = this.state.toCheck.size
            ? this.state.checkDueAt
            : Number.POSITIVE_INFINITY;
        for (const entry of this.state.pending.values()) {
            dueAt = Math.min(dueAt, entry.expiresAt);
        }
        if (
            this.state.timer.kind === 'armed' &&
            dueAt === this.state.timer.dueAt
        ) {
            return;
        }
        this.clearTimer();
        if (!Number.isFinite(dueAt)) {
            return;
        }
        const handle = this.clock.setTimer(
            () => {
                if (this.state.kind === 'active') {
                    this.state.timer = { kind: 'idle' };
                }
                this.expire();
            },
            Math.max(0, dueAt - this.clock.now())
        );
        this.state.timer = { kind: 'armed', handle, dueAt };
    }

    private clearTimer(): void {
        if (this.state.kind === 'active' && this.state.timer.kind === 'armed') {
            this.clock.clearTimer(this.state.timer.handle);
            this.state.timer = { kind: 'idle' };
        }
    }

    private expire(): void {
        if (this.state.kind !== 'active') {
            return;
        }
        const state = this.state;
        const now = this.clock.now();
        const expired: CascadeDrawingTarget[] = [];
        // Entries one refresh recomposed share their sources; each group is
        // settled with its own, since a glyph one cascade recomposes may be
        // a source of another.
        const groups = new Map<CascadeSource[], CascadeDrawingTarget[]>();
        for (const entry of state.pending.values()) {
            if (entry.expiresAt > now) {
                continue;
            }
            if (
                now < entry.maxExpiresAt &&
                this.host.isCatchUpInFlight?.(entry.target.glyphName) === true
            ) {
                entry.expiresAt = Math.min(
                    now + REMOTE_CASCADE_BUSY_RETRY_MS,
                    entry.maxExpiresAt
                );
                continue;
            }
            expired.push(entry.target);
            const group = groups.get(entry.sources);
            if (group) {
                group.push(entry.target);
            } else {
                groups.set(entry.sources, [entry.target]);
            }
        }
        const checkDue = state.toCheck.size > 0 && state.checkDueAt <= now;
        if (!expired.length && !checkDue) {
            this.armTimer();
            return;
        }
        if (this.host.isBusyLocally()) {
            this.clearTimer();
            const dueAt = now + REMOTE_CASCADE_BUSY_RETRY_MS;
            const handle = this.clock.setTimer(() => {
                if (this.state.kind === 'active') {
                    this.state.timer = { kind: 'idle' };
                }
                this.expire();
            }, REMOTE_CASCADE_BUSY_RETRY_MS);
            state.timer = { kind: 'armed', handle, dueAt };
            return;
        }
        for (const target of expired) {
            state.pending.delete(targetKey(target));
        }
        try {
            const written: CascadeDrawingTarget[] = [];
            const unsettled = [...groups.values()];
            for (const [sources, targets] of groups) {
                unsettled.shift();
                // A failed settle throws; the preview is not left standing in
                // for drawings that could not be recomposed.
                written.push(
                    ...this.host.settle(targets, sources, [
                        ...this.pendingTargets,
                        ...unsettled.flat()
                    ])
                );
            }
            if (expired.length) {
                recordCollabTrace(
                    'cascade-settle',
                    expired.map((t) => t.glyphName),
                    {
                        written: written.map(
                            (t) => `${t.glyphName}/${t.layerId}`
                        ),
                        expired: expired.map(
                            (t) => `${t.glyphName}/${t.layerId}`
                        )
                    }
                );
            }
            if (checkDue) {
                this.runPendingChecks();
            }
            // Settling drops the worker's whole overlay (a write by updating
            // the worker, a revert by clearing it); stage what is still pending.
            if (this.state.kind === 'active' && this.state.pending.size) {
                this.queueRefresh();
            }
        } finally {
            if (this.state.kind === 'active') {
                this.armTimer();
            }
        }
    }

    private runPendingChecks(): number {
        if (this.state.kind !== 'active') {
            return 0;
        }
        const glyphNames = [...this.state.toCheck];
        this.state.toCheck.clear();
        this.state.checkDueAt = Number.POSITIVE_INFINITY;
        this.state.firstUncheckedAt = Number.POSITIVE_INFINITY;
        const repaired = this.host.repairComposites(
            glyphNames,
            this.pendingTargets
        );
        recordCollabTrace('cascade-repair', glyphNames, {
            checked: glyphNames,
            written: repaired.map((t) => `${t.glyphName}/${t.layerId}`)
        });
        return repaired.length;
    }
}
