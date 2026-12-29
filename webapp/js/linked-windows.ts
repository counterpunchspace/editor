// How a font’s main window and its linked windows (Window → Open In New
// Window) reach each other. They were opened from one another with
// window.open, so they share one thread and can call each other’s objects.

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
            if (win.closed) linkedWindows.delete(win);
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
