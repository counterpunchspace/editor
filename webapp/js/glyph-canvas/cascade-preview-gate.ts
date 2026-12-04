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
      };

export type CascadePreviewGateRelease<TEvent = void> = {
    wasDirty: boolean;
    latestEvent: TEvent | null;
};

export class CascadePreviewGate<TEvent = void> {
    private _state: CascadePreviewGateState<TEvent> = { kind: 'idle' };

    get state(): CascadePreviewGateState<TEvent> {
        return this._state;
    }

    get isPending(): boolean {
        return this._state.kind === 'pending';
    }

    get isDirty(): boolean {
        return this._state.kind === 'pending' && this._state.dirty;
    }

    arm(
        timeoutMs: number,
        onTimeout: (coalesced: CascadePreviewGateRelease<TEvent>) => void
    ): void {
        const prevDirty = this._state.kind === 'pending' && this._state.dirty;
        const prevEvent =
            this._state.kind === 'pending' ? this._state.latestEvent : null;
        if (this._state.kind === 'pending') {
            clearTimeout(this._state.timer);
        }
        const timer = setTimeout(() => {
            if (this._state.kind !== 'pending' || this._state.timer !== timer) {
                return;
            }
            const coalesced: CascadePreviewGateRelease<TEvent> = {
                wasDirty: this._state.dirty,
                latestEvent: this._state.latestEvent
            };
            this._state = { kind: 'idle' };
            onTimeout(coalesced);
        }, timeoutMs);
        this._state = {
            kind: 'pending',
            timer,
            dirty: prevDirty,
            latestEvent: prevEvent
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
        return result;
    }

    reset(): void {
        if (this._state.kind === 'pending') {
            clearTimeout(this._state.timer);
            this._state = { kind: 'idle' };
        }
    }
}
