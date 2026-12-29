// Edits the font doesn’t hold yet: text still in a focused field, feature
// code and tabs waiting for their debounce, live kerning, arrow-key nudges.
// Everything that saves, exports, replaces or closes a font commits them
// here first. A main window has its linked windows commit theirs, too.

import { showUnsavedChangesDialog } from './ui/confirm-dialog';
import { showNotice } from './font-windows/dialogs';
import { reachableLinkedWindows } from './linked-windows';

/**
 * How a save ended. `cancelled`: the user stopped it. After anything but
 * `saved` the font still holds unsaved changes.
 */
export type SaveOutcome = 'saved' | 'cancelled' | 'failed';

type PendingEditsCanvas = {
    /**
     * Hook for the canvas: resolves once property field commits and paced
     * kerning writes are in the model; undefined when there are none.
     */
    flushPendingPropertyEdits?: () => Promise<void> | void;
    flushLiveKerningPreview?: () => Promise<void> | void;
    editorTabs?: { flushToFont?: (options?: { force?: boolean }) => boolean };
    contextualPositioning?: { commitPendingNudge?: () => void } | null;
    outlineEditor?: {
        hasPendingKeyboardPreviewCommit?: () => boolean;
        flushPendingKeyboardPreviewCommit?: () => Promise<void>;
    };
};

type TextField = HTMLInputElement | HTMLTextAreaElement;

/** The focused field typed in since it last committed. */
let typedField: TextField | null = null;
/** An input method is composing text in `typedField`. */
let composing = false;

function asTextField(target: EventTarget | null): TextField | null {
    // Ace commits its own text; its hidden textarea holds none of it.
    if (target instanceof HTMLTextAreaElement)
        return target.classList.contains('ace_text-input') ? null : target;
    return target instanceof HTMLInputElement &&
        !['checkbox', 'radio', 'range', 'color', 'file'].includes(target.type)
        ? target
        : null;
}

document.addEventListener(
    'input',
    (event) => {
        typedField = asTextField(event.target) ?? typedField;
    },
    true
);
document.addEventListener('compositionstart', () => (composing = true), true);
document.addEventListener('compositionend', () => (composing = false), true);
document.addEventListener(
    'blur',
    (event) => {
        // When the whole window loses focus the field stays the active one.
        if (
            event.target === typedField &&
            document.activeElement !== typedField
        )
            typedField = null;
    },
    true
);

/**
 * Commit the text typed into the focused field, as leaving the field does,
 * and return to it. Text an input method is still composing is left alone.
 */
function commitActiveField(): boolean {
    const field = typedField;
    if (!field || composing) return false;
    if (document.activeElement !== field) {
        typedField = null;
        return false;
    }
    const { selectionStart, selectionEnd, selectionDirection } = field;
    // A real blur: the browser sends `change` with it, and sends no second
    // one when the user leaves the field later.
    field.blur();
    if (typedField === field) {
        // The window is in the background, where a blur sends no events.
        // Fields that commit on `blur` did so when the window lost focus.
        typedField = null;
        field.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const active = document.activeElement;
    if (field.isConnected && (!active || active === document.body)) {
        field.focus({ preventScroll: true });
        if (selectionStart !== null) {
            field.setSelectionRange(
                selectionStart,
                selectionEnd,
                selectionDirection ?? undefined
            );
        }
    }
    return true;
}

const canvas = () =>
    window.glyphCanvas as unknown as PendingEditsCanvas | undefined;

/** How long a linked window may take to commit its edits and hand them over. */
const HAND_OVER_TIMEOUT_MS = 10000;

/**
 * Commit every pending edit to the font, those in linked windows included;
 * resolves once the font has them. Throws when a linked window’s are missing.
 */
export async function flushPendingEdits(): Promise<void> {
    await flushOwnPendingEdits();
    const linked = reachableLinkedWindows();
    if (linked.length) await Promise.all(linked.map(takePendingEditsOf));
}

async function takePendingEditsOf(linked: Window): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isReceived = await Promise.race([
        linked.saveButton?.handPendingEditsToMain(window) ?? true,
        new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), HAND_OVER_TIMEOUT_MS);
        })
    ]);
    clearTimeout(timer);
    // A window that closed meanwhile sent what it had, and sends no more.
    if (!isReceived && !linked.closed) {
        throw new Error(
            'a linked window’s latest edits didn’t arrive. Try again, or close that window first.'
        );
    }
}

/** Commit the pending edits of this window alone. */
async function flushOwnPendingEdits(): Promise<void> {
    if (commitActiveField()) {
        // Some fields write to the model a few promise turns later.
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
    window.fontInfoManager?.flushPendingFeatureCodeCommit?.();
    // Writes feature code too, so it follows the code typed before it.
    canvas()?.contextualPositioning?.commitPendingNudge?.();
    const properties = canvas()?.flushPendingPropertyEdits?.();
    if (properties) await properties;
    const kerning = canvas()?.flushLiveKerningPreview?.();
    if (kerning) await kerning;
    canvas()?.editorTabs?.flushToFont?.({ force: true });
    await canvas()?.outlineEditor?.flushPendingKeyboardPreviewCommit?.();
}

/**
 * In a linked window: commit its pending edits, and wait until `main`, its
 * main window, has them. False when main didn’t get them in time.
 */
export async function handPendingEditsToMain(main: Window): Promise<boolean> {
    await flushOwnPendingEdits();
    // Without a WindowSync this window has no document yet, so no edits.
    return (
        (await window.windowSync?.waitUntilMainHasAllSent(main.windowSync)) ??
        true
    );
}

/**
 * Commit pending edits without waiting, for a window about to close; in a
 * main window, those of its linked windows, too. Returns true when some are
 * still being written or on their way from there: the font isn’t clean then.
 */
export function commitPendingEditsNow(): boolean {
    const isOwnWriting = commitOwnPendingEditsNow();
    const isLinkedWriting = reachableLinkedWindows().map(commitEditsOf);
    return isOwnWriting || isLinkedWriting.includes(true);
}

/** Commit a linked window’s pending edits; true when there were any. */
function commitEditsOf(linked: Window): boolean {
    const version = () =>
        linked.fontManager?.currentFont?.documentState.changeVersion;
    try {
        const before = version();
        const isWriting = linked.saveButton?.commitPendingEdits() === true;
        return isWriting || version() !== before;
    } catch (error) {
        console.error(
            '[PendingEdits]',
            'Could not commit a linked window’s edits:',
            error
        );
        return !linked.closed;
    }
}

function commitOwnPendingEditsNow(): boolean {
    commitActiveField();
    window.fontInfoManager?.flushPendingFeatureCodeCommit?.();
    // Writes feature code too, so it follows the code typed before it.
    canvas()?.contextualPositioning?.commitPendingNudge?.();
    canvas()?.editorTabs?.flushToFont?.();
    const outline = canvas()?.outlineEditor;
    const writing = [
        canvas()?.flushPendingPropertyEdits?.(),
        canvas()?.flushLiveKerningPreview?.(),
        outline?.hasPendingKeyboardPreviewCommit?.()
            ? outline.flushPendingKeyboardPreviewCommit?.()
            : undefined
    ].filter((write) => write instanceof Promise);
    for (const write of writing) {
        write.catch((error: unknown) =>
            console.error('[PendingEdits]', 'Could not commit an edit:', error)
        );
    }
    return writing.length > 0;
}

/**
 * Before the current font is replaced: offer to save its changes. Resolves
 * true only when nothing would be lost, or the user chose to lose it.
 */
export async function mayReplaceCurrentFont(): Promise<boolean> {
    try {
        await flushPendingEdits();
    } catch (error) {
        showNotice(
            `Couldn’t close the font: ${error instanceof Error ? error.message : String(error)}`
        );
        return false;
    }
    const manager = window.fontManager;
    const font = manager?.currentFont;
    if (!font || !manager.hasUnsyncedChanges?.(font)) return true;
    const choice = await showUnsavedChangesDialog(font.name || 'Untitled');
    if (choice !== 'save') return choice === 'discard';
    // Save picks the way: in place, or Save As for a font without a file.
    if ((await window.saveButton?.handleSave?.()) !== 'saved') return false;
    if (!manager.hasUnsyncedChanges(font)) return true;
    showNotice(
        `${font.name || 'The font'} still has changes that aren’t saved. Try again in a moment.`
    );
    return false;
}
