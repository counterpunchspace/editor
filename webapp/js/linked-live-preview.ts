/**
 * Live previews for linked windows.
 *
 * While a drag or a key burst is going on, the editing window stages its
 * changed drawings in its own worker and keeps the Yjs document untouched until
 * the gesture commits. Linked windows would see nothing before that. The
 * sender therefore also posts those drawings, throttled, and a linked window
 * stages them the same way: its model drawings (without recording a change),
 * its worker overlay, a live compile, a repaint. The commit that follows is
 * an ordinary Yjs update that replaces all of it. Collaborators in other
 * browsers get no previews, only the commit.
 */
import type { Babelfont } from './babelfont';
import { Logger } from './logger';

const console = new Logger('LinkedLivePreview');

export type LivePreviewDrawingRecord = {
    glyphName: string;
    layerId: string;
    layerData: Babelfont.Layer;
};

export type LivePreviewCompile = {
    changeSource: string;
    editType: string | null;
};

export type LivePreviewPayload = {
    /** Compile-facing drawings for the worker overlay (recomposed dependents too). */
    overlay: LivePreviewDrawingRecord[];
    /** Logical drawings for the model; automatic drawings recompose on their own. */
    model: LivePreviewDrawingRecord[];
    compile: LivePreviewCompile | null;
};

type TimerHandle = ReturnType<typeof setTimeout>;

export type LivePreviewClock = {
    now(): number;
    setTimer(callback: () => void, ms: number): TimerHandle;
    clearTimer(handle: TimerHandle): void;
};

const realClock: LivePreviewClock = {
    now: () =>
        typeof performance !== 'undefined' ? performance.now() : Date.now(),
    setTimer: (callback, ms) => setTimeout(callback, ms),
    clearTimer: (handle) => clearTimeout(handle)
};

/**
 * The newest payload goes out at once when the last send is old enough,
 * otherwise after the interval. Older payloads are dropped: a preview is
 * only ever the latest state.
 */
export class LivePreviewThrottle<T> {
    private pending: T | null = null;
    private timer: TimerHandle | null = null;
    private lastSentAt = Number.NEGATIVE_INFINITY;

    constructor(
        private readonly send: (payload: T) => void,
        private readonly intervalMs: number,
        private readonly clock: LivePreviewClock = realClock
    ) {}

    push(payload: T): void {
        const now = this.clock.now();
        const wait = this.lastSentAt + this.intervalMs - now;
        if (wait <= 0 && this.timer === null) {
            this.emit(payload);
            return;
        }
        this.pending = payload;
        if (this.timer === null) {
            this.timer = this.clock.setTimer(
                () => {
                    this.timer = null;
                    const latest = this.pending;
                    this.pending = null;
                    if (latest !== null) {
                        this.emit(latest);
                    }
                },
                Math.max(0, wait)
            );
        }
    }

    /** Send what is waiting now; true when something was sent. */
    flush(): boolean {
        if (this.timer !== null) {
            this.clock.clearTimer(this.timer);
            this.timer = null;
        }
        const latest = this.pending;
        this.pending = null;
        if (latest === null) {
            return false;
        }
        this.emit(latest);
        return true;
    }

    cancel(): void {
        if (this.timer !== null) {
            this.clock.clearTimer(this.timer);
            this.timer = null;
        }
        this.pending = null;
    }

    private emit(payload: T): void {
        this.lastSentAt = this.clock.now();
        this.send(payload);
    }
}

export type LinkedPreviewHost = {
    /** This window is in a drag or burst of its own; it keeps its own state. */
    isBusyLocally(): boolean;
    applyModelDrawings(records: LivePreviewDrawingRecord[]): void;
    /** Put the model drawings back to what the document holds. */
    revertModelDrawings(
        targets: Array<{ glyphName: string; layerId: string }>
    ): void;
    stageOverlay(records: LivePreviewDrawingRecord[]): Promise<boolean>;
    requestCompile(compile: LivePreviewCompile): void;
    repaint(glyphNames: string[]): void | Promise<void>;
    clearOverlay(): void;
    recompile(): void;
};

/**
 * A preview with no news for this long is dropped. Only a sender that
 * vanished without saying so gets here: a drag may pause for a while, and
 * every normal end is a commit, `live-preview-end` or `window-closing`.
 */
export const LINKED_PREVIEW_STALE_MS = 30000;

type PreviewTarget = { glyphName: string; layerId: string };
type QueuedPreview = { previewId: string; payload: LivePreviewPayload };

export type LinkedLivePreviewState =
    | { kind: 'idle' }
    | { kind: 'idle-draining'; drainToken: number }
    | {
          kind: 'active';
          applied: { previewId: string; targets: PreviewTarget[] } | null;
          staleTimer: TimerHandle | null;
          drainToken: number | null;
          queued: QueuedPreview | null;
      }
    | { kind: 'destroyed' };

export class LinkedLivePreviewReceiver {
    private state: LinkedLivePreviewState = { kind: 'idle' };
    private nextDrainToken = 0;

    constructor(
        private readonly host: LinkedPreviewHost,
        private readonly clock: LivePreviewClock = realClock
    ) {}

    /** Current preview receiver lifecycle state. */
    get lifecycleState(): LinkedLivePreviewState {
        return this.state;
    }

    /** @internal Compatibility projection for tests inspecting or staging a queued frame. */
    private get queued(): QueuedPreview | null {
        return this.state.kind === 'active' ? this.state.queued : null;
    }

    private set queued(value: QueuedPreview | null) {
        if (this.state.kind === 'destroyed') {
            return;
        }
        if (value === null) {
            if (this.state.kind === 'active') {
                this.state.queued = null;
                this.transitionToIdleIfEmpty();
            }
            return;
        }
        if (this.state.kind === 'idle') {
            this.state = {
                kind: 'active',
                applied: null,
                staleTimer: null,
                drainToken: null,
                queued: value
            };
        } else if (this.state.kind === 'idle-draining') {
            this.state = {
                kind: 'active',
                applied: null,
                staleTimer: null,
                drainToken: this.state.drainToken,
                queued: value
            };
        } else {
            this.state.queued = value;
        }
    }

    get isPreviewing(): boolean {
        return this.state.kind === 'active' && this.state.applied !== null;
    }

    /** Latest wins: a payload that arrives while one is staging replaces the queued one. */
    receive(previewId: string, payload: LivePreviewPayload): void {
        if (this.state.kind === 'destroyed') {
            return;
        }
        if (this.state.kind === 'idle') {
            this.state = {
                kind: 'active',
                applied: null,
                staleTimer: null,
                drainToken: null,
                queued: { previewId, payload }
            };
        } else if (this.state.kind === 'idle-draining') {
            this.state = {
                kind: 'active',
                applied: null,
                staleTimer: null,
                drainToken: this.state.drainToken,
                queued: { previewId, payload }
            };
        } else {
            this.state.queued = { previewId, payload };
        }
        this.armStaleTimer();
        if (this.state.drainToken === null) {
            void this.drain();
        }
    }

    /** The sender is done. Revert unless its commit has already landed. */
    end(previewId: string): void {
        if (this.state.kind !== 'active') {
            return;
        }
        if (this.state.queued && this.state.queued.previewId === previewId) {
            this.state.queued = null;
        }
        if (this.state.applied && this.state.applied.previewId === previewId) {
            this.revert();
            return;
        }
        this.transitionToIdleIfEmpty();
    }

    /** The sending window closed: what it previewed goes back. */
    endFromWindow(windowId: string): void {
        if (this.state.kind !== 'active') {
            return;
        }
        const prefix = `${windowId}:`;
        if (this.state.queued?.previewId.startsWith(prefix)) {
            this.state.queued = null;
        }
        if (this.state.applied?.previewId.startsWith(prefix)) {
            this.revert();
            return;
        }
        this.transitionToIdleIfEmpty();
    }

    /**
     * A committed update arrived. When it covers previewed drawings it is the
     * authority for those drawings and nothing needs reverting for them; an
     * unrelated commit (another glyph or a collaborator) leaves the preview
     * (and any queued preview frame) in place.
     *
     * Callers pass composite `${glyphName}\u0000${layerId}` keys so two glyphs
     * sharing a station `layerId` never collide; bare `layerId` keys are still
     * matched for backward compatibility with unit tests.
     */
    settle(touchedTargets: Set<string>): void {
        if (this.state.kind !== 'active' || touchedTargets.size === 0) {
            return;
        }
        const matchesTouched = (target: PreviewTarget): boolean =>
            touchedTargets.has(`${target.glyphName}\u0000${target.layerId}`) ||
            touchedTargets.has(target.layerId);

        if (this.state.queued) {
            const queuedModel = this.state.queued.payload.model.filter(
                (record) => !matchesTouched(record)
            );
            const queuedOverlay = this.state.queued.payload.overlay.filter(
                (record) => !matchesTouched(record)
            );
            if (
                queuedModel.length !== this.state.queued.payload.model.length ||
                queuedOverlay.length !==
                    this.state.queued.payload.overlay.length
            ) {
                if (queuedModel.length === 0 && queuedOverlay.length === 0) {
                    this.state.queued = null;
                } else {
                    this.state.queued = {
                        previewId: this.state.queued.previewId,
                        payload: {
                            ...this.state.queued.payload,
                            model: queuedModel,
                            overlay: queuedOverlay
                        }
                    };
                }
            }
        }

        if (!this.state.applied) {
            if (!this.state.queued) {
                this.transitionToIdleIfEmpty();
            }
            return;
        }
        const remaining = this.state.applied.targets.filter(
            (target) => !matchesTouched(target)
        );
        if (remaining.length === this.state.applied.targets.length) {
            return;
        }
        if (remaining.length > 0) {
            this.state.applied = {
                previewId: this.state.applied.previewId,
                targets: remaining
            };
            return;
        }
        const settledPreviewId = this.state.applied.previewId;
        this.state.applied = null;
        if (this.state.queued?.previewId === settledPreviewId) {
            this.state.queued = null;
        }
        if (!this.state.queued) {
            this.transitionToIdleIfEmpty();
        }
    }

    destroy(): void {
        this.clearStaleTimer();
        this.state = { kind: 'destroyed' };
    }

    private transitionToIdleIfEmpty(): void {
        if (
            this.state.kind !== 'active' ||
            this.state.applied ||
            this.state.queued
        ) {
            return;
        }
        const drainToken = this.state.drainToken;
        this.clearStaleTimer();
        this.state =
            drainToken !== null
                ? { kind: 'idle-draining', drainToken }
                : { kind: 'idle' };
    }

    private async drain(): Promise<void> {
        if (this.state.kind !== 'active' || this.state.drainToken !== null) {
            return;
        }
        const token = ++this.nextDrainToken;
        this.state.drainToken = token;
        try {
            while (
                this.state.kind === 'active' &&
                this.state.drainToken === token &&
                this.state.queued
            ) {
                const { previewId, payload } = this.state.queued;
                this.state.queued = null;
                await this.apply(previewId, payload);
            }
        } finally {
            this.finishDrain(token);
        }
    }

    private finishDrain(token: number): void {
        const current = this.state;
        if (current.kind === 'idle-draining' && current.drainToken === token) {
            this.state = { kind: 'idle' };
            return;
        }
        if (current.kind === 'active' && current.drainToken === token) {
            current.drainToken = null;
            if (!current.applied && !current.queued) {
                this.clearStaleTimer();
                this.state = { kind: 'idle' };
            } else if (current.queued) {
                void this.drain();
            }
        }
    }

    private async apply(
        previewId: string,
        payload: LivePreviewPayload
    ): Promise<void> {
        if (this.state.kind !== 'active' || this.host.isBusyLocally()) {
            return;
        }
        if (this.state.applied && this.state.applied.previewId !== previewId) {
            const previous = this.state.applied;
            this.state.applied = null;
            try {
                this.host.revertModelDrawings(previous.targets);
                this.host.clearOverlay();
                if (!payload.compile) {
                    this.host.recompile();
                }
                void this.host.repaint([
                    ...new Set(
                        previous.targets.map((target) => target.glyphName)
                    )
                ]);
            } catch (error) {
                console.warn(
                    'Could not undo the previous live preview:',
                    error
                );
            }
        }
        const targets = new Map<string, PreviewTarget>();
        // Drawings an earlier tick previewed stay to be reverted, even when
        // this tick no longer covers them.
        for (const target of this.state.applied?.targets ?? []) {
            targets.set(`${target.glyphName}\u0000${target.layerId}`, target);
        }
        for (const record of [...payload.model, ...payload.overlay]) {
            targets.set(`${record.glyphName}\u0000${record.layerId}`, {
                glyphName: record.glyphName,
                layerId: record.layerId
            });
        }
        this.state.applied = {
            previewId,
            targets: [...targets.values()]
        };
        try {
            if (payload.model.length) {
                this.host.applyModelDrawings(payload.model);
                // Show the drawings at once: the glyph open in the editor is
                // drawn from the model and need not wait for the worker.
                await this.host.repaint([
                    ...new Set(
                        [...targets.values()].map((target) => target.glyphName)
                    )
                ]);
                if (
                    this.state.kind !== 'active' ||
                    this.state.applied?.previewId !== previewId
                ) {
                    return;
                }
            }
            const staged = payload.overlay.length
                ? await this.host.stageOverlay(payload.overlay)
                : true;
            if (
                this.state.kind !== 'active' ||
                this.state.applied?.previewId !== previewId
            ) {
                // A commit settled, ended, or destroyed the preview while it
                // staged: clear the worker overlay if no newer preview or local
                // edit owns it.
                if (
                    staged &&
                    payload.overlay.length > 0 &&
                    !this.host.isBusyLocally() &&
                    (this.state.kind !== 'active' || !this.state.applied)
                ) {
                    this.host.clearOverlay();
                }
                return;
            }
            // The compile that follows repaints the text.
            if (staged && payload.compile) {
                this.host.requestCompile(payload.compile);
            } else if (!payload.model.length) {
                await this.host.repaint([
                    ...new Set(
                        [...targets.values()].map((target) => target.glyphName)
                    )
                ]);
            }
        } catch (error) {
            console.warn('Could not follow the live preview:', error);
        }
    }

    private revert(): void {
        if (this.state.kind !== 'active') {
            return;
        }
        const active = this.state.applied;
        const drainToken = this.state.drainToken;
        this.clearStaleTimer();
        this.state =
            drainToken !== null
                ? { kind: 'idle-draining', drainToken }
                : { kind: 'idle' };
        if (!active) {
            return;
        }
        try {
            this.host.revertModelDrawings(active.targets);
            this.host.clearOverlay();
            this.host.recompile();
            void this.host.repaint([
                ...new Set(active.targets.map((target) => target.glyphName))
            ]);
        } catch (error) {
            console.warn('Could not undo the live preview:', error);
        }
    }

    private armStaleTimer(): void {
        if (this.state.kind !== 'active') {
            return;
        }
        this.clearStaleTimer();
        this.state.staleTimer = this.clock.setTimer(() => {
            if (this.state.kind === 'active') {
                this.state.staleTimer = null;
            }
            this.revert();
        }, LINKED_PREVIEW_STALE_MS);
    }

    private clearStaleTimer(): void {
        if (this.state.kind === 'active' && this.state.staleTimer !== null) {
            this.clock.clearTimer(this.state.staleTimer);
            this.state.staleTimer = null;
        }
    }
}
