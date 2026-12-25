/**
 * Explicit interactive-edit state machine predicate shared across canvas,
 * compile-filter, change-bridge, and model layers without importing
 * `outline-editor.ts` (avoiding circular dependencies and heavy DOM imports).
 */

export type InteractiveEditState =
    | { kind: 'idle' }
    | { kind: 'dragging' }
    | { kind: 'drag-commit-in-flight' }
    | {
          kind: 'keyboard-preview';
          commitKind: 'idle' | 'pending' | 'committing' | 'writing';
      };

export interface InteractiveEditGuardLike {
    isInteractiveEditActive?: () => boolean;
    draggingSomething?: boolean;
    isDragCommitInFlight?: boolean;
    hasPendingKeyboardPreviewCommit?: () => boolean;
    keyboardPreviewCommitState?: { kind?: string };
}

export function isOutlineEditorInteractiveEditActive(
    oe: InteractiveEditGuardLike | null | undefined
): boolean {
    if (!oe) return false;
    if (typeof oe.isInteractiveEditActive === 'function') {
        return oe.isInteractiveEditActive();
    }
    return Boolean(
        oe.draggingSomething ||
        oe.isDragCommitInFlight ||
        oe.hasPendingKeyboardPreviewCommit?.() ||
        (oe.keyboardPreviewCommitState?.kind ?? 'idle') !== 'idle'
    );
}
