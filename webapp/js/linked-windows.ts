// How a font’s main window and its linked windows (Window → Open In New
// Window) reach each other. They were opened from one another with
// window.open, so they share one thread and can call each other’s objects.

import type { WindowSync } from './window-sync';

/** The linked windows opened from this main window, however indirectly. */
const linkedWindows = (window.linkedEditorWindows ??= new Set<Window>());

/**
 * The main window of this linked window’s font, while it can be reached.
 */
export function reachableMainWindow(): Window | null {
    if (!window.windowRole?.isLinkedWindow?.()) return null;
    const path = window.fontManager?.currentFont?.path;
    let candidate: Window | null = window.opener;
    // A linked window may have been opened from another linked window.
    for (let hops = 0; candidate && hops < 8; hops += 1) {
        try {
            if (
                candidate.windowRole?.isMainWindow?.() &&
                candidate.fontManager?.currentFont?.path === path
            ) {
                return candidate;
            }
            candidate = candidate.opener;
        } catch {
            return null;
        }
    }
    return null;
}

/** What else holds this window’s closed linked windows (window-buttons.ts). */
const closedWindowReleases = new Set<() => void>();

export function onLinkedWindowClosed(release: () => void): void {
    closedWindowReleases.add(release);
}

/**
 * A linked window has closed. A reference to a closed window keeps its whole
 * JavaScript memory, some 20 MB, so let go of it now and not at the next save.
 */
export function letGoOfClosedWindows(): void {
    closedLinkedWindowsStillSending();
    for (const release of closedWindowReleases) release();
}

/** Make a linked window known to the font’s main window. */
export function rememberLinkedWindow(win: Window): void {
    (reachableMainWindow()?.linkedEditorWindows ?? linkedWindows).add(win);
}

/** In a main window: its open linked windows that hold the same document. */
export function reachableLinkedWindows(): Window[] {
    const ownSync = window.windowSync;
    if (!ownSync || !window.windowRole?.isMainWindow?.()) return [];
    return [...linkedWindows].filter((win) => {
        try {
            return (
                !win.closed &&
                win.windowRole?.isLinkedWindow?.() === true &&
                win.windowSync?.channelName === ownSync.channelName
            );
        } catch {
            return false; // navigated away
        }
    });
}

/** When the document closes: no later one waits for what they sent. */
export function forgetClosedLinkedWindows(): void {
    for (const win of linkedWindows) if (win.closed) linkedWindows.delete(win);
}

/**
 * In a main window: the WindowSyncs of closed linked windows whose last edits
 * it hasn’t read yet. The other closed windows are forgotten.
 */
export function closedLinkedWindowsStillSending(): WindowSync[] {
    const ownSync = window.windowSync;
    if (!ownSync || !window.windowRole?.isMainWindow?.()) return [];
    const sending: WindowSync[] = [];
    for (const win of linkedWindows) {
        try {
            if (!win.closed) continue;
            const sync = win.windowSync;
            if (
                sync?.channelName === ownSync.channelName &&
                ownSync.hasUnreadEditsOf(sync)
            )
                sending.push(sync);
            else linkedWindows.delete(win);
        } catch {
            linkedWindows.delete(win); // navigated away
        }
    }
    return sending;
}
