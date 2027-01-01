// Small dialogs and notices shared by the launcher and font windows.
// Dialogs use the editor's `.info-popup` structure with the
// `font-window-dialog` look (css/ui/font-windows.css).

import { messageToShow } from '../missing-edits';
import { escapeHtml } from '../ui/escape-html';
import { bindModalEscape } from '../ui/modal-escape';

export { escapeHtml };

export const icon = (name: string) =>
    `<span class="material-symbols-outlined" aria-hidden="true">${name}</span>`;

export type FontWindowDialog = {
    root: HTMLElement;
    body: HTMLElement;
    close: () => void;
};

/** Open a centred dialog. `body` is filled by the caller. */
export function openDialog(options: {
    title: string;
    className?: string;
    overlayClassName?: string;
    /** False: only the dialog's own buttons close it (no ×, Escape or backdrop). */
    dismissable?: boolean;
    onClose?: () => void;
}): FontWindowDialog {
    const dismissable = options.dismissable !== false;
    const overlay = document.createElement('div');
    overlay.className = `info-popup-overlay font-window-dialog-overlay ${options.overlayClassName ?? ''}`;
    overlay.innerHTML = `
        <div class="info-popup font-window-dialog ${options.className ?? ''}" role="dialog" aria-modal="true">
            <div class="font-window-dialog-head">
                <h3>${escapeHtml(options.title)}</h3>
                ${dismissable ? `<button class="info-popup-close" type="button" data-close aria-label="Close">${icon('close')}</button>` : ''}
            </div>
            <div class="font-window-dialog-body"></div>
        </div>`;
    const body = overlay.querySelector(
        '.font-window-dialog-body'
    ) as HTMLElement;
    let closed = false;
    const close = () => {
        if (closed) return;
        closed = true;
        escape?.release();
        overlay.remove();
        options.onClose?.();
    };
    const escape = dismissable
        ? bindModalEscape(close, { isOpen: () => !closed })
        : null;
    overlay.addEventListener('click', (event) => {
        const target = event.target as HTMLElement;
        if (target.closest('[data-close]')) close();
        else if (target === overlay && dismissable) close();
    });
    document.body.append(overlay);
    return { root: overlay, body, close };
}

let noticeHost: HTMLElement | null = null;

export type NoticeAction = {
    label: string;
    run: (button: HTMLButtonElement) => void;
    /** The notice can’t be dismissed: it stays until this action is taken. */
    persistent?: boolean;
    /** The notice stays after this action, until it is dismissed. */
    keepsNotice?: boolean;
    /** Hidden while this is false; asked again with every new message. */
    isAvailable?: () => boolean;
};

export type Notice = {
    setMessage: (message: string) => void;
    close: () => void;
};

/**
 * A short message at the bottom of the window. With actions it stays until
 * it is dismissed or an action is taken.
 */
export function showNotice(
    message: string,
    action?: NoticeAction | NoticeAction[],
    onDismiss?: () => void
): Notice {
    const actions = action ? [action].flat() : [];
    noticeHost ??= Object.assign(document.createElement('div'), {
        className: 'font-window-notices'
    });
    if (!noticeHost.isConnected) document.body.append(noticeHost);
    const notice = document.createElement('div');
    notice.className = 'font-window-notice';
    notice.setAttribute('role', 'status');
    const text = document.createElement('span');
    text.textContent = message;
    notice.append(text);
    const showAvailable: (() => void)[] = [];
    for (const { label, run, keepsNotice, isAvailable } of actions) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'dialog-button';
        button.textContent = label;
        button.addEventListener('click', () => {
            if (!keepsNotice) notice.remove();
            run(button);
        });
        if (isAvailable)
            showAvailable.push(() => {
                button.style.display = isAvailable() ? '' : 'none';
            });
        notice.append(button);
    }
    if (!actions.some(({ persistent }) => persistent)) {
        const dismiss = document.createElement('button');
        dismiss.type = 'button';
        dismiss.className = 'info-popup-close';
        dismiss.setAttribute('aria-label', 'Dismiss');
        dismiss.innerHTML = icon('close');
        dismiss.addEventListener('click', () => {
            notice.remove();
            onDismiss?.();
        });
        notice.append(dismiss);
    }
    for (const show of showAvailable) show();
    noticeHost.append(notice);
    if (!actions.length) setTimeout(() => notice.remove(), 7000);
    return {
        setMessage: (next) => {
            text.textContent = next;
            for (const show of showAvailable) show();
        },
        close: () => notice.remove()
    };
}

/** Report an error to the user; a cancelled picker is not an error. */
export function reportError(error: unknown): void {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    console.error(error);
    showNotice(messageToShow(error));
}

type HistoryReplayNoticeDetail = {
    reason?: unknown;
    historyAction?: unknown;
    documentIdsNotRolledBack?: unknown;
};

function historyActionWord(detail: HistoryReplayNoticeDetail | null): string {
    return detail?.historyAction === 'redo' ? 'Redo' : 'Undo';
}

/** The message for a refused or failed undo or redo, or null for none. */
export function historyReplayNoticeMessage(
    type: 'history-replay-blocked' | 'history-replay-failed',
    detail: HistoryReplayNoticeDetail | null
): string | null {
    const action = historyActionWord(detail);
    if (type === 'history-replay-blocked') {
        // A collaborator-edit refusal has its own notice on the cloud asset
        // (font-manager.ts).
        if (detail?.reason === 'edit-not-stored') {
            return 'Part of the last change couldn’t be stored, so it was taken back. The font shows what is stored.';
        }
        if (detail?.reason !== 'document-not-loaded') {
            return null;
        }
        return `${action} didn’t run: it changes parts of the font this window hasn’t loaded yet. Nothing was changed.`;
    }
    const notRolledBack = Array.isArray(detail?.documentIdsNotRolledBack)
        ? detail.documentIdsNotRolledBack.length
        : 0;
    if (notRolledBack > 0) {
        return `${action} failed part way, and some of its changes couldn’t be taken back. Reopen the font to see its current state.`;
    }
    return `${action} failed, so nothing was changed and the history stayed where it was.`;
}

let historyReplayNoticesInstalled = false;

/**
 * Show the user an undo or redo the engine refused because a document it
 * writes isn't loaded (`history-replay-blocked`, reason
 * `document-not-loaded`), or one that failed (`history-replay-failed`), and
 * an edit the documents didn’t take (reason `edit-not-stored`).
 * Safe to call more than once.
 */
export function installHistoryReplayNotices(): void {
    if (historyReplayNoticesInstalled || typeof window === 'undefined') {
        return;
    }
    historyReplayNoticesInstalled = true;
    for (const type of [
        'history-replay-blocked',
        'history-replay-failed'
    ] as const) {
        window.addEventListener(type, (event) => {
            const detail =
                (event as CustomEvent<HistoryReplayNoticeDetail | null>)
                    .detail ?? null;
            const message = historyReplayNoticeMessage(type, detail);
            if (message) {
                showNotice(message);
            }
        });
    }
}

// Platform wording for the file manager and the folder picker's button.
const platformName = (
    (navigator as Navigator & { userAgentData?: { platform?: string } })
        .userAgentData?.platform ||
    navigator.platform ||
    ''
).toLowerCase();
export const OS = platformName.includes('mac')
    ? 'mac'
    : platformName.includes('win')
      ? 'windows'
      : 'linux';
export const FILE_MANAGER = {
    mac: 'Finder',
    windows: 'File Explorer',
    linux: 'your file manager'
}[OS];
export const FOLDER_PICKER_BUTTON = OS === 'mac' ? 'Open' : 'Select Folder';
