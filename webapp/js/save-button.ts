/**
 * Save Button Management
 * Handles the save button state and save functionality
 */

import {
    beginLoadingCursor,
    endLoadingCursor,
    withLoadingCursor
} from './loading-cursor';
import { isTourKeyEventAllowed } from './tour-spotlight';
import {
    isPartiallyLoadedFont,
    savesInPlace
} from './font-windows/font-formats';
import { showNotice } from './font-windows/dialogs';
import { reachableMainWindow } from './linked-windows';
import { messageToShow, noteFontLacksEdits } from './missing-edits';
import {
    commitPendingEditsNow,
    flushPendingEdits,
    handPendingEditsToMain,
    type SaveOutcome
} from './pending-edits';
import type { SaveTicket } from './font-document-state';
import type { LinkedEditsArrival } from './window-sync';

declare const $: any;

class SaveButton {
    isSaving: boolean;
    saveEnabled: boolean;
    /** The save in place that is running. */
    private running: Promise<SaveOutcome> | null = null;

    constructor() {
        this.isSaving = false;
        this.saveEnabled = true;

        // Global keyboard shortcut
        $(document).on('keydown', (e: KeyboardEvent) => {
            // Cmd+S (Mac) or Ctrl+S (Windows/Linux)
            // Cmd+Shift+S is reserved for font Save As
            if ((e.metaKey || e.ctrlKey) && e.key === 's' && !e.shiftKey) {
                if (!isTourKeyEventAllowed(e)) {
                    e.preventDefault();
                    return;
                }
                e.preventDefault();
                void this.handleSave();
            }
        });

        // Register UI callbacks with Python backend
        this.registerCallbacks();
    }

    /**
     * Register callback functions that Python can call via js module
     */
    registerCallbacks() {
        // Create JavaScript functions that Python can call via js._fontSaveCallbacks
        window._fontSaveCallbacks = {
            beforeSave: (fontId: string, filename: string) => {
                console.log(
                    '[SaveButton]',
                    `🔵 beforeSave callback: ${filename}`
                );
            },

            afterSave: (fontId: string, filename: string, duration: number) => {
                const callbackStart = performance.now();
                const fname = filename.split('/').pop();
                console.log(
                    '[SaveButton]',
                    `🟢 afterSave callback: ${fname} (Python reported: ${duration.toFixed(2)}s)`
                );

                // Update dirty indicator (font was just saved, so it's clean)
                if (window.fontManager) {
                    window.fontManager.updateDirtyIndicator();
                }

                // Update save button state
                this.isSaving = false;
                this.showSuccess();

                const callbackDuration = performance.now() - callbackStart;
                console.log(
                    '[SaveButton]',
                    `⏱️ afterSave callback completed in ${callbackDuration.toFixed(0)}ms`
                );
            },

            onError: (fontId: string, filename: string, error: string) => {
                console.error('[SaveButton]', `❌ Save failed: ${error}`);
                this.isSaving = false;
                this.showError();
            }
        };

        console.log(
            '[SaveButton]',
            'Save callbacks registered (Python will call via js module)'
        );
    }

    /** For another window: commit what this one hasn’t yet (pending-edits.ts). */
    commitPendingEdits(): boolean {
        return commitPendingEditsNow();
    }

    /** For the main window: as above, and wait until `main` has the edits. */
    handPendingEditsToMain(main: Window): Promise<LinkedEditsArrival> {
        return handPendingEditsToMain(main);
    }

    /** For another window: say here, too, which edits the font misses. */
    tellMissingEdits(message: string): void {
        showNotice(`Not every change is in the font: ${message}`);
        noteFontLacksEdits();
    }

    /**
     * Save the font, in place or through Save As. Resolves when that has
     * ended, with how: code that then discards the font needs `saved`.
     * `alsoTell` shows why it failed in the linked window that asked, too.
     */
    async handleSave(
        alsoTell?: (message: string) => void
    ): Promise<SaveOutcome> {
        if (!this.saveEnabled) {
            return 'failed';
        }

        const tell = (message: string) => {
            showNotice(message);
            alsoTell?.(message);
        };

        // Before the font counts as changed or not.
        try {
            await flushPendingEdits();
        } catch (error) {
            tell(
                `Couldn’t save: ${messageToShow(error, alsoTell !== undefined)}`
            );
            return 'failed';
        }

        // A linked window shows its main window's font. The main window holds
        // the file, its folder layout and the access to it, so it saves.
        const main = reachableMainWindow();
        if (main?.saveButton) {
            // The main window shows its own busy cursor; so does this one.
            const own = window.fontManager?.currentFont?.documentState;
            const mainSaveButton = main.saveButton;
            let outcome: SaveOutcome = 'failed';
            const saveInMain = async () => {
                // The main window saves what it has. This window’s last edits
                // may still be on their way there.
                let arrival: LinkedEditsArrival;
                try {
                    arrival = await handPendingEditsToMain(main);
                } catch (error) {
                    tell(`Couldn’t save: ${messageToShow(error)}`);
                    return;
                }
                if (arrival.kind === 'old-main') {
                    tell(
                        'Couldn’t save from this window: the main window runs an older version of Counterpunch. Save in the main window, then reload it.'
                    );
                    return;
                }
                if (arrival.kind === 'incomplete') {
                    tell(
                        `Couldn’t save: the main window didn’t receive your latest edits. ${arrival.hint}`
                    );
                    mainSaveButton.tellMissingEdits?.(
                        `a linked window’s latest edits didn’t arrive. ${arrival.hint}`
                    );
                    arrival.noteReported?.();
                    return;
                }
                outcome = await withLoadingCursor<SaveOutcome>(() =>
                    mainSaveButton.handleSave(tell)
                );
            };
            if (own) {
                await own.runSave(async (ticket: SaveTicket) => {
                    await saveInMain();
                    // An edit made meanwhile may not have reached the main
                    // window, so a clean font there says nothing about it.
                    return (
                        outcome === 'saved' &&
                        own.changeVersion === ticket.version &&
                        main.fontManager?.currentFont?.documentState
                            .isUnsaved === false
                    );
                });
                await window.fontManager?.updateDirtyIndicator();
            } else await saveInMain();
            this.updateButtonState();
            return outcome;
        }

        // A font with no file yet, or one whose format opens but doesn’t
        // save (.vfj, .sfd, .ttf), goes to Save As. Cloud, GitHub, saved
        // Browser storage fonts, and folder sources (.ufo, .glyphspackage)
        // save in place without a file handle.
        const currentFont = window.fontManager?.currentFont;
        const pluginId = currentFont?.sourcePlugin.getId();
        const hasBackingLocation =
            pluginId === 'cloud' ||
            pluginId === 'github' ||
            (pluginId === 'memory' && currentFont?.path.startsWith('/')) ||
            Boolean(currentFont?.fileHandle || currentFont?.folderSource);
        const needsSaveAs =
            !hasBackingLocation ||
            (pluginId !== 'cloud' && !savesInPlace(currentFont?.path ?? ''));
        if (currentFont && needsSaveAs) {
            return (await window.saveFontAs?.()) ?? 'cancelled';
        }

        // The running save has its own copy of the font: save what changed
        // since then after it.
        while (this.running) await this.running;
        if (!this.hasFontOpen()) return 'failed';
        if (!this.isDirty()) {
            if (!currentFont?.documentState.lacksReportedEdits) return 'saved';
            tell(
                'Nothing was saved: the font has no changes but the edits it’s missing.'
            );
            return 'failed';
        }
        if (currentFont?.sourcePlugin.getId() === 'cloud') {
            // Every edit is on its way already; there is no file to write.
            tell(
                'Your latest edits are still being sent to the cloud. The font is saved as soon as they arrive.'
            );
            return 'failed';
        }
        this.running = this.saveInPlace(tell, alsoTell !== undefined);
        try {
            return await this.running;
        } finally {
            this.running = null;
        }
    }

    private async saveInPlace(
        tell: (message: string) => void,
        isToldInLinked: boolean
    ): Promise<SaveOutcome> {
        const saveStartTime = performance.now();
        console.log('[SaveButton]', '🔵 Save button clicked');

        this.isSaving = true;
        beginLoadingCursor();

        try {
            // Get current font
            const currentFont = window.fontManager?.currentFont;
            if (!currentFont) {
                throw new Error('No font loaded');
            }

            const pluginId = currentFont.sourcePlugin.getId();
            console.log(
                '[SaveButton]',
                `${currentFont.sourcePlugin.getIcon()} Saving to ${pluginId}...`
            );
            const saveOperationStart = performance.now();

            // Sync JSON from object model first
            currentFont.syncJsonFromModel();

            // Save via plugin
            await currentFont.save();

            // Update dirty indicator
            if (window.fontManager) {
                await window.fontManager.updateDirtyIndicator();
            }

            const duration = (performance.now() - saveOperationStart) / 1000;
            console.log(
                '[SaveButton]',
                `✅ Save completed in ${duration.toFixed(2)}s`
            );

            // Trigger callbacks
            if (window._fontSaveCallbacks) {
                window._fontSaveCallbacks.afterSave?.(
                    window.fontManager.currentFontId,
                    currentFont.path,
                    duration
                );
            }

            // Success - callbacks have already handled UI updates
            // Note: isSaving is set to false by afterSave callback
            const totalDuration = performance.now() - saveStartTime;
            console.log(
                '[SaveButton]',
                `⏱️ Total save duration: ${totalDuration.toFixed(0)}ms`
            );
            return 'saved';
        } catch (error) {
            const cancelled =
                error instanceof DOMException && error.name === 'AbortError';
            if (!cancelled) {
                console.error('[SaveButton]', 'Error saving font:', error);
            }
            // Only show error if callbacks haven't already handled it
            // (callbacks might have been called even if we got an error here)
            if (this.isSaving) {
                this.isSaving = false;
                if (!cancelled) this.showError();
                else this.updateButtonState();
            }
            if (!cancelled) {
                // Say why: the button alone only flashes.
                tell(`Couldn’t save: ${messageToShow(error, isToldInLinked)}`);
            }
            return cancelled ? 'cancelled' : 'failed';
        } finally {
            endLoadingCursor();
        }
    }

    /**
     * Update button state based on current font
     */
    updateButtonState() {
        window.dispatchEvent(new CustomEvent('fontSaveStateChanged'));
    }

    hasFontOpen(): boolean {
        return !!window.fontManager?.currentFont;
    }

    isDirty(): boolean {
        return !!window.fontManager?.hasUnsyncedChanges?.(
            window.fontManager?.currentFont
        );
    }

    canSave(): boolean {
        return (
            this.saveEnabled &&
            !this.isSaving &&
            this.hasFontOpen() &&
            this.isDirty()
        );
    }

    canSaveAs(): boolean {
        return (
            this.saveEnabled &&
            !this.isSaving &&
            this.hasFontOpen() &&
            !isPartiallyLoadedFont()
        );
    }

    /**
     * Show success feedback
     */
    showSuccess() {
        this.updateButtonState();
        setTimeout(() => {
            if (!this.isSaving) {
                this.updateButtonState();
            }
        }, 1500);
    }

    /**
     * Show error feedback
     */
    showError() {
        this.updateButtonState();
        setTimeout(() => {
            if (!this.isSaving) {
                this.updateButtonState();
            }
        }, 2000);
    }
}

// Initialize save button when DOM is ready
$(document).ready(() => {
    window.saveButton = new SaveButton();
});
