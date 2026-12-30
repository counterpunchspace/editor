// Edits the font doesn’t have are reported once; then saving goes on without
// them. So they may only count as reported where the user really sees it.

/** Tells which edits the font lacks. Show it with `messageToShow`. */
export class MissingEditsError extends Error {
    private isShown = false;

    constructor(
        message: string,
        private readonly noteReported: (isShownInLinked: boolean) => void
    ) {
        super(message);
        this.name = 'MissingEditsError';
    }

    noteShown(isShownInLinked: boolean): void {
        if (this.isShown) return;
        this.isShown = true;
        this.noteReported(isShownInLinked);
    }

    /** The same report with more text. */
    withNote(note: string): MissingEditsError {
        return new MissingEditsError(
            `${this.message} ${note}`,
            (isShownInLinked) => this.noteShown(isShownInLinked)
        );
    }
}

/**
 * The text of an error, for a caller that shows it to the user right away:
 * edits that it says are missing count as reported from now on. Don’t call it
 * for a log or a check in the background. `isShownInLinked`: the caller shows
 * it in the linked windows itself.
 */
export function messageToShow(error: unknown, isShownInLinked = false): string {
    // Not `instanceof`: it may come from another window.
    (error as Partial<MissingEditsError> | null)?.noteShown?.(isShownInLinked);
    return error instanceof Error ? error.message : String(error);
}

/** The user was told that this window’s font lacks edits. */
export function noteFontLacksEdits(): void {
    const state = window.fontManager?.currentFont?.documentState;
    if (state) state.lacksReportedEdits = true;
}
