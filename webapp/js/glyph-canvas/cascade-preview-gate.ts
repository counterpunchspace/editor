/**
 * Explicit 1-in-flight gate for cascading drag previews (outline, anchor,
 * sidebearing). Coalesces pointer samples arriving while a preview compile
 * is in flight and arms a safety fallback timer so a dropped or failed
 * preview never stalls paint.
 */

export type CascadePreviewGateState<TEvent = void> =
    | { kind: 'idle' }
    | {
          kind: 'pending';
          timer: ReturnType<typeof setTimeout>;
          dirty: boolean;
          latestEvent: TEvent | null;
          expectedRevision: number;
      };

export type CascadePreviewGateRelease<TEvent = void> = {
    wasDirty: boolean;
    latestEvent: TEvent | null;
};

export class CascadePreviewGate<TEvent = void> {
    private _state: CascadePreviewGateState<TEvent> = { kind: 'idle' };
    private _timedOut = false;

    get state(): CascadePreviewGateState<TEvent> {
        return this._state;
    }

    get isPending(): boolean {
        return this._state.kind === 'pending';
    }

    get hasInFlightPreview(): boolean {
        return this._state.kind === 'pending';
    }

    get timedOut(): boolean {
        return this._timedOut;
    }

    get isDirty(): boolean {
        return this._state.kind === 'pending' && this._state.dirty;
    }

    arm(
        timeoutMs: number,
        onTimeout: (coalesced: CascadePreviewGateRelease<TEvent>) => void,
        expectedRevision = 0
    ): void {
        const prevDirty = this._state.kind === 'pending' && this._state.dirty;
        const prevEvent =
            this._state.kind === 'pending' ? this._state.latestEvent : null;
        if (this._state.kind === 'pending') {
            clearTimeout(this._state.timer);
        }
        this._timedOut = false;
        const normalizedExpected =
            typeof expectedRevision === 'number' &&
            Number.isFinite(expectedRevision) &&
            expectedRevision > 0
                ? expectedRevision
                : 0;
        const timer = setTimeout(() => {
            if (this._state.kind !== 'pending' || this._state.timer !== timer) {
                return;
            }
            const coalesced: CascadePreviewGateRelease<TEvent> = {
                wasDirty: this._state.dirty,
                latestEvent: this._state.latestEvent
            };
            this._state = { kind: 'idle' };
            this._timedOut = true;
            onTimeout(coalesced);
        }, timeoutMs);
        this._state = {
            kind: 'pending',
            timer,
            dirty: prevDirty,
            latestEvent: prevEvent,
            expectedRevision: normalizedExpected
        };
    }

    markDirty(event?: TEvent): boolean {
        if (this._state.kind !== 'pending') {
            return false;
        }
        this._state.dirty = true;
        if (event !== undefined) {
            this._state.latestEvent = event;
        }
        return true;
    }

    /**
     * Release the gate only when `revision` satisfies `expectedRevision`
     * (or when no `expectedRevision` was armed). Returns `false` and leaves
     * the gate armed if a stale preview (`revision < expectedRevision`) lands.
     */
    releaseIfRevisionAtLeast(revision?: number): boolean {
        return this.consumeReleaseIfRevisionAtLeast(revision) !== null;
    }

    consumeReleaseIfRevisionAtLeast(
        revision?: number
    ): CascadePreviewGateRelease<TEvent> | null {
        if (this._state.kind !== 'pending') {
            return { wasDirty: false, latestEvent: null };
        }
        if (
            this._state.expectedRevision > 0 &&
            typeof revision === 'number' &&
            Number.isFinite(revision) &&
            revision < this._state.expectedRevision
        ) {
            return null;
        }
        return this.release();
    }

    release(): CascadePreviewGateRelease<TEvent> {
        if (this._state.kind !== 'pending') {
            return { wasDirty: false, latestEvent: null };
        }
        clearTimeout(this._state.timer);
        const result: CascadePreviewGateRelease<TEvent> = {
            wasDirty: this._state.dirty,
            latestEvent: this._state.latestEvent
        };
        this._state = { kind: 'idle' };
        this._timedOut = false;
        return result;
    }

    reset(): void {
        if (this._state.kind === 'pending') {
            clearTimeout(this._state.timer);
            this._state = { kind: 'idle' };
        }
        this._timedOut = false;
    }
}
