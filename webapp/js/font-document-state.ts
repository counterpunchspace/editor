// What a font has changed since it was last saved. Whether it is unsaved is
// always derived from two versions, never stored, so no writer can call an
// edited font saved.

import type { ChangeLogEntry } from './change-log';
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
    /**
     * The running saves. Each with what a reload replaced since: the font has
     * it from the source as it was, and the save writes over that.
     */
    private readonly openTickets = new Map<SaveTicket, FolderSaveTracker>();
    /**
     * The user was told that the font lacks edits (missing-edits.ts), and
     * nothing was changed or written since.
     */
    lacksReportedEdits = false;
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

    /**
     * The font changed, and `change` says where: the engine’s entries, or the
     * names of the glyphs. If that is unknown (nothing or an empty list), the
     * next save writes everything, and until then only a reload of the whole
     * font makes it saved.
     */
    noteChange(change: ChangeLogEntry[] | string[] = []): void {
        this.version++;
        this.lacksReportedEdits = false;
        const [first] = change;
        if (first === undefined) this.changes.requireFullSave();
        else if (typeof first === 'string')
            this.changes.recordGlyphs(change as string[]);
        else this.changes.recordEntries(change as ChangeLogEntry[]);
    }

    /**
     * Run a save of the font as it is now. The ticket’s version counts as
     * saved once `save` resolves true; otherwise its changes are given back.
     * `isFull`: the target holds nothing of the font yet.
     */
    async runSave(
        save: (ticket: SaveTicket) => Promise<boolean>,
        options?: { isFull?: boolean }
    ): Promise<void> {
        const taken = this.changes.take();
        const ticket: SaveTicket = {
            version: this.version,
            wasUnsaved: this.isUnsaved,
            changes: taken.copy()
        };
        // Asked of this save only: if it fails, the font’s own source still
        // lacks no more than `taken`.
        if (options?.isFull || this.savedVersion === null)
            ticket.changes.requireFullSave();
        const reloaded = new FolderSaveTracker();
        this.openTickets.set(ticket, reloaded);
        let saved = false;
        try {
            saved = await save(ticket);
        } finally {
            this.openTickets.delete(ticket);
            if (saved) {
                this.savedVersion = ticket.version;
                this.lacksReportedEdits = false;
            } else this.changes.restore(taken);
            // Even a failed save may have written over what was reloaded.
            if (!reloaded.isEmpty) {
                if (!saved) this.version++;
                if (this.isUnsaved) this.changes.restore(reloaded);
            }
        }
    }

    /** The font is now what its source holds: reloaded, or moved to a room. */
    matchSource(): void {
        this.changes.reset();
        this.lacksReportedEdits = false;
        this.savedVersion = this.version;
        for (const reloaded of this.openTickets.values())
            reloaded.requireFullSave();
    }

    /**
     * The source is gone: the font is unsaved until a save, edited or not. A
     * save that is running writes elsewhere (Save As), so it counts: a cloud
     * font, the only one that can lose its source, is never saved in place.
     */
    loseSource(): void {
        this.savedVersion = null;
    }

    /**
     * `reload` replaces these glyphs with what their files hold, and returns
     * whether it did. The font is saved afterwards if it was before, or if
     * these glyphs were all that was unsaved.
     */
    reloadGlyphs(names: string[], reload: () => boolean): boolean {
        const wasSaved = this.version === this.savedVersion;
        // What a running save took isn’t in its file yet, and may come back.
        const isEveryChangeHere =
            this.savedVersion !== null && this.openTickets.size === 0;
        // The reload’s own entries name the glyphs that now match their files.
        const before = this.changes.take();
        let isReloaded = false;
        let others: string[] = [];
        try {
            isReloaded = reload();
        } finally {
            const during = this.changes.take();
            this.changes.restore(before);
            if (!isReloaded) this.changes.restore(during);
            else others = during.glyphsBeside(names);
        }
        if (!isReloaded) return false;
        for (const name of names) this.changes.markGlyphClean(name);
        this.changes.recordGlyphs(others);
        for (const reloaded of this.openTickets.values())
            reloaded.recordGlyphs(names);
        if (
            others.length === 0 &&
            (wasSaved || (isEveryChangeHere && this.changes.isEmpty))
        )
            this.savedVersion = this.version;
        return true;
    }
}
