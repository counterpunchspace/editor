import { Font } from '../babelfont-model';
import {
    closeRustDoc,
    copyRustDoc,
    getRustDocRevision,
    retainRustDocHandle
} from '../rust-doc-store';
import {
    applyFontDiffToLiveFont,
    applyOperationsToRustDocHandle,
    detectFontDiffConflicts,
    type ApplyFontDiffResult,
    type FontDiffApplyBridge,
    type FontDiffConflict
} from './font-diff-apply';
import { computeFontDiff, type FontDiff } from './font-diff-model';

export type StagedFontWorkspaceState =
    | { kind: 'idle' }
    | {
          kind: 'active';
          workspaceId: string;
          fontId: string;
          baseHandle: number;
          baseHandleToken: object;
          workHandle: number;
          workFont: Font;
          baseRevision: number;
          turnCount: number;
          cumulativeDiff: FontDiff;
          rebaseConflicts: FontDiffConflict[];
      }
    | {
          kind: 'hibernated';
          workspaceId: string;
          fontId: string;
          baseRevision: number;
          turnCount: number;
          storedDiff: FontDiff;
      }
    | {
          kind: 'applying';
          workspaceId: string;
          fontId: string;
          baseHandle: number;
          workHandle: number;
      };

export interface WakeWorkspaceResult {
    baseHandle: number;
    workHandle: number;
    workFont: Font;
    rebased: boolean;
    conflicts: FontDiffConflict[];
}

export interface RecordTurnResult {
    turnDiff: FontDiff;
    cumulativeDiff: FontDiff;
}

let nextWorkspaceSeq = 1;

/**
 * Reusable speculative font workspace with CoW Rust handles, compact-diff
 * hibernation, and 3-way rebase. Used per chat by the AI Assistant and
 * reusable by other destructive/speculative workflows.
 */
export class StagedFontWorkspace {
    private state: StagedFontWorkspaceState = { kind: 'idle' };
    readonly id: string;

    constructor(id?: string) {
        this.id = id ?? `staged-workspace-${nextWorkspaceSeq++}`;
    }

    getState(): StagedFontWorkspaceState {
        return this.state;
    }

    hasStagedChanges(): boolean {
        if (this.state.kind === 'active') {
            return !this.state.cumulativeDiff.isEmpty;
        }
        if (this.state.kind === 'hibernated') {
            return !this.state.storedDiff.isEmpty;
        }
        return false;
    }

    getCumulativeDiff(): FontDiff | null {
        if (this.state.kind === 'active') return this.state.cumulativeDiff;
        if (this.state.kind === 'hibernated') return this.state.storedDiff;
        return null;
    }

    getActiveWorkHandle(): number | null {
        return this.state.kind === 'active' ? this.state.workHandle : null;
    }

    getActiveBaseHandle(): number | null {
        return this.state.kind === 'active' ? this.state.baseHandle : null;
    }

    getActiveWorkFont(): Font | null {
        return this.state.kind === 'active' ? this.state.workFont : null;
    }

    /**
     * Ensure live `baseHandle` + `workHandle` exist for `liveHandle`.
     * - From `idle`: forks a fresh CoW pair from `liveHandle`.
     * - From `hibernated`: forks a fresh CoW pair from `liveHandle`, checks for
     *   3-way conflicts against `storedDiff`, and replays `storedDiff` onto `workHandle`.
     * - From `active`: returns existing handles if `fontId` matches; if `fontId`
     *   changed, discards the old workspace and starts fresh.
     */
    ensureActive(liveHandle: number, fontId: string): WakeWorkspaceResult {
        if (this.state.kind === 'applying') {
            throw new Error(
                'Cannot activate staged workspace while apply is in progress.'
            );
        }

        if (this.state.kind === 'active') {
            if (this.state.fontId === fontId) {
                return {
                    baseHandle: this.state.baseHandle,
                    workHandle: this.state.workHandle,
                    workFont: this.state.workFont,
                    rebased: false,
                    conflicts: this.state.rebaseConflicts
                };
            }
            this.discard();
        }

        if (this.state.kind === 'hibernated') {
            const prev = this.state;
            if (prev.fontId !== fontId) {
                this.state = { kind: 'idle' };
            } else {
                const liveRev = getRustDocRevision(liveHandle);
                const conflicts =
                    liveRev !== prev.baseRevision
                        ? detectFontDiffConflicts(prev.storedDiff, liveHandle)
                        : [];
                const baseHandle = copyRustDoc(liveHandle);
                const baseHandleToken = retainRustDocHandle(baseHandle);
                const workHandle = copyRustDoc(liveHandle);
                const workFont = new Font(workHandle);
                workFont._trackChanges = false;
                try {
                    if (!prev.storedDiff.isEmpty) {
                        applyOperationsToRustDocHandle(
                            workHandle,
                            prev.storedDiff.operations
                        );
                    }
                    const cumulativeDiff = computeFontDiff(
                        baseHandle,
                        workHandle
                    );
                    this.state = {
                        kind: 'active',
                        workspaceId: this.id,
                        fontId,
                        baseHandle,
                        baseHandleToken,
                        workHandle,
                        workFont,
                        baseRevision: liveRev,
                        turnCount: prev.turnCount,
                        cumulativeDiff,
                        rebaseConflicts: conflicts
                    };
                    return {
                        baseHandle,
                        workHandle,
                        workFont,
                        rebased: true,
                        conflicts
                    };
                } catch (err) {
                    workFont.close();
                    closeRustDoc(baseHandle);
                    throw err;
                }
            }
        }

        // Idle -> Active
        const baseHandle = copyRustDoc(liveHandle);
        const baseHandleToken = retainRustDocHandle(baseHandle);
        const workHandle = copyRustDoc(liveHandle);
        const workFont = new Font(workHandle);
        workFont._trackChanges = false;
        const cumulativeDiff = computeFontDiff(baseHandle, workHandle);
        this.state = {
            kind: 'active',
            workspaceId: this.id,
            fontId,
            baseHandle,
            baseHandleToken,
            workHandle,
            workFont,
            baseRevision: getRustDocRevision(liveHandle),
            turnCount: 0,
            cumulativeDiff,
            rebaseConflicts: []
        };
        return {
            baseHandle,
            workHandle,
            workFont,
            rebased: false,
            conflicts: []
        };
    }

    /**
     * Take a cheap CoW snapshot before one assistant turn/tool sequence so we
     * can compute both this turn's delta and the cumulative workspace diff.
     */
    beginTurnSnapshot(): number {
        if (this.state.kind !== 'active') {
            throw new Error(
                'StagedFontWorkspace must be active before beginning a turn.'
            );
        }
        return copyRustDoc(this.state.workHandle);
    }

    /**
     * Finish one turn, closing `beforeTurnHandle` immediately and updating
     * `cumulativeDiff`.
     */
    finishTurnSnapshot(beforeTurnHandle: number): RecordTurnResult {
        try {
            if (this.state.kind !== 'active') {
                throw new Error(
                    'StagedFontWorkspace must be active to finish a turn.'
                );
            }
            const turnDiff = computeFontDiff(
                beforeTurnHandle,
                this.state.workHandle
            );
            const cumulativeDiff = computeFontDiff(
                this.state.baseHandle,
                this.state.workHandle
            );
            this.state = {
                ...this.state,
                turnCount: this.state.turnCount + (turnDiff.isEmpty ? 0 : 1),
                cumulativeDiff
            };
            return { turnDiff, cumulativeDiff };
        } finally {
            closeRustDoc(beforeTurnHandle);
        }
    }

    /**
     * Hibernate this workspace (e.g. on chat switch): keep only the compact
     * `FontDiff` in JS and release both Rust `RustDoc` handles immediately.
     */
    hibernate(): void {
        if (this.state.kind !== 'active') return;
        const {
            workspaceId,
            fontId,
            baseHandle,
            workFont,
            baseRevision,
            turnCount,
            cumulativeDiff
        } = this.state;

        workFont.close();
        closeRustDoc(baseHandle);

        if (cumulativeDiff.isEmpty) {
            this.state = { kind: 'idle' };
            return;
        }
        this.state = {
            kind: 'hibernated',
            workspaceId,
            fontId,
            baseRevision,
            turnCount,
            storedDiff: cumulativeDiff
        };
    }

    checkConflicts(liveHandle: number): FontDiffConflict[] {
        const diff = this.getCumulativeDiff();
        if (!diff || diff.isEmpty) return [];
        return detectFontDiffConflicts(diff, liveHandle);
    }

    /**
     * Apply the cumulative staged diff to the live font as one undoable
     * transaction, closing all staged handles on success.
     */
    applyToLive(options: {
        label: string;
        liveHandle: number;
        bridge: FontDiffApplyBridge;
        allowOverwriteConflicts?: boolean;
        compileChangeSource?: string | null;
    }): ApplyFontDiffResult {
        if (this.state.kind === 'idle') {
            return { applied: true, conflicts: [] };
        }
        if (this.state.kind === 'applying') {
            throw new Error('Staged workspace apply is already in progress.');
        }

        if (this.state.kind === 'hibernated') {
            const diff = this.state.storedDiff;
            const result = applyFontDiffToLiveFont(diff, options);
            if (result.applied) {
                this.state = { kind: 'idle' };
            }
            return result;
        }

        const prev = this.state;
        const diff = computeFontDiff(prev.baseHandle, prev.workHandle);
        this.state = {
            kind: 'applying',
            workspaceId: prev.workspaceId,
            fontId: prev.fontId,
            baseHandle: prev.baseHandle,
            workHandle: prev.workHandle
        };
        try {
            const result = applyFontDiffToLiveFont(diff, options);
            if (result.applied) {
                prev.workFont.close();
                closeRustDoc(prev.baseHandle);
                this.state = { kind: 'idle' };
            } else {
                this.state = {
                    ...prev,
                    cumulativeDiff: diff
                };
            }
            return result;
        } catch (err) {
            this.state = {
                ...prev,
                cumulativeDiff: diff
            };
            throw err;
        }
    }

    discard(): void {
        if (this.state.kind === 'active') {
            this.state.workFont.close();
            closeRustDoc(this.state.baseHandle);
        } else if (this.state.kind === 'applying') {
            closeRustDoc(this.state.workHandle);
            closeRustDoc(this.state.baseHandle);
        }
        this.state = { kind: 'idle' };
    }
}
