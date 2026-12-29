import { collectGlyphRenameReferences } from './babelfont-model';
import { showNotice } from './font-windows/dialogs';
import {
    loadSparseGlyphsAndDependents,
    sparseRenameBlockedMessage
} from './sparse-rename';
import { reportRefusedEdit } from './glyph-canvas/edit-refusal-notice';
import { Logger } from './logger';
import { getGlyphRenamePreflightErrors } from './rename-glyphs-preflight';
import { planRenameRewires } from './rename-glyphs-rewire';
import { bindModalEscape, type ModalEscapeBinding } from './ui/modal-escape';

const console = new Logger('RenameGlyphsDialog');

/**
 * Shared dot-endings of the selected names, matched from the last token.
 * The part before the first dot is the glyph name and is not compared.
 * `a-lat.sc` and `aDieresis-lat.sc` share `.sc`.
 * `a.alt.sc` and `b.alt.sc` share `.alt.sc`.
 */
export function commonSuffix(names: string[]): string {
    if (names.length === 0) return '';
    const endings = names.map((name) => name.split('.').slice(1));
    let matched = 0;
    const limit = Math.min(...endings.map((tokens) => tokens.length));
    while (matched < limit) {
        const token = endings[0][endings[0].length - 1 - matched];
        if (
            !token ||
            endings.some(
                (tokens) => tokens[tokens.length - 1 - matched] !== token
            )
        ) {
            break;
        }
        matched++;
    }
    if (matched === 0) return '';
    return `.${endings[0].slice(endings[0].length - matched).join('.')}`;
}

function createMarkSpan(className: string, text: string): HTMLSpanElement {
    const mark = document.createElement('span');
    mark.className = className;
    mark.textContent = text;
    return mark;
}

/**
 * Append `text` with each occurrence of `search` replaced by `replacement`
 * wrapped in a colored mark span (omitting empty replacements).
 */
function appendSubstitutedText(
    parent: HTMLElement,
    text: string,
    search: string,
    replacement: string,
    markClass: string
): void {
    if (!search) {
        parent.appendChild(document.createTextNode(text));
        return;
    }
    const parts = text.split(search);
    parts.forEach((part, index) => {
        if (part) parent.appendChild(document.createTextNode(part));
        if (index < parts.length - 1 && replacement) {
            parent.appendChild(createMarkSpan(markClass, replacement));
        }
    });
}

function appendRewiredReference(
    parent: HTMLElement,
    ref: string,
    candidate: string,
    search: string,
    replace: string
): void {
    parent.appendChild(document.createTextNode(`${ref} -> `));
    if (
        search &&
        ref.includes(search) &&
        ref.split(search).join(replace) === candidate
    ) {
        appendSubstitutedText(
            parent,
            ref,
            search,
            replace,
            'rename-glyphs-replace-mark'
        );
        return;
    }
    if (replace && candidate === ref + replace) {
        parent.append(
            document.createTextNode(ref),
            createMarkSpan('rename-glyphs-replace-mark', replace)
        );
        return;
    }
    parent.appendChild(document.createTextNode(candidate));
}

function allKnownGlyphNames(font: typeof window.currentFontModel): Set<string> {
    return font?._allKnownGlyphNames
        ? font._allKnownGlyphNames()
        : new Set(font?.glyphs.map((glyph) => glyph.name) || []);
}

export class RenameGlyphsDialog {
    private readonly modal = document.getElementById('rename-glyphs-modal');
    private readonly content = document.getElementById(
        'rename-glyphs-modal-content'
    );
    private searchInput: HTMLInputElement | null = null;
    private replaceInput: HTMLInputElement | null = null;
    private rewireRow: HTMLLabelElement | null = null;
    private rewireInput: HTMLInputElement | null = null;
    private previewTable: HTMLTableElement | null = null;
    private preview: HTMLTableSectionElement | null = null;
    private confirmButton: HTMLButtonElement | null = null;
    private selectedNames: string[] = [];
    private escapeBinding: ModalEscapeBinding | null = null;
    private openSession = 0;
    private isSubmitting = false;

    constructor() {
        this.buildContent();
        this.registerEvents();
    }

    isOpen(): boolean {
        return this.modal?.style.display === 'flex';
    }

    open(): void {
        const glyphOverview = window.glyphOverviewInstance;
        this.selectedNames = glyphOverview?.getSelectedGlyphNames?.() || [];
        if (!this.modal || this.selectedNames.length === 0) return;
        this.openSession += 1;
        this.isSubmitting = false;
        this.searchInput!.value = commonSuffix(this.selectedNames);
        this.replaceInput!.value = '';
        if (this.rewireInput) {
            this.rewireInput.checked = true;
        }
        this.updatePreview();
        this.modal.style.display = 'flex';
        this.escapeBinding?.release();
        this.escapeBinding = bindModalEscape(() => this.close(), {
            isOpen: () => this.isOpen()
        });
        requestAnimationFrame(() => this.searchInput?.focus());
    }

    private close(): void {
        this.openSession += 1;
        this.isSubmitting = false;
        this.escapeBinding?.release();
        this.escapeBinding = null;
        if (this.modal) this.modal.style.display = 'none';
    }

    private buildContent(): void {
        if (!this.content) return;
        this.content.innerHTML = `
            <div class="rename-glyphs-fields">
                <label>Search<input type="text" role="searchbox" class="rename-glyphs-input" data-role="search"></label>
                <label>Replace<input type="text" class="rename-glyphs-input" data-role="replace"></label>
            </div>
            <label class="rename-glyphs-rewire" hidden>
                <input type="checkbox" class="rename-glyphs-rewire-input" checked>Re-wire components and metrics keys to renamed counterparts
            </label>
            <div class="rename-glyphs-preview-wrap">
                <table class="rename-glyphs-preview">
                    <colgroup><col><col></colgroup>
                    <thead><tr><th>Before</th><th>After</th></tr></thead>
                    <tbody></tbody>
                </table>
            </div>
            <div class="find-glyph-actions">
                <button type="button" class="dialog-button" data-role="cancel">Cancel</button>
                <button type="button" class="dialog-button dialog-button-primary" data-role="confirm" disabled></button>
            </div>`;
        this.searchInput = this.content.querySelector('[data-role="search"]');
        this.replaceInput = this.content.querySelector('[data-role="replace"]');
        this.rewireRow = this.content.querySelector('.rename-glyphs-rewire');
        this.rewireInput = this.content.querySelector(
            '.rename-glyphs-rewire-input'
        );
        this.previewTable = this.content.querySelector(
            '.rename-glyphs-preview'
        );
        this.preview = this.previewTable?.querySelector('tbody') || null;
        this.confirmButton = this.content.querySelector(
            '[data-role="confirm"]'
        );
        this.content
            .querySelector('[data-role="cancel"]')
            ?.addEventListener('click', () => this.close());
        this.confirmButton?.addEventListener('click', () => void this.rename());
    }

    private registerEvents(): void {
        document
            .getElementById('rename-glyphs-modal-close-btn')
            ?.addEventListener('click', () => this.close());
        this.modal?.addEventListener('click', (event) => {
            if (event.target === this.modal) this.close();
        });
        this.searchInput?.addEventListener('input', () => this.updatePreview());
        this.replaceInput?.addEventListener('input', () =>
            this.updatePreview()
        );
        this.rewireInput?.addEventListener('change', () =>
            this.updatePreview()
        );
    }

    private getRenames(): Map<string, string> {
        const search = this.searchInput?.value || '';
        const replace = this.replaceInput?.value || '';
        return new Map(
            this.selectedNames
                .map(
                    (name) =>
                        [
                            name,
                            search ? name.split(search).join(replace) : name
                        ] as const
                )
                .filter(([before, after]) => before !== after)
        );
    }

    /** Preflight conflicts keyed by current glyph name. */
    private getPreflightErrors(
        renames: Map<string, string>
    ): Map<string, string> {
        const errors = getGlyphRenamePreflightErrors(renames, [
            ...allKnownGlyphNames(window.currentFontModel)
        ]);
        if (!this.searchInput?.value) {
            for (const name of this.selectedNames) {
                errors.set(name, 'Enter text to search for.');
            }
        }
        return errors;
    }

    private canConfirm(
        renames: Map<string, string>,
        errors: Map<string, string>
    ): boolean {
        return renames.size > 0 && errors.size === 0;
    }

    private getReferenceRewires(
        renames: Map<string, string>,
        search = this.searchInput?.value || '',
        replace = this.replaceInput?.value || ''
    ): Map<string, Map<string, string>> {
        const font = window.currentFontModel;
        if (!font || !search || renames.size === 0) {
            return new Map();
        }
        const postRenameNames = allKnownGlyphNames(font);
        for (const [oldName, newName] of renames) {
            postRenameNames.delete(oldName);
            postRenameNames.add(newName);
        }
        const cache = new Map<
            string,
            { references: string[]; components: string[] }
        >();
        const load = (glyphName: string) => {
            let found = cache.get(glyphName);
            if (!found) {
                found = collectGlyphRenameReferences(font, glyphName);
                cache.set(glyphName, found);
            }
            return found;
        };
        return planRenameRewires(search, replace, renames, {
            postRenameNames,
            referencesOf: (glyphName) => load(glyphName).references,
            componentsOf: (glyphName) => load(glyphName).components
        });
    }

    private showReferenceColumn(
        rewires: Map<string, Map<string, string>>,
        errors: Map<string, string>
    ): boolean {
        if (errors.size > 0) {
            return false;
        }
        for (const refs of rewires.values()) {
            if (refs.size > 0) {
                return true;
            }
        }
        return false;
    }

    private updatePreview(): void {
        const renames = this.getRenames();
        const errors = this.getPreflightErrors(renames);
        const rewires = this.getReferenceRewires(renames);
        const showReferences = this.showReferenceColumn(rewires, errors);
        const search = this.searchInput?.value || '';
        const replace = this.replaceInput?.value || '';
        const rewireActive = this.rewireInput?.checked === true;
        if (this.rewireRow) {
            this.rewireRow.hidden = !showReferences;
        }
        if (this.previewTable) {
            this.previewTable.classList.toggle(
                'has-references',
                showReferences
            );
            const colgroup = this.previewTable.querySelector('colgroup');
            if (colgroup) {
                colgroup.innerHTML = showReferences
                    ? '<col><col><col>'
                    : '<col><col>';
            }
            const headRow = this.previewTable.querySelector('thead tr');
            if (headRow) {
                headRow.innerHTML = `<th>Before</th><th>After</th>${showReferences ? '<th>References</th>' : ''}`;
            }
        }
        this.preview?.replaceChildren(
            ...this.selectedNames.map((name) => {
                const row = document.createElement('tr');
                const before = document.createElement('td');
                appendSubstitutedText(
                    before,
                    name,
                    search,
                    search,
                    'rename-glyphs-search-mark'
                );
                const after = document.createElement('td');
                const glyphName = createMarkSpan('rename-glyphs-result', '');
                if (renames.has(name)) {
                    appendSubstitutedText(
                        glyphName,
                        name,
                        search,
                        replace,
                        'rename-glyphs-replace-mark'
                    );
                } else {
                    glyphName.textContent = name;
                }
                const error = errors.get(name);
                if (error) {
                    glyphName.classList.add('has-error');
                    const comment = document.createElement('small');
                    comment.className = 'rename-glyphs-comment';
                    comment.textContent = error;
                    after.append(glyphName, comment);
                } else {
                    after.appendChild(glyphName);
                }
                row.append(before, after);
                if (showReferences) {
                    const refsCell = document.createElement('td');
                    for (const [ref, candidate] of rewires.get(name) ?? []) {
                        const entry = createMarkSpan(
                            `rename-glyphs-rewire-entry${rewireActive ? '' : ' is-inactive'}`,
                            ''
                        );
                        appendRewiredReference(
                            entry,
                            ref,
                            candidate,
                            search,
                            replace
                        );
                        refsCell.appendChild(entry);
                    }
                    row.appendChild(refsCell);
                }
                return row;
            })
        );
        if (this.confirmButton) {
            this.confirmButton.disabled =
                this.isSubmitting || !this.canConfirm(renames, errors);
            this.confirmButton.textContent = `Rename ${renames.size} Glyph${renames.size === 1 ? '' : 's'}`;
        }
    }

    private async rename(): Promise<void> {
        if (this.isSubmitting || !this.isOpen()) return;
        const fontBefore = window.currentFontModel;
        const search = this.searchInput?.value || '';
        const replace = this.replaceInput?.value || '';
        const renames = this.getRenames();
        const errors = this.getPreflightErrors(renames);
        if (!this.canConfirm(renames, errors) || !fontBefore) return;
        const session = this.openSession;
        this.isSubmitting = true;
        if (this.confirmButton) {
            this.confirmButton.disabled = true;
        }
        try {
            // A partially loaded font loads the renamed glyphs and every glyph
            // that uses them first, so all their references are rewritten.
            const { missingTargets, blockers } =
                await loadSparseGlyphsAndDependents([...renames.keys()]);
            if (
                window.currentFontModel !== fontBefore ||
                !this.isOpen() ||
                session !== this.openSession
            ) {
                return;
            }
            if (missingTargets.length || blockers.length) {
                if (blockers.length) {
                    showNotice(sparseRenameBlockedMessage(blockers));
                } else {
                    const shown = missingTargets.slice(0, 5).join(', ');
                    const more = missingTargets.length > 5 ? ', …' : '';
                    showNotice(
                        `Renaming has to wait until the selected glyphs are loaded (${shown}${more}).`
                    );
                }
                return;
            }
            const rewires = this.getReferenceRewires(renames, search, replace);
            const applyRewires =
                this.rewireInput?.checked === true &&
                this.showReferenceColumn(rewires, errors);
            try {
                fontBefore.renameGlyphs(
                    renames,
                    applyRewires ? { referenceRewires: rewires } : undefined
                );
                this.close();
            } catch (error) {
                console.error('Could not rename glyphs', error);
                reportRefusedEdit(error);
            }
        } finally {
            if (session === this.openSession) {
                this.isSubmitting = false;
                if (this.confirmButton) {
                    const liveRenames = this.getRenames();
                    const liveErrors = this.getPreflightErrors(liveRenames);
                    this.confirmButton.disabled = !this.canConfirm(
                        liveRenames,
                        liveErrors
                    );
                }
            }
        }
    }
}

window.renameGlyphsDialog = new RenameGlyphsDialog();
