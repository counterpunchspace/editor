/**
 * Confirm dialog for deleting selected glyphs.
 * Reuses .info-popup / .confirm-dialog styling from unsaved-changes.
 *
 * Cleanups are mandatory; the dialog reports what will be cleaned and shows
 * hover preview panels via info buttons.
 */

import type { Instance as TippyInstance } from 'tippy.js';
import { Logger } from './logger';
import { attachOutcomePreviewTippy } from './tippy-utils';
import type { GlyphDeletePreflight } from './delete-glyphs-preflight';
import { mountModalOverlay } from './ui/confirm-dialog';
import { escapeHtml } from './ui/escape-html';
import { reportRefusedEdit } from './glyph-canvas/edit-refusal-notice';
import { loadSparseGlyphsAndDependents } from './sparse-rename';

const console = new Logger('DeleteGlyphsDialog');

const FEA_CORE_KEYWORDS = new Set(
    'feature|lookup|script|language|languagesystem|substitute|sub|position|pos|by|from|ignore|lookupflag|markClass|anchor|anchorDef|valueRecordDef|table|include|include_dflt|anon|anonymous|useExtension|subtable|enumerate|enum|reversesub|rsub|cursive|mark|contourpoint|device|nameid|parameters|NULL|required|exclude_dflt|include_dflt|DFLT|dflt'.split(
        '|'
    )
);

const FEA_LOOKUPFLAG_VALUES = new Set(
    'RightToLeft|IgnoreBaseGlyphs|IgnoreLigatures|IgnoreMarks|MarkAttachmentType|UseMarkFilteringSet'.split(
        '|'
    )
);

/**
 * Lightweight FEA highlighter approximating the Ace fea mode token colors.
 * When deletedNames is provided, matching glyph tokens get search-hit styling.
 */
export function highlightFeaSource(
    text: string,
    deletedNames?: ReadonlySet<string>
): string {
    let result = '';
    let index = 0;
    while (index < text.length) {
        const char = text[index];
        if (char === '#') {
            const end = text.indexOf('\n', index);
            const commentEnd = end < 0 ? text.length : end;
            result += `<span class="fea-comment">${escapeHtml(text.slice(index, commentEnd))}</span>`;
            index = commentEnd;
            continue;
        }
        if (char === '"') {
            let cursor = index + 1;
            while (cursor < text.length && text[cursor] !== '"') {
                if (text[cursor] === '\\') {
                    cursor += 2;
                    continue;
                }
                cursor += 1;
            }
            cursor = Math.min(cursor + 1, text.length);
            result += `<span class="fea-string">${escapeHtml(text.slice(index, cursor))}</span>`;
            index = cursor;
            continue;
        }
        if (
            /[0-9]/.test(char) ||
            (char === '-' && /[0-9]/.test(text[index + 1] || ''))
        ) {
            let cursor = index + 1;
            while (cursor < text.length && /[0-9.]/.test(text[cursor])) {
                cursor += 1;
            }
            result += `<span class="fea-number">${escapeHtml(text.slice(index, cursor))}</span>`;
            index = cursor;
            continue;
        }
        if (char === '@') {
            let cursor = index + 1;
            while (
                cursor < text.length &&
                /[A-Za-z0-9_.-]/.test(text[cursor])
            ) {
                cursor += 1;
            }
            result += `<span class="fea-class">${escapeHtml(text.slice(index, cursor))}</span>`;
            index = cursor;
            continue;
        }
        if (/[A-Za-z_]/.test(char)) {
            let cursor = index + 1;
            while (
                cursor < text.length &&
                /[A-Za-z0-9_.-]/.test(text[cursor])
            ) {
                cursor += 1;
            }
            const token = text.slice(index, cursor);
            const escaped = escapeHtml(token);
            if (FEA_CORE_KEYWORDS.has(token)) {
                result += `<span class="fea-keyword">${escaped}</span>`;
            } else if (FEA_LOOKUPFLAG_VALUES.has(token)) {
                result += `<span class="fea-support">${escaped}</span>`;
            } else if (deletedNames?.has(token)) {
                result += `<span class="fea-ident fea-glyph-hit">${escaped}</span>`;
            } else {
                result += `<span class="fea-ident">${escaped}</span>`;
            }
            index = cursor;
            continue;
        }
        result += escapeHtml(char);
        index += 1;
    }
    return result;
}

function featureHitTitle(kind: string, name: string): string {
    if (kind === 'class') {
        return `@${name}`;
    }
    if (kind === 'prefix') {
        return `prefix ${name}`;
    }
    return name;
}

function buildFeaturesPreviewHtml(
    preflight: GlyphDeletePreflight,
    deletedNames: ReadonlySet<string>
): string {
    if (preflight.featureHits.length === 0) {
        return '<div class="delete-glyphs-preview-empty">No feature references</div>';
    }
    const legend = `<p class="delete-glyphs-preview-legend">
        Glyph names are removed from classes. Matching feature and prefix lines are commented out.
    </p>`;
    const blocks = preflight.featureHits
        .map((hit) => {
            const linesHtml = hit.lines
                .map(
                    (line) => `<div class="delete-glyphs-fea-line">
                        <span class="delete-glyphs-fea-line-number">${line.lineNumber}</span>
                        <code class="delete-glyphs-fea-code">${highlightFeaSource(line.text, deletedNames)}</code>
                    </div>`
                )
                .join('');
            return `<section class="delete-glyphs-fea-block">
                <header class="delete-glyphs-preview-heading">${escapeHtml(featureHitTitle(hit.kind, hit.name))}</header>
                <div class="delete-glyphs-fea-lines">${linesHtml}</div>
            </section>`;
        })
        .join('');
    return legend + blocks;
}

function buildMetricsTableHtml(
    rows: Array<{
        glyphName: string;
        leftKey?: string | null;
        rightKey?: string | null;
    }>
): string {
    if (rows.length === 0) {
        return '<div class="delete-glyphs-preview-empty">No items</div>';
    }
    const body = rows
        .map(
            (row) => `<tr>
                <td>${escapeHtml(row.glyphName)}</td>
                <td>${row.leftKey ? `<code>${escapeHtml(row.leftKey)}</code>` : ''}</td>
                <td>${row.rightKey ? `<code>${escapeHtml(row.rightKey)}</code>` : ''}</td>
            </tr>`
        )
        .join('');
    return `<table class="delete-glyphs-preview-table">
        <thead>
            <tr>
                <th>Glyph</th>
                <th>Left</th>
                <th>Right</th>
            </tr>
        </thead>
        <tbody>${body}</tbody>
    </table>`;
}

function buildComponentsTableHtml(glyphNames: string[]): string {
    if (glyphNames.length === 0) {
        return '<div class="delete-glyphs-preview-empty">No items</div>';
    }
    const body = glyphNames
        .map((glyphName) => `<tr><td>${escapeHtml(glyphName)}</td></tr>`)
        .join('');
    return `<table class="delete-glyphs-preview-table">
        <thead>
            <tr>
                <th>Glyph</th>
            </tr>
        </thead>
        <tbody>${body}</tbody>
    </table>`;
}

function buildKernPairTableHtml(
    heading: string,
    stations: Array<{ id: string; label: string }>,
    pairs: Array<{
        left: string;
        right: string;
        values: Array<number | null>;
        willRemove: boolean;
    }>
): string {
    if (pairs.length === 0) {
        return `<section class="delete-glyphs-kern-block">
            <header class="delete-glyphs-preview-heading">${escapeHtml(heading)}</header>
            <div class="delete-glyphs-preview-empty">No pairs</div>
        </section>`;
    }
    const stationHeaders = stations
        .map((station) => `<th>${escapeHtml(station.label || station.id)}</th>`)
        .join('');
    const body = pairs
        .map((pair) => {
            const rowClass = pair.willRemove
                ? ' class="delete-glyphs-kern-row-remove"'
                : ' class="delete-glyphs-kern-row-keep"';
            const valueCells = pair.values
                .map((value) => {
                    if (value === null || value === undefined) {
                        return '<td></td>';
                    }
                    return `<td class="delete-glyphs-kern-value">${value}</td>`;
                })
                .join('');
            return `<tr${rowClass}>
                <td>${escapeHtml(pair.left)}</td>
                <td>${escapeHtml(pair.right)}</td>
                ${valueCells}
            </tr>`;
        })
        .join('');
    return `<section class="delete-glyphs-kern-block">
        <header class="delete-glyphs-preview-heading">${escapeHtml(heading)}</header>
        <table class="delete-glyphs-preview-table">
            <thead>
                <tr>
                    <th>Left</th>
                    <th>Right</th>
                    ${stationHeaders}
                </tr>
            </thead>
            <tbody>${body}</tbody>
        </table>
    </section>`;
}

function buildKerningPreviewHtml(preflight: GlyphDeletePreflight): string {
    if (
        preflight.kerningLtrHits.length === 0 &&
        preflight.kerningRtlHits.length === 0
    ) {
        return '<div class="delete-glyphs-preview-empty">No kerning pairs</div>';
    }
    const stations = preflight.kerningStations || [];
    const legend = `<p class="delete-glyphs-preview-legend">
        <span class="delete-glyphs-kern-legend-remove">Bold red</span> pairs are removed.
        Normal pairs keep their class kerning; only the deleted glyph leaves the class.
    </p>`;
    return (
        legend +
        buildKernPairTableHtml('LTR', stations, preflight.kerningLtrHits) +
        buildKernPairTableHtml('RTL', stations, preflight.kerningRtlHits)
    );
}

export class DeleteGlyphsDialog {
    private isActive = false;

    open(names?: string[]): void {
        if (this.isActive) {
            return;
        }
        const rawNames: unknown[] = Array.isArray(names)
            ? names
            : window.glyphOverviewInstance?.getSelectedGlyphNames?.() || [];
        const selectedNames = rawNames.filter(
            (name): name is string =>
                typeof name === 'string' && name.length > 0
        );
        const font = window.currentFontModel;
        const openedFont = window.fontManager?.currentFont;
        if (!font || selectedNames.length === 0) {
            return;
        }

        const uniqueNames = [...new Set(selectedNames)];
        this.isActive = true;
        void (async () => {
            try {
                let missingTargets: string[];
                let blockers: string[];
                try {
                    ({ missingTargets, blockers } =
                        await loadSparseGlyphsAndDependents(uniqueNames));
                } catch (error) {
                    console.error(
                        'Failed to hydrate glyphs before deletion',
                        error
                    );
                    if (window.fontManager?.currentFont === openedFont) {
                        reportRefusedEdit(error);
                    }
                    return;
                }
                const activeFont = window.currentFontModel;
                if (
                    !activeFont ||
                    window.fontManager?.currentFont !== openedFont
                ) {
                    return;
                }
                if (missingTargets.length > 0) {
                    const shown = missingTargets.slice(0, 5).join(', ');
                    const more = missingTargets.length > 5 ? ', …' : '';
                    reportRefusedEdit(
                        new Error(
                            `Deleting has to wait until the selected glyphs are loaded (${shown}${more}).`
                        )
                    );
                    return;
                }
                if (blockers.length > 0) {
                    const shown = blockers.slice(0, 5).join(', ');
                    const more = blockers.length > 5 ? ', …' : '';
                    reportRefusedEdit(
                        new Error(
                            `Deleting has to wait until the glyphs that use it are loaded (${shown}${more}).`
                        )
                    );
                    return;
                }
                const preflight = activeFont.preflightDeleteGlyphs(uniqueNames);
                const confirmed = await this.showConfirm(
                    uniqueNames,
                    preflight
                );
                if (
                    !confirmed ||
                    window.fontManager?.currentFont !== openedFont
                ) {
                    return;
                }
                try {
                    window.currentFontModel?.deleteGlyphs(uniqueNames);
                } catch (error) {
                    console.error('Failed to delete glyphs', error);
                    reportRefusedEdit(error);
                }
            } finally {
                this.isActive = false;
            }
        })();
    }

    private showConfirm(
        names: string[],
        preflight: GlyphDeletePreflight
    ): Promise<boolean> {
        return new Promise((resolve) => {
            const title =
                names.length === 1
                    ? `Delete glyph “${names[0]}”?`
                    : `Delete ${names.length} glyphs?`;

            const kerningRelatedCount =
                preflight.kerningLtrHits.length +
                preflight.kerningRtlHits.length;
            const categories = (
                [
                    {
                        id: 'features' as const,
                        label: 'Features & classes',
                        count: preflight.featureReferences,
                        visible: preflight.featureReferences > 0
                    },
                    {
                        id: 'metrics' as const,
                        label: 'Metrics keys',
                        count: preflight.metricsKeyReferences,
                        visible: preflight.metricsKeyReferences > 0
                    },
                    {
                        id: 'components' as const,
                        label: 'Components',
                        count: preflight.componentReferences,
                        visible: preflight.componentReferences > 0
                    },
                    {
                        id: 'kerning' as const,
                        label: 'Kerning pairs',
                        count: preflight.kerningPairReferences,
                        visible: kerningRelatedCount > 0
                    }
                ] as const
            ).filter((category) => category.visible);

            const reportHtml =
                categories.length === 0
                    ? ''
                    : `<div class="confirm-dialog-options">
                        <p>Will also clean:</p>
                        <ul class="confirm-dialog-report">
                            ${categories
                                .map((category) => {
                                    const label =
                                        category.id === 'kerning' &&
                                        category.count === 0
                                            ? category.label
                                            : `${category.label} (${category.count})`;
                                    return `<li class="confirm-dialog-report-item">
                                            <span>${escapeHtml(label)}</span>
                                            <button type="button" class="confirm-dialog-info-btn material-symbols-outlined" data-preview="${category.id}" aria-label="Preview ${escapeHtml(category.label)}">info</button>
                                        </li>`;
                                })
                                .join('')}
                        </ul>
                    </div>`;

            const previewTippyInstances: TippyInstance[] = [];
            let onFontLoadedDismiss: (() => void) | null = null;
            const { overlay, close } = mountModalOverlay({
                zIndex: '10002',
                innerHTML: `
                <div class="info-popup confirm-dialog">
                    <div class="info-popup-header">
                        <h3>Delete Glyph(s)</h3>
                        <button type="button" class="info-popup-close confirm-dialog-close-btn" aria-label="Cancel">
                            <span class="material-symbols-outlined">close</span>
                        </button>
                    </div>
                    <div class="info-popup-content confirm-dialog-content">
                        <p>${escapeHtml(title)} This can be undone.</p>
                        ${reportHtml}
                        <div class="confirm-dialog-actions">
                            <button type="button" class="dialog-button" data-action="cancel">Cancel</button>
                            <button type="button" class="dialog-button dialog-button-danger" data-action="delete">Delete</button>
                        </div>
                    </div>
                </div>
            `,
                focusSelector: '[data-action="delete"]',
                onCleanup: () => {
                    if (onFontLoadedDismiss) {
                        window.removeEventListener(
                            'fontLoaded',
                            onFontLoadedDismiss
                        );
                        onFontLoadedDismiss = null;
                    }
                    for (const instance of previewTippyInstances) {
                        instance.destroy();
                    }
                },
                onDismiss: () => resolve(false)
            });
            onFontLoadedDismiss = () => {
                close();
                resolve(false);
            };
            window.addEventListener('fontLoaded', onFontLoadedDismiss);

            const deletedNameSet = new Set(names);
            overlay
                .querySelectorAll<HTMLButtonElement>('[data-preview]')
                .forEach((button) => {
                    const previewId = button.dataset.preview;
                    let content = '';
                    if (previewId === 'features') {
                        content = `<div class="delete-glyphs-preview delete-glyphs-fea-preview">${buildFeaturesPreviewHtml(preflight, deletedNameSet)}</div>`;
                    } else if (previewId === 'metrics') {
                        content = `<div class="delete-glyphs-preview">${buildMetricsTableHtml(preflight.metricsHits)}</div>`;
                    } else if (previewId === 'components') {
                        content = `<div class="delete-glyphs-preview">${buildComponentsTableHtml(preflight.componentGlyphNames)}</div>`;
                    } else if (previewId === 'kerning') {
                        content = `<div class="delete-glyphs-preview">${buildKerningPreviewHtml(preflight)}</div>`;
                    }
                    previewTippyInstances.push(
                        attachOutcomePreviewTippy(button, content)
                    );
                });

            overlay
                .querySelector('[data-action="cancel"]')
                ?.addEventListener('click', () => {
                    close();
                    resolve(false);
                });
            overlay
                .querySelector('[data-action="delete"]')
                ?.addEventListener('click', () => {
                    close();
                    resolve(true);
                });
        });
    }
}

export function canDeleteSelectedGlyphs(): boolean {
    return (
        !!window.fontManager?.currentFont &&
        (window.glyphOverviewInstance?.getSelectedGlyphNames?.().length || 0) >
            0
    );
}

window.deleteGlyphsDialog = new DeleteGlyphsDialog();
