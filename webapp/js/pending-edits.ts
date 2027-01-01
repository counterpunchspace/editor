// Edits the font doesn’t hold yet: text still in a focused field, feature
// code and tabs waiting for their debounce, live kerning, arrow-key nudges.
// Everything that saves, exports, replaces or closes a font commits them
// here first. A main window has its linked windows commit theirs, too.

import { openQuestion, showUnsavedChangesDialog } from './ui/confirm-dialog';
import { showNotice } from './font-windows/dialogs';
import {
    closedLinkedWindowsStillSending,
    reachableLinkedWindows
} from './linked-windows';
import {
    MissingEditsError,
    messageToShow,
    noteFontLacksEdits
} from './missing-edits';
import type { OpenedFont } from './font-manager';
import type { LinkedEditsArrival } from './window-sync';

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

/** The focused field for the font typed in since it last committed. */
let typedField: TextField | null = null;
/** An input method is composing text in `typedField`. */
let composing = false;

/**
 * Fields that say of themselves that their text never goes into the font.
 * Any other field counts as one that may write to it.
 */
const NOT_FOR_THE_FONT =
    '[type="search"], [role="searchbox"], [type="email"], [data-no-font-edits]';

function asTextField(target: EventTarget | null): TextField | null {
    if (target instanceof Element && target.matches(NOT_FOR_THE_FONT))
        return null;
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

const pendingCommits = new Set<Promise<void>>();
/** Why commits failed that the user wasn’t told about yet. */
const failedCommits = new Set<{ reason: string }>();

const messageOf = (error: unknown) =>
    error instanceof Error ? error.message : String(error);

/**
 * For a field whose commit waits for something (glyphs to load, a question)
 * before it writes to the font: saving waits for it, and closing asks. If it
 * fails, the next save says so. The returned promise fails, too, so that an
 * error nobody handles still shows up as one.
 */
export function trackPendingCommit(commit: Promise<void>): Promise<void> {
    const tracked = commit
        .catch((error: unknown) => {
            failedCommits.add({ reason: messageOf(error) });
        })
        .finally(() => pendingCommits.delete(tracked));
    pendingCommits.add(tracked);
    return commit.then();
}

/** Why commits failed, until the user was told. */
function requireNoFailedCommits(): void {
    if (!failedCommits.size) return;
    const failed = [...failedCommits];
    const reasons = new Set(failed.map(({ reason }) => reason));
    throw new MissingEditsError(
        `an edit didn’t get into the font (${[...reasons].join(', ')}). Make it again, or try again to go on without it.`,
        () => {
            for (const commit of failed) failedCommits.delete(commit);
            noteFontLacksEdits();
        }
    );
}

/** Wait for the commits that wait for something, but not without limit. */
async function waitForPendingCommits(): Promise<void> {
    if (!pendingCommits.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
            const question = openQuestion();
            const role = window.windowRole;
            const where = role?.isLinkedWindow?.()
                ? ` in the window “${role.getRoleLabel()}”`
                : '';
            reject(
                new Error(
                    question
                        ? `“${question}”${where} waits for your answer. Answer it, then try again.`
                        : `an edit${where} isn’t finished yet. Try again in a moment.`
                )
            );
        }, COMMIT_TIMEOUT_MS);
    });
    try {
        while (pendingCommits.size)
            await Promise.race([Promise.all(pendingCommits), limit]);
    } finally {
        clearTimeout(timer);
    }
}

const canvas = () =>
    window.glyphCanvas as unknown as PendingEditsCanvas | undefined;

/** How long a field’s commit may take, for example waiting for an answer. */
const COMMIT_TIMEOUT_MS = 10000;
/**
 * How long a linked window may take to commit its edits and hand them over.
 * Longer than it takes itself to give up and say why.
 */
const HAND_OVER_TIMEOUT_MS = 20000;
/** How often to look whether that window was closed. */
const CLOSED_POLL_MS = 100;

let runningFlush: Promise<void> | null = null;

/**
 * Commit every pending edit to the font, those in linked windows included;
 * resolves once the font has them. Throws when some are missing. Those that
 * can’t be waited for count as reported once the error was shown through
 * `messageToShow`; the next flush then goes on without them. So only call
 * this for something whose failure the user sees.
 */
export async function flushPendingEdits(): Promise<void> {
    // A running flush that fails does so for this caller, too. After one that
    // succeeds, there may be edits made since it began.
    while (runningFlush) await runningFlush;
    runningFlush = flushAllPendingEdits().finally(() => (runningFlush = null));
    await runningFlush;
}

async function flushAllPendingEdits(): Promise<void> {
    await flushOwnPendingEdits();
    if (!window.windowRole?.isMainWindow?.()) return;
    requireArrivals(
        await Promise.allSettled([
            ...reachableLinkedWindows().map(takePendingEditsOf),
            ...closedLinkedWindowsStillSending().map((sync) =>
                sync.waitUntilMainHasAllSent(window.windowSync)
            )
        ])
    );
    // Edits from windows closed since may still wait for their glyph.
    requireArrivals(
        await Promise.allSettled([
            window.windowSync?.waitForHeldLinkedEdits?.()
        ])
    );
}

/**
 * Throw for the edits that `flushPendingEdits` is already sure to miss, for
 * callers that must do something in between that can’t be undone.
 */
export function requireNoKnownMissingEdits(): void {
    requireNoFailedCommits();
    if (!window.windowRole?.isMainWindow?.()) return;
    if (reachableLinkedWindows().some(isOlderVersion))
        throw new Error(OLDER_VERSION);
    const value = window.windowSync?.unreportedLostEdits?.();
    requireArrivals([{ status: 'fulfilled', value }]);
}

function requireArrivals(
    results: PromiseSettledResult<LinkedEditsArrival | undefined>[]
): void {
    const missing = new Set<string>();
    const reports: (() => void)[] = [];
    for (const result of results) {
        if (result.status === 'rejected') {
            const { reason } = result;
            missing.add(messageOf(reason));
            if (typeof reason?.noteShown === 'function')
                reports.push(() => messageToShow(reason));
        } else if (result.value?.kind === 'incomplete') {
            const { hint, noteReported } = result.value;
            missing.add(
                `a linked window’s latest edits didn’t arrive. ${hint}`
            );
            if (noteReported) reports.push(noteReported);
        }
    }
    if (!missing.size) return;
    const message = [...missing].join(' ');
    throw new MissingEditsError(message, (isShownInLinked) => {
        for (const report of reports) report();
        if (reports.length) noteFontLacksEdits();
        if (!isShownInLinked)
            for (const linked of reachableLinkedWindows())
                linked.saveButton?.tellMissingEdits?.(message);
    });
}

const OLDER_VERSION =
    'a linked window runs an older version of Counterpunch. Close that window, then try again.';

/** Whether a linked window has edits it can’t hand over the current way. */
const isOlderVersion = ({ saveButton }: Window) =>
    !!saveButton && typeof saveButton.handPendingEditsToMain !== 'function';

async function takePendingEditsOf(
    linked: Window
): Promise<LinkedEditsArrival | undefined> {
    const { saveButton, windowSync } = linked;
    // Still starting: nothing was edited there yet.
    if (!saveButton || !windowSync) return undefined;
    if (isOlderVersion(linked)) throw new Error(OLDER_VERSION);
    const started = Date.now();
    let watch: ReturnType<typeof setInterval> | undefined;
    const arrival = new Promise<LinkedEditsArrival>((resolve, reject) => {
        watch = setInterval(() => {
            // Once a window is closed, its promise may never settle. What it
            // sent on the way out still arrives.
            if (linked.closed) {
                clearInterval(watch);
                resolve(windowSync.waitUntilMainHasAllSent(window.windowSync));
            } else if (Date.now() - started > HAND_OVER_TIMEOUT_MS) {
                resolve({
                    kind: 'incomplete',
                    hint: 'Try again, or close that window first.',
                    mayStillArrive: true
                });
            }
        }, CLOSED_POLL_MS);
        saveButton
            .handPendingEditsToMain(window)
            .then(resolve, (error: unknown) => {
                if (!linked.closed) reject(error);
            });
    });
    try {
        return await arrival;
    } finally {
        clearInterval(watch);
    }
}

/** Commit the pending edits of this window alone. */
export async function flushOwnPendingEdits(): Promise<void> {
    if (commitActiveField()) {
        // Some fields write to the model a few promise turns later.
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await waitForPendingCommits();
    window.patchSyncEngine?.settleNames?.();
    window.fontInfoManager?.flushPendingFeatureCodeCommit?.();
    // Writes feature code too, so it follows the code typed before it.
    canvas()?.contextualPositioning?.commitPendingNudge?.();
    const properties = canvas()?.flushPendingPropertyEdits?.();
    if (properties) await properties;
    const kerning = canvas()?.flushLiveKerningPreview?.();
    if (kerning) await kerning;
    canvas()?.editorTabs?.flushToFont?.({ force: true });
    await canvas()?.outlineEditor?.flushPendingKeyboardPreviewCommit?.();
    requireNoFailedCommits();
}

/**
 * In a linked window: commit its pending edits, and wait until `main`, its
 * main window, has them.
 */
export async function handPendingEditsToMain(
    main: Window
): Promise<LinkedEditsArrival> {
    await flushOwnPendingEdits();
    // Without a WindowSync this window has no document yet, so no edits.
    return (
        (await window.windowSync?.waitUntilMainHasAllSent(main.windowSync)) ?? {
            kind: 'complete'
        }
    );
}

/**
 * Commit pending edits without waiting, for a window about to close; in a
 * main window, those of its linked windows, too. Returns true when some are
 * still being written or on their way from there: the font isn’t clean then.
 * `ignoreReported`: not for edits the user knows are missing.
 */
export function commitPendingEditsNow(
    options: { ignoreReported?: boolean } = {}
): boolean {
    const { ignoreReported = false } = options;
    const isOwnWriting = commitOwnPendingEditsNow();
    const isLinkedWriting = reachableLinkedWindows().map((linked) =>
        commitEditsOf(linked, ignoreReported)
    );
    return (
        isOwnWriting ||
        isLinkedWriting.includes(true) ||
        closedLinkedWindowsStillSending().length > 0 ||
        lacksEditsOfLinkedWindows(ignoreReported)
    );
}

const lacksEditsOfLinkedWindows = (ignoreReported = false) =>
    window.windowRole?.isMainWindow?.() === true &&
    window.windowSync?.lacksLinkedEdits?.(undefined, ignoreReported) === true;

/** Commit a linked window’s pending edits; true when main lacks any of it. */
function commitEditsOf(linked: Window, ignoreReported: boolean): boolean {
    try {
        const isWriting = linked.saveButton?.commitPendingEdits?.() === true;
        return (
            isWriting ||
            window.windowSync?.lacksLinkedEdits(
                linked.windowSync,
                ignoreReported
            ) === true
        );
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
    // Whatever the field does with its text may take it a moment.
    const wasTyping = commitActiveField();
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
    return (
        wasTyping ||
        pendingCommits.size > 0 ||
        failedCommits.size > 0 ||
        writing.length > 0
    );
}

/** Commit what is still being typed or moved; whether edits are missing. */
async function commitOrReportMissing(): Promise<boolean> {
    let isMissingEdits = false;
    try {
        await flushPendingEdits();
    } catch (error) {
        // They may never arrive, so the user decides, as for other changes.
        isMissingEdits = true;
        showNotice(`Not every change is in the font: ${messageToShow(error)}`);
    }
    // Known to be missing, but they could still come: ask all the same.
    return isMissingEdits || lacksEditsOfLinkedWindows();
}

const CLOUD_SEND_WAIT_MS = 2000;

/**
 * A connected cloud font sends each edit at once, so what it still has to
 * send right after a save or an edit is gone in a moment. Offline, or when
 * the cloud doesn’t answer, the caller asks the user.
 */
async function waitForCloudSends(font: OpenedFont): Promise<void> {
    const deadline = performance.now() + CLOUD_SEND_WAIT_MS;
    while (
        window.fontManager?.currentFont === font &&
        window.fontManager.hasUnsyncedChanges(font) &&
        ['connected', 'syncing'].includes(
            window.cloudPlugin?.connectionStatus ?? ''
        ) &&
        performance.now() < deadline
    )
        await new Promise((resolve) => setTimeout(resolve, 25));
}

/**
 * Before the current font is replaced: offer to save its changes. Resolves
 * true only when nothing would be lost, or the user chose to lose it.
 */
export async function mayReplaceCurrentFont(): Promise<boolean> {
    let isMissingEdits = await commitOrReportMissing();
    const manager = window.fontManager;
    const font = manager?.currentFont;
    if (
        font?.isCloudBacked?.() &&
        !isMissingEdits &&
        manager.hasUnsyncedChanges?.(font)
    ) {
        await waitForCloudSends(font);
        // The user could go on meanwhile: open another font, or begin an
        // edit that isn’t in the font yet.
        if (manager.currentFont !== font) return false;
        isMissingEdits = await commitOrReportMissing();
        if (manager.currentFont !== font) return false;
    }
    if (!font || !(isMissingEdits || manager.hasUnsyncedChanges?.(font)))
        return true;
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
