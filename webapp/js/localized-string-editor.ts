import type { Babelfont } from './babelfont';
import { createEl as el } from './ui/dom';
import {
    DEFAULT_LANGUAGE_SYSTEM_TAG,
    formatLanguageSystemLabel,
    isLanguageSystemOptionTaken,
    LANGUAGE_SYSTEM_OPTIONS
} from './language-system-tags';
import { bindModalEscape, type ModalEscapeBinding } from './ui/modal-escape';

export interface LocalizedStringEditorOptions {
    label: string;
    /** Small technical key under the label, such as `name ID 1`. */
    labelDetail?: string;
    value?: Babelfont.I18NDictionary;
    multiline?: boolean;
    /** Shown in the empty field, e.g. the value written in its place. */
    placeholder?: string;
    /** A lasting note under the field. */
    note?: string;
    /** `previousValue` is what the edit started from. */
    onCommit: (
        nextValue: Babelfont.I18NDictionary,
        previousValue: Babelfont.I18NDictionary
    ) => void;
}

export interface LocalizedStringEditorHandle {
    element: HTMLElement;
    refresh: (nextValue?: Babelfont.I18NDictionary) => void;
    isEditing: () => boolean;
}

export interface LocalizedStringPrimarySelection {
    locale: string;
    value: string;
    isFallback: boolean;
    availableLocaleCount: number;
}

export function normalizeLocalizedStringValue(
    value?: Babelfont.I18NDictionary | null
): Babelfont.I18NDictionary {
    const normalized: Babelfont.I18NDictionary = {};

    if (!value) {
        return normalized;
    }

    Object.entries(value).forEach(([locale, text]) => {
        if (typeof text !== 'string' || text.length === 0) {
            return;
        }
        normalized[locale] = text;
    });

    return normalized;
}

export function areLocalizedStringValuesEqual(
    left?: Babelfont.I18NDictionary | null,
    right?: Babelfont.I18NDictionary | null
): boolean {
    const normalizedLeft = normalizeLocalizedStringValue(left);
    const normalizedRight = normalizeLocalizedStringValue(right);
    const leftKeys = Object.keys(normalizedLeft);
    const rightKeys = Object.keys(normalizedRight);

    if (leftKeys.length !== rightKeys.length) {
        return false;
    }

    return leftKeys.every(
        (key) => normalizedLeft[key] === normalizedRight[key]
    );
}

/**
 * Apply only the localizations an edit changed to the live value, which a
 * collaborator may have changed since the editor was filled.
 */
export function applyLocalizedStringEdit(
    live: Babelfont.I18NDictionary | null | undefined,
    previous: Babelfont.I18NDictionary,
    next: Babelfont.I18NDictionary
): Babelfont.I18NDictionary {
    const merged = normalizeLocalizedStringValue(live);
    for (const locale of Object.keys({ ...previous, ...next })) {
        if (previous[locale] === next[locale]) continue;
        if (next[locale] === undefined) delete merged[locale];
        else merged[locale] = next[locale];
    }
    return merged;
}

export function getLocalizedStringPrimarySelection(
    value?: Babelfont.I18NDictionary | null
): LocalizedStringPrimarySelection {
    const normalized = normalizeLocalizedStringValue(value);
    const locales = Object.keys(normalized);

    if (normalized[DEFAULT_LANGUAGE_SYSTEM_TAG] !== undefined) {
        return {
            locale: DEFAULT_LANGUAGE_SYSTEM_TAG,
            value: normalized[DEFAULT_LANGUAGE_SYSTEM_TAG],
            isFallback: false,
            availableLocaleCount: locales.length
        };
    }

    if (locales.length > 0) {
        const locale = locales[0];
        return {
            locale,
            value: normalized[locale] ?? '',
            isFallback: true,
            availableLocaleCount: locales.length
        };
    }

    return {
        locale: DEFAULT_LANGUAGE_SYSTEM_TAG,
        value: '',
        isFallback: false,
        availableLocaleCount: 0
    };
}

function createTextField(
    multiline: boolean | undefined,
    extraClass = '',
    placeholder?: string
): HTMLInputElement | HTMLTextAreaElement {
    const field = document.createElement(multiline ? 'textarea' : 'input');
    field.className = [
        'localized-string-input',
        multiline ? 'localized-string-textarea' : '',
        extraClass
    ]
        .filter(Boolean)
        .join(' ');
    if (!(field instanceof HTMLTextAreaElement)) field.type = 'text';
    if (placeholder) field.placeholder = placeholder;
    return field;
}

export function createLocalizedStringEditor(
    options: LocalizedStringEditorOptions
): LocalizedStringEditorHandle {
    const label = el('label', 'localized-string-label', options.label);
    if (options.labelDetail) {
        label.appendChild(
            el('small', 'fontinfo-field-key', options.labelDetail)
        );
    }
    const localesButton = el('button', 'localized-string-locales-button');
    localesButton.type = 'button';
    const helper = el('div', 'localized-string-helper');
    const input = createTextField(options.multiline, '', options.placeholder);
    const root = el(
        'div',
        'localized-string-editor',
        undefined,
        el(
            'div',
            'localized-string-editor-header',
            undefined,
            label,
            el('div', 'localized-string-toolbar', undefined, localesButton)
        ),
        input,
        helper
    );
    if (options.note) {
        root.appendChild(
            el(
                'div',
                'localized-string-helper localized-string-note',
                options.note
            )
        );
    }

    let currentValue = normalizeLocalizedStringValue(options.value);
    let renderedText = '';
    let modalEl: HTMLElement | null = null;
    let modalOpen = false;
    let escapeBinding: ModalEscapeBinding | null = null;

    const commitNormalized = (nextValue: Babelfont.I18NDictionary): void => {
        const normalized = normalizeLocalizedStringValue(nextValue);
        if (!areLocalizedStringValuesEqual(currentValue, normalized)) {
            const previousValue = currentValue;
            currentValue = normalized;
            options.onCommit(normalized, previousValue);
        }
    };

    const renderInline = (): void => {
        const selection = getLocalizedStringPrimarySelection(currentValue);
        const selectionLabel = formatLanguageSystemLabel(selection.locale);
        const defaultLabel = formatLanguageSystemLabel(
            DEFAULT_LANGUAGE_SYSTEM_TAG
        );

        input.value = selection.value;
        renderedText = input.value;
        localesButton.textContent = `Localizations (${selection.availableLocaleCount})`;
        helper.textContent = selection.isFallback
            ? `Editing ${selectionLabel} because ${defaultLabel} is not defined.`
            : `Editing ${selectionLabel}.`;
    };

    const commitInline = (): void => {
        // An input drops line breaks, so untouched text can differ from the
        // stored text.
        if (input.value === renderedText) return;
        const selection = getLocalizedStringPrimarySelection(currentValue);
        const nextValue = normalizeLocalizedStringValue(currentValue);
        if (input.value.length > 0) {
            nextValue[selection.locale] = input.value;
        } else {
            delete nextValue[selection.locale];
        }
        commitNormalized(nextValue);
        renderInline();
    };

    const closeModal = (): void => {
        escapeBinding?.release();
        escapeBinding = null;
        modalOpen = false;
        modalEl?.remove();
        modalEl = null;
        renderInline();
    };

    const openModal = (): void => {
        if (modalOpen) {
            return;
        }

        modalOpen = true;
        const modal = document.createElement('div');
        modal.className = 'matplotlib-modal localized-string-modal active';
        modal.innerHTML = `
            <div class="matplotlib-modal-content localized-string-modal-content">
                <div class="matplotlib-modal-header localized-string-modal-header">
                    <h3>${options.label}</h3>
                    <button type="button" class="matplotlib-modal-close localized-string-modal-close" aria-label="Close">×</button>
                </div>
                <div class="matplotlib-modal-body localized-string-modal-body">
                    <div class="localized-string-modal-controls">
                        <select class="localized-string-locale-select"></select>
                        <button type="button" class="dialog-button localized-string-add-locale-btn">Add localization</button>
                    </div>
                    <div class="localized-string-modal-rows"></div>
                    <div class="localized-string-modal-actions">
                        <button type="button" class="dialog-button localized-string-cancel-btn">Cancel</button>
                        <button type="button" class="dialog-button dialog-button-primary localized-string-save-btn">Save</button>
                    </div>
                </div>
            </div>
        `;

        modalEl = modal;
        document.body.appendChild(modal);
        escapeBinding?.release();
        escapeBinding = bindModalEscape(closeModal, {
            isOpen: () => modalOpen
        });

        const q = <T extends HTMLElement>(sel: string) =>
            modal.querySelector(sel) as T;
        const localeSelect = q<HTMLSelectElement>(
            '.localized-string-locale-select'
        );
        const rows = q('.localized-string-modal-rows');
        const addButton = q<HTMLButtonElement>(
            '.localized-string-add-locale-btn'
        );

        const workingValue = normalizeLocalizedStringValue(currentValue);
        const inputMap = new Map<
            string,
            HTMLInputElement | HTMLTextAreaElement
        >();

        const rebuildLocaleSelect = (): void => {
            const availableLocales = LANGUAGE_SYSTEM_OPTIONS.filter(
                (option) =>
                    !isLanguageSystemOptionTaken(
                        option.tag,
                        Object.keys(workingValue)
                    )
            );
            localeSelect.replaceChildren(
                ...availableLocales.map((languageSystem) => {
                    const optionEl = el(
                        'option',
                        undefined,
                        formatLanguageSystemLabel(languageSystem.tag)
                    );
                    optionEl.value = languageSystem.tag;
                    return optionEl;
                })
            );
            localeSelect.disabled = availableLocales.length === 0;
            addButton.disabled = availableLocales.length === 0;
        };

        const syncInputsToWorkingValue = (): void => {
            inputMap.forEach((field, locale) => {
                workingValue[locale] = field.value;
            });
        };

        const rebuildRows = (): void => {
            rows.innerHTML = '';
            inputMap.clear();

            Object.entries(workingValue).forEach(([locale, text]) => {
                const field = createTextField(
                    options.multiline,
                    'localized-string-modal-input'
                );
                field.value = text;

                const removeButton = el(
                    'button',
                    'dialog-button localized-string-remove-locale-btn',
                    'Remove'
                );
                removeButton.type = 'button';
                removeButton.addEventListener('click', () => {
                    syncInputsToWorkingValue();
                    delete workingValue[locale];
                    rebuildLocaleSelect();
                    rebuildRows();
                });

                rows.appendChild(
                    el(
                        'div',
                        'localized-string-modal-row',
                        undefined,
                        el(
                            'div',
                            'localized-string-modal-locale',
                            formatLanguageSystemLabel(locale)
                        ),
                        field,
                        removeButton
                    )
                );
                inputMap.set(locale, field);
            });
        };

        addButton.addEventListener('click', () => {
            const addedLocale = localeSelect.value;
            if (!addedLocale) return;
            syncInputsToWorkingValue();
            workingValue[addedLocale] = '';
            rebuildLocaleSelect();
            rebuildRows();
            inputMap.get(addedLocale)?.focus();
        });

        q('.localized-string-modal-close').addEventListener(
            'click',
            closeModal
        );
        q('.localized-string-cancel-btn').addEventListener('click', closeModal);
        modal.addEventListener('click', (event: MouseEvent) => {
            if (event.target === modal) closeModal();
        });
        q('.localized-string-save-btn').addEventListener('click', () => {
            inputMap.forEach((field, locale) => {
                if (field.value.length > 0) workingValue[locale] = field.value;
                else delete workingValue[locale];
            });
            commitNormalized(workingValue);
            closeModal();
        });

        rebuildLocaleSelect();
        rebuildRows();
    };

    localesButton.addEventListener('click', openModal);
    input.addEventListener('keydown', (event: Event) => {
        if (!(input instanceof HTMLInputElement)) {
            return;
        }

        const keyEvent = event as KeyboardEvent;

        if (keyEvent.key !== 'Enter' || keyEvent.isComposing) {
            return;
        }

        keyEvent.preventDefault();
        commitInline();
        input.blur();
    });
    input.addEventListener('blur', commitInline);

    renderInline();

    return {
        element: root,
        refresh(nextValue?: Babelfont.I18NDictionary) {
            if (modalOpen || document.activeElement === input) {
                return;
            }
            currentValue = normalizeLocalizedStringValue(nextValue);
            renderInline();
        },
        isEditing() {
            return modalOpen || document.activeElement === input;
        }
    };
}
