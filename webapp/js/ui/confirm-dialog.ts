/**
 * Confirm Dialog — reusable save/discard/cancel dialog and shared modal overlay
 * lifecycle helper.
 *
 * Uses the shared .info-popup-overlay + .info-popup pattern and .dialog-button
 * styles from css/ui/dialogs.css.
 */

import { escapeHtml } from './escape-html';
import { bindModalEscape, type ModalEscapeBinding } from './modal-escape';

export type ConfirmChoice = 'save' | 'discard' | 'cancel';

type UnsavedChangesDialogOptions = {
    subjectType: string;
    subjectName: string;
};

export type MountModalOverlayOptions = {
    innerHTML: string;
    zIndex?: string;
    attributes?: Record<string, string>;
    closeSelector?: string;
    focusSelector?: string;
    onDismiss: () => void;
    onCleanup?: () => void;
};

export type MountedModalOverlay = {
    overlay: HTMLDivElement;
    close: () => void;
};

/**
 * Mount a `.info-popup-overlay` modal, wiring Escape (`bindModalEscape`),
 * backdrop click, close button, and idempotent cleanup on every close path.
 */
export function mountModalOverlay(
    options: MountModalOverlayOptions
): MountedModalOverlay {
    const overlay = document.createElement('div');
    overlay.className = 'info-popup-overlay';
    overlay.style.display = 'flex';
    if (options.zIndex !== undefined) {
        overlay.style.zIndex = options.zIndex;
    }
    if (options.attributes) {
        for (const [key, value] of Object.entries(options.attributes)) {
            overlay.setAttribute(key, value);
        }
    }
    overlay.innerHTML = options.innerHTML;
    document.body.appendChild(overlay);

    let escapeBinding: ModalEscapeBinding | null = null;
    let closed = false;

    const close = () => {
        if (closed) {
            return;
        }
        closed = true;
        options.onCleanup?.();
        escapeBinding?.release();
        escapeBinding = null;
        overlay.remove();
    };

    const dismiss = () => {
        close();
        options.onDismiss();
    };

    escapeBinding = bindModalEscape(dismiss, {
        isOpen: () => overlay.isConnected
    });

    overlay.addEventListener('click', (event) => {
        if (event.target === overlay) {
            dismiss();
        }
    });

    const closeSelector = options.closeSelector ?? '.confirm-dialog-close-btn';
    overlay.querySelector(closeSelector)?.addEventListener('click', dismiss);

    if (options.focusSelector) {
        const selector = options.focusSelector;
        queueMicrotask(() => {
            (overlay.querySelector(selector) as HTMLElement | null)?.focus();
        });
    }

    return { overlay, close };
}

function renderConfirmDialogHtml(
    title: string,
    bodyHtml: string,
    actionsHtml: string
): string {
    return `
        <div class="info-popup confirm-dialog">
            <div class="info-popup-header">
                <h3>${escapeHtml(title)}</h3>
                <button type="button" class="info-popup-close confirm-dialog-close-btn" aria-label="Cancel">
                    <span class="material-symbols-outlined">close</span>
                </button>
            </div>
            <div class="info-popup-content confirm-dialog-content">
                ${bodyHtml}
                <div class="confirm-dialog-actions">${actionsHtml}</div>
            </div>
        </div>
    `;
}

export type DialogChoice = {
    id: string;
    label: string;
    style?: 'primary' | 'danger';
};

const openQuestions: string[] = [];

/** The title of the question that waits for the user’s answer, if any. */
export const openQuestion = (): string | undefined =>
    openQuestions[openQuestions.length - 1];

function showActionDialog<T>(
    title: string,
    bodyHtml: string,
    choices: DialogChoice[],
    opts: {
        attr?: 'action' | 'choice';
        focusSelector?: string;
        onDismiss: () => T;
        onSelect: (value: string | null) => T;
    }
): Promise<T> {
    const attr = opts.attr ?? 'action';
    const actionsHtml = choices
        .map(
            (c) =>
                `<button type="button" class="dialog-button${c.style ? ` dialog-button-${c.style}` : ''}" data-${attr}="${escapeHtml(c.id)}">${escapeHtml(c.label)}</button>`
        )
        .join('');
    return new Promise((resolve) => {
        openQuestions.push(title);
        const { overlay, close } = mountModalOverlay({
            zIndex: '10002',
            onCleanup: () =>
                openQuestions.splice(openQuestions.lastIndexOf(title), 1),
            innerHTML: renderConfirmDialogHtml(title, bodyHtml, actionsHtml),
            focusSelector: opts.focusSelector,
            onDismiss: () => resolve(opts.onDismiss())
        });
        overlay.querySelectorAll(`[data-${attr}]`).forEach((btn) => {
            btn.addEventListener('click', () => {
                close();
                resolve(
                    opts.onSelect((btn as HTMLElement).dataset[attr] ?? null)
                );
            });
        });
    });
}

/** Two-choice confirm. Escape, close, and the backdrop cancel. */
export function showProceedDialog(
    title: string,
    message: string,
    options: {
        proceedLabel?: string;
        cancelLabel?: string;
        danger?: boolean;
    } = {}
): Promise<boolean> {
    return showActionDialog(
        title,
        `<p>${escapeHtml(message)}</p>`,
        [
            { id: 'cancel', label: options.cancelLabel ?? 'Cancel' },
            {
                id: 'proceed',
                label: options.proceedLabel ?? 'Proceed',
                style: options.danger ? 'danger' : 'primary'
            }
        ],
        { onDismiss: () => false, onSelect: (v) => v === 'proceed' }
    );
}

/** Confirm with several named choices, shown left to right. Escape, close, and the backdrop resolve with null. */
export function showChoiceDialog(
    title: string,
    message: string,
    choices: DialogChoice[]
): Promise<string | null> {
    return showActionDialog(title, `<p>${escapeHtml(message)}</p>`, choices, {
        attr: 'choice',
        onDismiss: () => null,
        onSelect: (v) => v
    });
}

export function showNamedUnsavedChangesDialog({
    subjectType,
    subjectName
}: UnsavedChangesDialogOptions): Promise<ConfirmChoice> {
    return showActionDialog(
        'Unsaved Changes',
        `<p>${escapeHtml(subjectType)} <strong>${escapeHtml(subjectName)}</strong> has unsaved changes. What do you want to do?</p>`,
        [
            { id: 'discard', label: "Don't Save", style: 'danger' },
            { id: 'cancel', label: 'Cancel' },
            { id: 'save', label: 'Save', style: 'primary' }
        ],
        {
            focusSelector: '[data-action="save"]',
            onDismiss: () => 'cancel',
            onSelect: (v) => v as ConfirmChoice
        }
    );
}

/**
 * Show an "Unsaved Changes" dialog with three choices.
 *
 * @param fontName - The name of the font with unsaved changes
 * @returns A promise that resolves with the user's choice
 */
export function showUnsavedChangesDialog(
    fontName: string
): Promise<ConfirmChoice> {
    return showNamedUnsavedChangesDialog({
        subjectType: 'Font',
        subjectName: fontName
    });
}
