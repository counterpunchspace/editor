import { createPythonLineDiffRows } from '../../assistant/chat-view';
import type { FontDiffConflict } from '../../font-diff/font-diff-apply';
import {
    formatFontDiffBriefSummary,
    type FontDiff,
    type FontDiffFeatureItem,
    type FontDiffGlyphItem,
    type FontDiffItemKind,
    type FontDiffKerningItem,
    type FontDiffPropertyItem
} from '../../font-diff/font-diff-model';
import { mountModalOverlay, type MountedModalOverlay } from '../confirm-dialog';
import { escapeHtml } from '../escape-html';
import {
    renderGlyphDiffSvg,
    renderGlyphTileSvg,
    type GlyphDiffRenderMode
} from './glyph-outline-svg';

export interface FontDiffSummaryCardOptions {
    diff: FontDiff;
    title?: string;
    conflicts?: readonly FontDiffConflict[];
    applied?: boolean;
    discarded?: boolean;
    undone?: boolean;
    onInspect: (initialItemId?: string) => void;
    onApply?: () => void;
    onDiscard?: () => void;
    onUndo?: () => void;
}

export interface OpenFontDiffPanelOptions {
    diff: FontDiff;
    title?: string;
    conflicts?: readonly FontDiffConflict[];
    initialItemId?: string;
    applyLabel?: string;
    onApply?: (options: {
        overwriteConflicts: boolean;
    }) => void | Promise<void>;
    onDiscard?: () => void;
    onClose?: () => void;
}

type DiffTreeEntry =
    | {
          category: 'glyphs';
          id: string;
          label: string;
          kind: FontDiffItemKind;
          item: FontDiffGlyphItem;
      }
    | {
          category: 'kerning';
          id: string;
          label: string;
          kind: FontDiffItemKind;
          item: FontDiffKerningItem;
      }
    | {
          category: 'features';
          id: string;
          label: string;
          kind: FontDiffItemKind;
          item: FontDiffFeatureItem;
      }
    | {
          category: 'fontInfo';
          id: string;
          label: string;
          kind: FontDiffItemKind;
          item: FontDiffPropertyItem;
      };

function kindBadgeHtml(kind: FontDiffItemKind): string {
    const label =
        kind === 'added' ? 'Added' : kind === 'removed' ? 'Removed' : 'Edited';
    return `<span class="font-diff-badge font-diff-badge-${kind}">${label}</span>`;
}

function formatJsonPreview(value: unknown): string {
    if (value === undefined) return '—';
    if (
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean'
    ) {
        return String(value);
    }
    try {
        return JSON.stringify(value, null, 2);
    } catch {
        return String(value);
    }
}

/**
 * Compact inline summary card (used at the end of sandboxed Assistant prompts
 * and reusable wherever a brief font-change preview is needed).
 */
export function renderFontDiffSummaryCard(
    options: FontDiffSummaryCardOptions
): HTMLDivElement {
    const { diff } = options;
    const card = document.createElement('div');
    card.className = 'font-diff-summary-card';
    card.dataset.fontDiffCard = 'true';

    const conflicts = options.conflicts ?? [];
    const summaryText = formatFontDiffBriefSummary(diff);
    const title = options.title ?? 'Proposed font changes';

    const statusBadge = options.undone
        ? '<span class="font-diff-status font-diff-status-discarded">Undone</span>'
        : options.applied
          ? '<span class="font-diff-status font-diff-status-applied">Applied</span>'
          : options.discarded
            ? '<span class="font-diff-status font-diff-status-discarded">Discarded</span>'
            : conflicts.length > 0
              ? `<span class="font-diff-status font-diff-status-conflict">${conflicts.length} ${conflicts.length === 1 ? 'conflict' : 'conflicts'}</span>`
              : '';

    const previewGlyphs = diff.glyphs.slice(0, 8);
    const metrics = diff.metrics ?? null;
    const thumbnailsHtml =
        previewGlyphs.length > 0
            ? `<div class="font-diff-thumb-strip">${previewGlyphs
                  .map((g) => {
                      // Drawings come default station first.
                      const d = g.drawings[0];
                      const removed = g.kind === 'removed';
                      const svg = d
                          ? renderGlyphTileSvg({
                                shapes: removed
                                    ? d.beforeShapes
                                    : d.afterShapes,
                                width: removed ? d.beforeWidth : d.afterWidth,
                                metrics
                            })
                          : '';
                      return `<button type="button" class="glyph-tile font-diff-thumb-chip" data-glyph-item-id="${escapeHtml(g.id)}" title="${escapeHtml(g.name)}">${svg}<span class="glyph-tile-label">${escapeHtml(g.name)}</span></button>`;
                  })
                  .join('')}${
                  diff.glyphs.length > previewGlyphs.length
                      ? `<button type="button" class="glyph-tile font-diff-thumb-more">+${diff.glyphs.length - previewGlyphs.length}</button>`
                      : ''
              }</div>`
            : '';

    const actionDisabled = Boolean(options.applied || options.discarded);
    const showUndo = Boolean(
        options.applied && !options.undone && options.onUndo
    );
    const actionsHtml = `<div class="font-diff-summary-actions">
        <button type="button" class="dialog-button font-diff-inspect-btn">Inspect…</button>
        ${
            showUndo
                ? '<button type="button" class="dialog-button font-diff-undo-btn">Undo</button>'
                : ''
        }
        ${
            options.onDiscard && !actionDisabled && !options.undone
                ? '<button type="button" class="dialog-button font-diff-discard-btn">Discard</button>'
                : ''
        }
        ${
            options.onApply && !actionDisabled
                ? '<button type="button" class="dialog-button dialog-button-primary font-diff-apply-btn">Apply</button>'
                : ''
        }
    </div>`;

    card.innerHTML = `
        <div class="font-diff-summary-header">
            <span class="font-diff-summary-title">${escapeHtml(title)}</span>
            <span class="font-diff-summary-text">${escapeHtml(summaryText)}</span>
            ${statusBadge}
        </div>
        ${thumbnailsHtml}
        ${actionsHtml}
    `;

    card.querySelector('.font-diff-inspect-btn')?.addEventListener(
        'click',
        () => {
            options.onInspect();
        }
    );
    card.querySelector('.font-diff-thumb-more')?.addEventListener(
        'click',
        () => {
            options.onInspect();
        }
    );
    card.querySelectorAll<HTMLButtonElement>('.font-diff-thumb-chip').forEach(
        (btn) => {
            btn.addEventListener('click', () => {
                options.onInspect(btn.dataset.glyphItemId);
            });
        }
    );
    card.querySelector('.font-diff-apply-btn')?.addEventListener(
        'click',
        () => {
            options.onApply?.();
        }
    );
    card.querySelector('.font-diff-discard-btn')?.addEventListener(
        'click',
        () => {
            options.onDiscard?.();
        }
    );
    card.querySelector('.font-diff-undo-btn')?.addEventListener('click', () => {
        options.onUndo?.();
    });

    return card;
}

function buildTreeEntries(diff: FontDiff): DiffTreeEntry[] {
    const entries: DiffTreeEntry[] = [];
    for (const item of diff.glyphs) {
        entries.push({
            category: 'glyphs',
            id: item.id,
            label: item.name,
            kind: item.kind,
            item
        });
    }
    for (const item of diff.kerning) {
        const label =
            item.entryType === 'group'
                ? item.left || item.right
                : `${item.left} / ${item.right}`;
        entries.push({
            category: 'kerning',
            id: item.id,
            label,
            kind: item.kind,
            item
        });
    }
    for (const item of diff.features) {
        entries.push({
            category: 'features',
            id: item.id,
            label: `${item.section}: ${item.tag}`,
            kind: item.kind,
            item
        });
    }
    for (const item of diff.fontInfo) {
        entries.push({
            category: 'fontInfo',
            id: item.id,
            label: item.label,
            kind: item.kind,
            item
        });
    }
    return entries;
}

/**
 * Open the reusable full-size Font Diff Panel modal.
 */
export function openFontDiffPanel(
    options: OpenFontDiffPanelOptions
): MountedModalOverlay {
    const { diff } = options;
    const conflicts = options.conflicts ?? [];
    const conflictByItemId = new Map<string, FontDiffConflict[]>();
    for (const c of conflicts) {
        const list = conflictByItemId.get(c.itemId) ?? [];
        list.push(c);
        conflictByItemId.set(c.itemId, list);
    }

    const entries = buildTreeEntries(diff);
    let selectedId: string | null =
        options.initialItemId &&
        entries.some((e) => e.id === options.initialItemId)
            ? options.initialItemId
            : (entries[0]?.id ?? null);
    let filterQuery = '';
    let selectedDrawingIdx = 0;
    let glyphRenderMode: GlyphDiffRenderMode = 'overlay';

    const title = options.title ?? 'Review Font Changes';
    const summaryText = formatFontDiffBriefSummary(diff);
    const hasConflicts = conflicts.length > 0;
    const applyLabel =
        options.applyLabel ??
        (hasConflicts ? 'Apply & Overwrite' : 'Apply Changes');

    const innerHTML = `
        <div class="info-popup font-diff-modal" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
            <div class="info-popup-header">
                <div class="font-diff-modal-heading">
                    <h3>${escapeHtml(title)}</h3>
                    <span class="font-diff-modal-subtitle">${escapeHtml(summaryText)}</span>
                </div>
                <button type="button" class="info-popup-close font-diff-close-btn" aria-label="Close">
                    <span class="material-symbols-outlined">close</span>
                </button>
            </div>
            <div class="font-diff-modal-content">
            ${
                hasConflicts
                    ? `<div class="font-diff-conflict-banner">
                        <strong>${conflicts.length} ${conflicts.length === 1 ? 'conflict' : 'conflicts'} detected:</strong>
                        The live font changed since these edits were staged. Review conflicted items before applying.
                    </div>`
                    : ''
            }
            <div class="font-diff-modal-body">
                <aside class="font-diff-sidebar">
                    <input type="search" class="font-diff-filter-input" placeholder="Filter changes…" aria-label="Filter changes" />
                    <div class="font-diff-tree"></div>
                </aside>
                <section class="font-diff-detail"></section>
            </div>
            </div>
            <div class="font-diff-modal-footer">
                ${
                    options.onDiscard
                        ? '<button type="button" class="dialog-button dialog-button-danger font-diff-panel-discard-btn">Discard</button>'
                        : ''
                }
                <button type="button" class="dialog-button font-diff-panel-cancel-btn">Close</button>
                ${
                    options.onApply
                        ? `<button type="button" class="dialog-button dialog-button-primary font-diff-panel-apply-btn">${escapeHtml(applyLabel)}</button>`
                        : ''
                }
            </div>
        </div>
    `;

    const mounted = mountModalOverlay({
        innerHTML,
        closeSelector: '.font-diff-close-btn',
        focusSelector: '.font-diff-filter-input',
        attributes: { 'data-font-diff-panel': 'true' },
        onDismiss: () => {
            options.onClose?.();
        }
    });

    const treeEl =
        mounted.overlay.querySelector<HTMLElement>('.font-diff-tree')!;
    const detailEl =
        mounted.overlay.querySelector<HTMLElement>('.font-diff-detail')!;
    const filterInput = mounted.overlay.querySelector<HTMLInputElement>(
        '.font-diff-filter-input'
    )!;

    const renderTree = () => {
        const q = filterQuery.trim().toLowerCase();
        const filtered = q
            ? entries.filter((e) => e.label.toLowerCase().includes(q))
            : entries;
        const groups: Array<{
            key: DiffTreeEntry['category'];
            title: string;
        }> = [
            { key: 'glyphs', title: 'Glyphs' },
            { key: 'kerning', title: 'Kerning' },
            { key: 'features', title: 'OpenType Features' },
            { key: 'fontInfo', title: 'Font Info' }
        ];

        const htmlParts: string[] = [];
        for (const group of groups) {
            const groupItems = filtered.filter((e) => e.category === group.key);
            if (groupItems.length === 0) continue;
            htmlParts.push(
                `<div class="font-diff-tree-group">
                    <div class="font-diff-tree-group-title">${group.title} <span class="font-diff-tree-group-count">${groupItems.length}</span></div>
                    ${groupItems
                        .map((entry) => {
                            const active =
                                entry.id === selectedId ? ' is-selected' : '';
                            const itemConflicts =
                                conflictByItemId.get(entry.id) ?? [];
                            const conflictDot =
                                itemConflicts.length > 0
                                    ? '<span class="font-diff-conflict-dot" title="Conflicts with live font">!</span>'
                                    : '';
                            return `<button type="button" class="font-diff-tree-item${active}" data-entry-id="${escapeHtml(entry.id)}">
                                <span class="font-diff-tree-label">${escapeHtml(entry.label)}</span>
                                <span class="font-diff-tree-meta">${conflictDot}${entry.kind === 'modified' ? '' : kindBadgeHtml(entry.kind)}</span>
                            </button>`;
                        })
                        .join('')}
                </div>`
            );
        }

        treeEl.innerHTML =
            htmlParts.length > 0
                ? htmlParts.join('')
                : '<div class="font-diff-empty">No matching changes.</div>';

        treeEl
            .querySelectorAll<HTMLButtonElement>('.font-diff-tree-item')
            .forEach((btn) => {
                btn.addEventListener('click', () => {
                    selectedId = btn.dataset.entryId ?? null;
                    selectedDrawingIdx = 0;
                    renderTree();
                    renderDetail();
                });
            });
    };

    const renderDetail = () => {
        const entry = entries.find((e) => e.id === selectedId);
        if (!entry) {
            detailEl.innerHTML =
                '<div class="font-diff-empty">Select a changed item to inspect.</div>';
            return;
        }

        const itemConflicts = conflictByItemId.get(entry.id) ?? [];
        const conflictNote =
            itemConflicts.length > 0
                ? `<div class="font-diff-item-conflict">Conflict: ${escapeHtml(itemConflicts[0]!.reason)}</div>`
                : '';

        if (entry.category === 'glyphs') {
            const g = entry.item;
            const drawing =
                g.drawings[selectedDrawingIdx] ?? g.drawings[0] ?? null;
            const stationTabs =
                g.drawings.length > 1
                    ? `<div class="font-diff-station-tabs">${g.drawings
                          .map(
                              (d, idx) =>
                                  `<button type="button" class="font-diff-tab${idx === selectedDrawingIdx ? ' is-active' : ''}" data-drawing-idx="${idx}">${escapeHtml(d.stationName ?? d.drawingId)}</button>`
                          )
                          .join('')}</div>`
                    : '';
            const modeTabs = `<div class="font-diff-mode-tabs">
                ${(['overlay', 'after', 'before'] as GlyphDiffRenderMode[])
                    .map(
                        (m) =>
                            `<button type="button" class="font-diff-tab${m === glyphRenderMode ? ' is-active' : ''}" data-render-mode="${m}">${m[0]!.toUpperCase()}${m.slice(1)}</button>`
                    )
                    .join('')}
            </div>`;
            const widthMeta = !drawing
                ? ''
                : drawing.beforeWidth === drawing.afterWidth
                  ? `Width: ${drawing.afterWidth ?? '—'}`
                  : `Width: ${drawing.beforeWidth ?? '—'} → ${drawing.afterWidth ?? '—'}${
                        drawing.beforeWidth != null &&
                        drawing.afterWidth != null
                            ? ` (${drawing.afterWidth - drawing.beforeWidth >= 0 ? '+' : ''}${drawing.afterWidth - drawing.beforeWidth})`
                            : ''
                    }`;
            const svgHtml = drawing
                ? renderGlyphDiffSvg({
                      beforeShapes: drawing.beforeShapes,
                      afterShapes: drawing.afterShapes,
                      beforeWidth: drawing.beforeWidth,
                      afterWidth: drawing.afterWidth,
                      beforeAnchors: drawing.beforeAnchors,
                      afterAnchors: drawing.afterAnchors,
                      mode: glyphRenderMode
                  })
                : '<div class="font-diff-empty">No drawing geometry changes.</div>';
            const propsHtml =
                g.changedProperties.length > 0
                    ? `<div class="font-diff-prop-list">Changed properties: ${escapeHtml(g.changedProperties.join(', '))}</div>`
                    : '';

            detailEl.innerHTML = `
                <div class="font-diff-detail-header">
                    <h4>${escapeHtml(g.name)} ${kindBadgeHtml(g.kind)}</h4>
                    ${modeTabs}
                </div>
                ${stationTabs}
                <div class="font-diff-detail-panel">
                    ${conflictNote}
                    <div class="font-diff-glyph-stage">${svgHtml}</div>
                    <div class="font-diff-metrics-bar">
                        <span>${escapeHtml(widthMeta)}</span>
                        ${
                            drawing && drawing.changedFields.length > 0
                                ? `<span>Changed: ${escapeHtml(drawing.changedFields.join(', '))}</span>`
                                : ''
                        }
                    </div>
                    ${propsHtml}
                </div>
            `;

            detailEl
                .querySelectorAll<HTMLButtonElement>('[data-drawing-idx]')
                .forEach((btn) => {
                    btn.addEventListener('click', () => {
                        selectedDrawingIdx =
                            Number(btn.dataset.drawingIdx) || 0;
                        renderDetail();
                    });
                });
            detailEl
                .querySelectorAll<HTMLButtonElement>('[data-render-mode]')
                .forEach((btn) => {
                    btn.addEventListener('click', () => {
                        glyphRenderMode =
                            (btn.dataset.renderMode as GlyphDiffRenderMode) ??
                            'overlay';
                        renderDetail();
                    });
                });
            return;
        }

        if (entry.category === 'kerning') {
            const k = entry.item;
            const delta =
                typeof k.beforeValue === 'number' &&
                typeof k.afterValue === 'number'
                    ? k.afterValue - k.beforeValue
                    : null;
            detailEl.innerHTML = `
                <div class="font-diff-detail-header">
                    <h4>${escapeHtml(entry.label)} ${kindBadgeHtml(k.kind)}</h4>
                </div>
                <div class="font-diff-detail-panel">
                ${conflictNote}
                <table class="font-diff-table">
                    <thead>
                        <tr><th>Station</th><th>Before</th><th>After</th><th>Delta</th></tr>
                    </thead>
                    <tbody>
                        <tr>
                            <td>${escapeHtml(k.stationName ?? 'All')}</td>
                            <td>${escapeHtml(formatJsonPreview(k.beforeValue))}</td>
                            <td>${escapeHtml(formatJsonPreview(k.afterValue))}</td>
                            <td>${delta == null ? '—' : `${delta >= 0 ? '+' : ''}${delta}`}</td>
                        </tr>
                    </tbody>
                </table>
                </div>
            `;
            return;
        }

        if (entry.category === 'features') {
            const f = entry.item;
            const rows = createPythonLineDiffRows(f.beforeCode, f.afterCode);
            const rowsHtml = rows
                .map((row) => {
                    const prefix =
                        row.type === 'added'
                            ? '+'
                            : row.type === 'removed'
                              ? '−'
                              : row.type === 'omitted'
                                ? '…'
                                : ' ';
                    return `<div class="font-diff-code-row font-diff-code-${row.type}"><span class="font-diff-code-prefix">${prefix}</span><code>${escapeHtml(row.text)}</code></div>`;
                })
                .join('');
            detailEl.innerHTML = `
                <div class="font-diff-detail-header">
                    <h4>${escapeHtml(f.section)}: ${escapeHtml(f.tag)} ${kindBadgeHtml(f.kind)}</h4>
                </div>
                <div class="font-diff-detail-panel">
                ${conflictNote}
                <div class="font-diff-code-viewer">${rowsHtml}</div>
                </div>
            `;
            return;
        }

        const p = entry.item;
        detailEl.innerHTML = `
            <div class="font-diff-detail-header">
                <h4>${escapeHtml(p.label)} ${kindBadgeHtml(p.kind)}</h4>
            </div>
            <div class="font-diff-detail-panel">
            ${conflictNote}
            <div class="font-diff-kv-grid">
                <div class="font-diff-kv-col">
                    <div class="font-diff-kv-label">Before</div>
                    <pre class="font-diff-pre">${escapeHtml(formatJsonPreview(p.beforeValue))}</pre>
                </div>
                <div class="font-diff-kv-col">
                    <div class="font-diff-kv-label">After</div>
                    <pre class="font-diff-pre">${escapeHtml(formatJsonPreview(p.afterValue))}</pre>
                </div>
            </div>
            </div>
        `;
    };

    filterInput.addEventListener('input', () => {
        filterQuery = filterInput.value;
        renderTree();
    });

    mounted.overlay
        .querySelector('.font-diff-panel-cancel-btn')
        ?.addEventListener('click', () => {
            mounted.close();
            options.onClose?.();
        });

    mounted.overlay
        .querySelector('.font-diff-panel-discard-btn')
        ?.addEventListener('click', () => {
            mounted.close();
            options.onDiscard?.();
        });

    mounted.overlay
        .querySelector('.font-diff-panel-apply-btn')
        ?.addEventListener('click', async () => {
            if (!options.onApply) return;
            await options.onApply({ overwriteConflicts: hasConflicts });
            mounted.close();
        });

    renderTree();
    renderDetail();
    return mounted;
}
