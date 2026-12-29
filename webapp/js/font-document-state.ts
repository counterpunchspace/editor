// What a font has changed since it was last saved. Whether it is unsaved is
// always derived from two versions, never stored, so no writer can call an
// edited font saved.

import { FolderSaveTracker } from './folder-source';

/** What one save holds. Edits made after it was taken belong to the next. */
export type SaveTicket = {
    readonly version: number;
    /** The changes to write; nobody else has them until the save ends. */
    readonly changes: FolderSaveTracker;
    /** Whether the font was unsaved when the save began. */
    readonly wasUnsaved: boolean;
};

/** One per `OpenedFont`; a linked window’s font has its own. */
export class FontDocumentState {
    private version = 0;
    /** The version the source holds; null while no source holds the font. */
    private savedVersion: number | null = 0;
    private readonly openTickets = new Set<SaveTicket>();
    /** What changed since the last save, so that saving writes only that. */
    readonly changes = new FolderSaveTracker();

    constructor(private readonly isCloudBacked: () => boolean) {}

    /** Goes up with every change of the font, whoever made it. */
    get changeVersion(): number {
        return this.version;
    }

    /**
     * Whether the font differs from its file. Never true for a cloud font,
     * which has no file: ask `FontManager.hasUnsyncedChanges`, which counts
     * the edits the cloud doesn’t have yet.
     */
    get isUnsaved(): boolean {
        return !this.isCloudBacked() && this.version !== this.savedVersion;
    }

    noteChange(): void {
        this.version++;
    }

    /**
     * Run a save of the font as it is now. The ticket’s version counts as
     * saved once `save` resolves true; otherwise its changes are given back.
     */
    async runSave(
        save: (ticket: SaveTicket) => Promise<boolean>
    ): Promise<void> {
        const ticket: SaveTicket = {
            version: this.version,
            wasUnsaved: this.isUnsaved,
            changes: this.changes.take()
        };
        // Nothing of the font is in a source yet.
        if (this.savedVersion === null) ticket.changes.requireFullSave();
        this.openTickets.add(ticket);
        let saved = false;
        try {
            saved = await save(ticket);
        } finally {
            // Void once `loseSource` ran: what was written is not the font’s.
            if (this.openTickets.delete(ticket)) {
                if (saved) this.savedVersion = ticket.version;
                else this.changes.restore(ticket.changes);
            }
        }
    }

    /** The font is now what its source holds: reloaded, or moved to a room. */
    matchSource(): void {
        this.changes.reset();
        this.savedVersion = this.version;
    }

    /** The source is gone: the font is unsaved until a save, edited or not. */
    loseSource(): void {
        this.openTickets.clear();
        this.savedVersion = null;
    }

    /**
     * `reload` replaces these glyphs with what their files hold, and returns
     * whether it did. The font is saved afterwards if it was before, or if
     * these glyphs were all that was unsaved.
     */
    reloadGlyphs(names: string[], reload: () => boolean): boolean {
        const wasSaved = this.version === this.savedVersion;
        // With nothing recorded the change could be anywhere (see `plan`), and
        // what a running save took may still come back.
        const isEveryChangeKnown =
            this.savedVersion !== null &&
            this.openTickets.size === 0 &&
            names.some((name) => this.changes.isGlyphDirty(name));
        if (!reload()) return false;
        for (const name of names) this.changes.markGlyphClean(name);
        if (wasSaved || (isEveryChangeKnown && this.changes.isEmpty))
            this.savedVersion = this.version;
        return true;
    }
}
