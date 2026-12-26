import type { FontDiffConflict } from '../../font-diff/font-diff-apply';
import {
    buildSideBySideLineDiff,
    formatDiffValueForLines,
    formatOpenTypeCodeForDiff,
    renderSplitDiffHtml,
    wireSplitDiffScrollSync
} from './split-line-diff';
import {
    formatFontDiffBriefSummary,
    type FontDiff,
    type FontDiffDrawingSnapshot,
    type FontDiffFeatureItem,
    type FontDiffGlyphItem,
    type FontDiffItemKind,
    type FontDiffKerningItem,
    type FontDiffPropertyItem,
    type FontDiffRenameItem,
    type FontDiffStationItem
} from '../../font-diff/font-diff-model';
import { mountModalOverlay, type MountedModalOverlay } from '../confirm-dialog';
import { escapeHtml } from '../escape-html';
import {
    renderGlyphDiffSvg,
    renderGlyphTileSvg,
    type GlyphDiffRenderMode
} from './glyph-outline-svg';

export type FontDiffCategory =
    'stations' | 'renames' | 'glyphs' | 'kerning' | 'features' | 'fontInfo';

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
    initialCategory?: FontDiffCategory;
    applyLabel?: string;
    resolveDrawingShapes?: (
        glyph: FontDiffGlyphItem,
        drawing: FontDiffDrawingSnapshot
    ) => void;
    onApply?: (options: {
        overwriteConflicts: boolean;
    }) => void | Promise<void>;
    onDiscard?: () => void;
    onClose?: () => void;
}

export interface MountFontDiffViewOptions {
    diff: FontDiff;
    conflicts?: readonly FontDiffConflict[];
    initialItemId?: string;
    initialCategory?: FontDiffCategory;
    hideEmptyTabs?: boolean;
    onCategoryChange?: (category: FontDiffCategory) => void;
    resolveDrawingShapes?: (
        glyph: FontDiffGlyphItem,
        drawing: FontDiffDrawingSnapshot
    ) => void;
}

const CATEGORY_META: ReadonlyArray<{
    key: FontDiffCategory;
    label: string;
}> = [
    { key: 'stations', label: 'Stations' },
    { key: 'renames', label: 'Renames' },
    { key: 'glyphs', label: 'Glyphs' },
    { key: 'kerning', label: 'Kerning' },
    { key: 'features', label: 'Features' },
    { key: 'fontInfo', label: 'Font Info' }
];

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

function formatExpandableValueHtml(value: unknown): string {
    const full = formatJsonPreview(value);
    const lines = full.split('\n');
    const isLong = full.length > 160 || lines.length > 4;
    if (!isLong) {
        return `<pre class="font-diff-pre">${escapeHtml(full)}</pre>`;
    }
    const preview =
        lines.length > 4
            ? `${lines.slice(0, 4).join('\n')}\n…`
            : `${full.slice(0, 160)}…`;
    return `<div class="font-diff-expandable" data-expanded="false">
        <pre class="font-diff-pre font-diff-pre-short">${escapeHtml(preview)}</pre>
        <pre class="font-diff-pre font-diff-pre-full" hidden>${escapeHtml(full)}</pre>
        <button type="button" class="font-diff-expand-btn">Show more (${full.length.toLocaleString()} chars)</button>
    </div>`;
}

function bindSelectableList(
    treeEl: HTMLElement,
    onSelect: (id: string) => void
): void {
    const buttons = () =>
        Array.from(
            treeEl.querySelectorAll<HTMLButtonElement>('.font-diff-tree-item')
        );
    const selectButton = (btn: HTMLButtonElement, focusBtn: boolean) => {
        const id = btn.dataset.entryId;
        if (!id) return;
        for (const b of buttons()) {
            b.classList.toggle('is-selected', b === btn);
        }
        if (typeof btn.scrollIntoView === 'function') {
            btn.scrollIntoView({ block: 'nearest' });
        }
        if (focusBtn) {
            btn.focus({ preventScroll: true });
        }
        onSelect(id);
    };

    treeEl.addEventListener('click', (event) => {
        const target = (
            event.target as HTMLElement | null
        )?.closest<HTMLButtonElement>('.font-diff-tree-item');
        if (!target || !treeEl.contains(target)) return;
        selectButton(target, false);
    });

    treeEl.addEventListener('keydown', (event) => {
        if (
            event.key !== 'ArrowDown' &&
            event.key !== 'ArrowUp' &&
            event.key !== 'Home' &&
            event.key !== 'End'
        ) {
            return;
        }
        const list = buttons();
        if (list.length === 0) return;
        event.preventDefault();
        const curIdx = list.findIndex((b) =>
            b.classList.contains('is-selected')
        );
        let nextIdx = curIdx >= 0 ? curIdx : 0;
        if (event.key === 'ArrowDown') {
            nextIdx = Math.min(list.length - 1, nextIdx + 1);
        } else if (event.key === 'ArrowUp') {
            nextIdx = Math.max(0, nextIdx - 1);
        } else if (event.key === 'Home') {
            nextIdx = 0;
        } else if (event.key === 'End') {
            nextIdx = list.length - 1;
        }
        selectButton(list[nextIdx]!, true);
    });
}

function categoryCount(diff: FontDiff, cat: FontDiffCategory): number {
    switch (cat) {
        case 'stations':
            return diff.stations?.length ?? 0;
        case 'renames':
            return diff.renames?.length ?? 0;
        case 'glyphs':
            return diff.glyphs.length;
        case 'kerning':
            return diff.kerning.length;
        case 'features':
            return diff.features.length;
        case 'fontInfo':
            return diff.fontInfo.length;
    }
}

function firstItemIdForCategory(
    diff: FontDiff,
    cat: FontDiffCategory
): string | undefined {
    switch (cat) {
        case 'stations':
            return diff.stations?.[0]?.id;
        case 'renames':
            return diff.renames?.[0]?.id;
        case 'glyphs':
            return diff.glyphs[0]?.id;
        case 'kerning':
            return diff.kerning[0]?.id;
        case 'features':
            return diff.features[0]?.id;
        case 'fontInfo':
            return diff.fontInfo[0]?.id;
    }
}

function categoryForItemId(
    diff: FontDiff,
    itemId: string | undefined
): FontDiffCategory | null {
    if (!itemId) return null;
    if (diff.stations?.some((s) => s.id === itemId)) return 'stations';
    if (diff.renames?.some((r) => r.id === itemId)) return 'renames';
    if (diff.glyphs.some((g) => g.id === itemId)) return 'glyphs';
    if (diff.kerning.some((k) => k.id === itemId)) return 'kerning';
    if (diff.features.some((f) => f.id === itemId)) return 'features';
    if (diff.fontInfo.some((p) => p.id === itemId)) return 'fontInfo';
    return null;
}

/**
 * Compact inline summary card (used at the end of sandboxed Assistant prompts
 * and reusable wherever a brief font-change preview is needed).
 * Clicking any category chip or glyph thumbnail opens the large tabbed view
 * directly on that category or item.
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

    const activeChips = CATEGORY_META.map((m) => ({
        ...m,
        count: categoryCount(diff, m.key),
        firstId: firstItemIdForCategory(diff, m.key)
    })).filter((c) => c.count > 0);

    const catChipsHtml =
        activeChips.length > 0
            ? `<div class="font-diff-cat-chips">${activeChips
                  .map(
                      (c) =>
                          `<button type="button" class="font-diff-cat-chip" data-jump-category="${c.key}" data-jump-item-id="${escapeHtml(c.firstId ?? '')}">
                              <span>${escapeHtml(c.label)}</span>
                              <span class="font-diff-cat-chip-count">${c.count}</span>
                          </button>`
                  )
                  .join('')}</div>`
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
        ${catChipsHtml}
        ${thumbnailsHtml}
        ${actionsHtml}
    `;

    card.querySelectorAll<HTMLButtonElement>('.font-diff-cat-chip').forEach(
        (btn) => {
            btn.addEventListener('click', () => {
                const itemId = btn.dataset.jumpItemId || undefined;
                options.onInspect(itemId);
            });
        }
    );
    card.querySelector('.font-diff-inspect-btn')?.addEventListener(
        'click',
        () => {
            options.onInspect();
        }
    );
    card.querySelector('.font-diff-thumb-more')?.addEventListener(
        'click',
        () => {
            options.onInspect(diff.glyphs[0]?.id);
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

/**
 * Mount the interactive tabbed Font Diff viewer into any container
 * (used by both `openFontDiffPanel` and Convert to Counterpunch).
 */
export function mountFontDiffView(
    container: HTMLElement,
    options: MountFontDiffViewOptions
): void {
    const { diff } = options;
    const conflicts = options.conflicts ?? [];
    const hideEmptyTabs = options.hideEmptyTabs !== false;
    const conflictByItemId = new Map<string, FontDiffConflict[]>();
    for (const c of conflicts) {
        const list = conflictByItemId.get(c.itemId) ?? [];
        list.push(c);
        conflictByItemId.set(c.itemId, list);
    }

    const visibleTabs = CATEGORY_META.filter(
        (m) => !hideEmptyTabs || categoryCount(diff, m.key) > 0
    );
    const tabsToShow = visibleTabs.length > 0 ? visibleTabs : CATEGORY_META;

    const inferredCat =
        categoryForItemId(diff, options.initialItemId) ??
        (options.initialCategory &&
        categoryCount(diff, options.initialCategory) > 0
            ? options.initialCategory
            : null) ??
        tabsToShow.find((t) => categoryCount(diff, t.key) > 0)?.key ??
        tabsToShow[0]!.key;

    let activeCategory: FontDiffCategory = inferredCat;
    let filterQuery = '';
    let selectedStationId: string | null =
        options.initialItemId &&
        (diff.stations ?? []).some((s) => s.id === options.initialItemId)
            ? options.initialItemId
            : (diff.stations?.[0]?.id ?? null);
    let selectedGlyphId: string | null =
        options.initialItemId &&
        diff.glyphs.some((g) => g.id === options.initialItemId)
            ? options.initialItemId
            : (diff.glyphs[0]?.id ?? null);
    let selectedDrawingIdx = 0;
    let glyphRenderMode: GlyphDiffRenderMode = 'overlay';

    const kernGroups = diff.kerning.filter((k) => k.entryType === 'group');
    const kernPairs = diff.kerning.filter((k) => k.entryType === 'pair');
    let kernSubMode: 'groups' | 'pairs' =
        options.initialItemId &&
        kernPairs.some((p) => p.id === options.initialItemId)
            ? 'pairs'
            : kernGroups.length > 0
              ? 'groups'
              : 'pairs';
    let kernSideFilter: 'all' | 'lkg' | 'rkg' = 'all';
    let selectedKernGroupId: string | null =
        options.initialItemId &&
        kernGroups.some((g) => g.id === options.initialItemId)
            ? options.initialItemId
            : (kernGroups[0]?.id ?? null);

    let featureKindFilter: 'all' | FontDiffItemKind = 'all';
    let selectedFeatureId: string | null =
        options.initialItemId &&
        diff.features.some((f) => f.id === options.initialItemId)
            ? options.initialItemId
            : (diff.features[0]?.id ?? null);

    container.innerHTML = `
        <div class="font-diff-tabbed-shell">
            <div class="font-diff-tab-bar">
                <div class="font-diff-cat-tabs" role="tablist">
                    ${tabsToShow
                        .map((t) => {
                            const count = categoryCount(diff, t.key);
                            const zeroCls = count === 0 ? ' is-zero' : '';
                            return `<button type="button" class="font-diff-cat-tab${zeroCls}" role="tab" data-diff-tab="${t.key}">
                                <span>${escapeHtml(t.label)}</span>
                                <span class="font-diff-cat-tab-count">${count}</span>
                            </button>`;
                        })
                        .join('')}
                </div>
                <input type="search" class="font-diff-filter-input" placeholder="Filter tab…" aria-label="Filter changes" />
            </div>
            <div class="font-diff-tab-panel"></div>
        </div>
    `;

    const tabButtons = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-diff-tab]')
    );
    const filterInput = container.querySelector<HTMLInputElement>(
        '.font-diff-filter-input'
    )!;
    const panelEl = container.querySelector<HTMLElement>(
        '.font-diff-tab-panel'
    )!;

    const syncTabButtons = () => {
        for (const btn of tabButtons) {
            const isActive = btn.dataset.diffTab === activeCategory;
            btn.classList.toggle('is-active', isActive);
            btn.setAttribute('aria-selected', String(isActive));
        }
    };

    const conflictBannerFor = (itemId: string): string => {
        const list = conflictByItemId.get(itemId);
        if (!list?.length) return '';
        return `<div class="font-diff-item-conflict">Conflict: ${escapeHtml(list[0]!.reason)}</div>`;
    };

    const conflictDotFor = (itemId: string): string =>
        conflictByItemId.has(itemId)
            ? '<span class="font-diff-conflict-dot" title="Conflicts with live font">!</span>'
            : '';

    const renderStationDetail = (
        detailEl: HTMLElement,
        s: FontDiffStationItem | undefined
    ) => {
        if (!s) {
            detailEl.innerHTML =
                '<div class="font-diff-empty">Select a station to inspect.</div>';
            return;
        }
        const locMap =
            s.kind === 'removed' ? s.beforeLocation : s.afterLocation;
        const locTags = locMap ? Object.keys(locMap).sort() : [];
        const locSummary =
            locTags.length > 0
                ? locTags.map((t) => `${t}: ${locMap![t]}`).join(' · ')
                : '';
        const rowsHtml =
            s.fieldChanges.length > 0
                ? `<div class="font-diff-meta-changes">
                    <table class="font-diff-table font-diff-info-table">
                        <thead>
                            <tr><th>Field</th><th>Before</th><th>After</th></tr>
                        </thead>
                        <tbody>
                            ${s.fieldChanges
                                .map(
                                    (c) => `<tr>
                                        <td><code>${escapeHtml(c.label)}</code></td>
                                        <td>${formatExpandableValueHtml(c.beforeValue)}</td>
                                        <td>${formatExpandableValueHtml(c.afterValue)}</td>
                                    </tr>`
                                )
                                .join('')}
                        </tbody>
                    </table>
                </div>`
                : '<div class="font-diff-empty">No station property changes to display.</div>';

        detailEl.innerHTML = `
            <div class="font-diff-detail-header">
                <h4>${escapeHtml(s.name)} ${kindBadgeHtml(s.kind)}</h4>
                <span class="font-diff-modal-subtitle"><code>${escapeHtml(s.stationId)}</code></span>
            </div>
            <div class="font-diff-detail-panel">
                ${conflictBannerFor(s.id)}
                ${
                    locSummary
                        ? `<div class="font-diff-metrics-bar"><span>Location: ${escapeHtml(locSummary)}</span></div>`
                        : ''
                }
                ${rowsHtml}
            </div>
        `;
        detailEl
            .querySelectorAll<HTMLButtonElement>('.font-diff-expand-btn')
            .forEach((btn) => {
                btn.addEventListener('click', () => {
                    const wrap = btn.closest<HTMLElement>(
                        '.font-diff-expandable'
                    );
                    if (!wrap) return;
                    const next = wrap.dataset.expanded !== 'true';
                    wrap.dataset.expanded = String(next);
                    const shortEl = wrap.querySelector<HTMLElement>(
                        '.font-diff-pre-short'
                    );
                    const fullEl = wrap.querySelector<HTMLElement>(
                        '.font-diff-pre-full'
                    );
                    if (shortEl) shortEl.hidden = next;
                    if (fullEl) fullEl.hidden = !next;
                    btn.textContent = next
                        ? 'Show less'
                        : `Show more (${(fullEl?.textContent?.length ?? 0).toLocaleString()} chars)`;
                });
            });
    };

    const renderStationsTab = (q: string) => {
        const stations = diff.stations ?? [];
        if (stations.length === 0) {
            panelEl.innerHTML =
                '<div class="font-diff-empty">No station changes.</div>';
            return;
        }
        const filtered = q
            ? stations.filter(
                  (s) =>
                      s.name.toLowerCase().includes(q) ||
                      s.stationId.toLowerCase().includes(q)
              )
            : stations;
        if (
            !selectedStationId ||
            !filtered.some((s) => s.id === selectedStationId)
        ) {
            selectedStationId = filtered[0]?.id ?? null;
        }
        panelEl.innerHTML = `
            <div class="font-diff-modal-body">
                <aside class="font-diff-sidebar">
                    <div class="font-diff-tree">
                        ${
                            filtered.length > 0
                                ? filtered
                                      .map((s) => {
                                          const active =
                                              s.id === selectedStationId
                                                  ? ' is-selected'
                                                  : '';
                                          return `<button type="button" class="font-diff-tree-item${active}" data-entry-id="${escapeHtml(s.id)}">
                                              <span class="font-diff-tree-label">${escapeHtml(s.name)}</span>
                                              <span class="font-diff-tree-meta">${conflictDotFor(s.id)}${kindBadgeHtml(s.kind)}</span>
                                          </button>`;
                                      })
                                      .join('')
                                : '<div class="font-diff-empty">No matching stations.</div>'
                        }
                    </div>
                </aside>
                <section class="font-diff-detail"></section>
            </div>
        `;
        const detailEl =
            panelEl.querySelector<HTMLElement>('.font-diff-detail')!;
        const treeEl = panelEl.querySelector<HTMLElement>('.font-diff-tree')!;
        renderStationDetail(
            detailEl,
            filtered.find((s) => s.id === selectedStationId)
        );
        bindSelectableList(treeEl, (id) => {
            selectedStationId = id;
            renderStationDetail(
                detailEl,
                filtered.find((s) => s.id === selectedStationId)
            );
        });
    };

    const renderRenamesTab = (q: string) => {
        const all: readonly FontDiffRenameItem[] = diff.renames ?? [];
        if (all.length === 0) {
            panelEl.innerHTML =
                '<div class="font-diff-empty">No glyph renames.</div>';
            return;
        }
        const filtered = q
            ? all.filter(
                  (r) =>
                      r.from.toLowerCase().includes(q) ||
                      r.to.toLowerCase().includes(q)
              )
            : all;
        panelEl.innerHTML = `
            <div class="font-diff-sub-bar">
                <span class="font-diff-sub-meta">${filtered.length} ${filtered.length === 1 ? 'rename' : 'renames'}</span>
            </div>
            <div class="font-diff-table-scroll">
                <table class="font-diff-table">
                    <thead>
                        <tr><th>Current Name</th><th></th><th>Counterpunch Name</th></tr>
                    </thead>
                    <tbody>
                        ${filtered
                            .map(
                                (r) => `<tr>
                                    <td><code>${escapeHtml(r.from)}</code></td>
                                    <td class="font-diff-arrow-cell">→</td>
                                    <td><code>${escapeHtml(r.to)}</code></td>
                                </tr>`
                            )
                            .join('')}
                    </tbody>
                </table>
            </div>
        `;
    };

    const renderGlyphDetail = (
        detailEl: HTMLElement,
        g: FontDiffGlyphItem | undefined
    ) => {
        if (!g) {
            detailEl.innerHTML =
                '<div class="font-diff-empty">Select a glyph to inspect.</div>';
            return;
        }
        const drawing = g.drawings[selectedDrawingIdx] ?? g.drawings[0] ?? null;
        if (drawing) {
            options.resolveDrawingShapes?.(g, drawing);
        }
        const hasStations = g.drawings.some(
            (d) => (d.drawingKind ?? 'station') === 'station'
        );
        const hasAux = g.drawings.some(
            (d) => (d.drawingKind ?? 'station') !== 'station'
        );
        let insertedAuxDivider = false;
        const stationTabs =
            g.drawings.length > 0
                ? `<div class="font-diff-station-tabs">${g.drawings
                      .map((d, idx) => {
                          const isStation =
                              (d.drawingKind ?? 'station') === 'station';
                          let sep = '';
                          if (
                              hasStations &&
                              hasAux &&
                              !isStation &&
                              !insertedAuxDivider
                          ) {
                              insertedAuxDivider = true;
                              sep =
                                  '<span class="font-diff-station-sep" aria-hidden="true"></span>';
                          }
                          const kindCls = isStation
                              ? ' is-station'
                              : ' is-auxiliary';
                          const dot = isStation
                              ? '<span class="font-diff-station-dot" title="Station drawing"></span>'
                              : '';
                          const drawingBadge =
                              d.kind !== 'modified'
                                  ? ` ${kindBadgeHtml(d.kind)}`
                                  : '';
                          return `${sep}<button type="button" class="font-diff-tab${kindCls}${idx === selectedDrawingIdx ? ' is-active' : ''}" data-drawing-idx="${idx}">${dot}${escapeHtml(d.stationName ?? d.drawingId)}${drawingBadge}</button>`;
                      })
                      .join('')}</div>`
                : '';
        const hasShapes = Boolean(
            drawing &&
            (drawing.beforeShapes.length > 0 || drawing.afterShapes.length > 0)
        );
        const effectiveRenderMode: GlyphDiffRenderMode =
            drawing?.kind === 'added' && drawing.beforeShapes.length === 0
                ? 'after'
                : drawing?.kind === 'removed' &&
                    drawing.afterShapes.length === 0
                  ? 'before'
                  : glyphRenderMode;
        const modeTabs =
            hasShapes && drawing?.kind === 'modified'
                ? `<div class="font-diff-mode-tabs">
                ${(['overlay', 'after', 'before'] as GlyphDiffRenderMode[])
                    .map(
                        (m) =>
                            `<button type="button" class="font-diff-tab${m === glyphRenderMode ? ' is-active' : ''}" data-render-mode="${m}">${m[0]!.toUpperCase()}${m.slice(1)}</button>`
                    )
                    .join('')}
            </div>`
                : '';
        const widthMeta = !drawing
            ? ''
            : drawing.kind === 'added' && drawing.afterWidth != null
              ? `Width: ${drawing.afterWidth}`
              : drawing.kind === 'removed' && drawing.beforeWidth != null
                ? `Width: ${drawing.beforeWidth}`
                : drawing.beforeWidth === drawing.afterWidth
                  ? ''
                  : `Width: ${drawing.beforeWidth ?? '—'} → ${drawing.afterWidth ?? '—'}${
                        drawing.beforeWidth != null &&
                        drawing.afterWidth != null
                            ? ` (${drawing.afterWidth - drawing.beforeWidth >= 0 ? '+' : ''}${drawing.afterWidth - drawing.beforeWidth})`
                            : ''
                    }`;
        const svgHtml =
            hasShapes && drawing
                ? `<div class="font-diff-glyph-stage">${renderGlyphDiffSvg({
                      beforeShapes: drawing.beforeShapes,
                      afterShapes: drawing.afterShapes,
                      beforeWidth: drawing.beforeWidth,
                      afterWidth: drawing.afterWidth,
                      beforeAnchors: drawing.beforeAnchors,
                      afterAnchors: drawing.afterAnchors,
                      mode: effectiveRenderMode
                  })}</div>`
                : '';

        const allMetaChanges = [
            ...(drawing?.metadataChanges ?? []),
            ...(g.propertyChanges ?? [])
        ];
        const emptyDrawingNote =
            drawing?.kind === 'added'
                ? `<div class="font-diff-empty">Added empty drawing${drawing.afterWidth != null ? ` (width ${drawing.afterWidth})` : ''}.</div>`
                : drawing?.kind === 'removed'
                  ? `<div class="font-diff-empty">Removed empty drawing${drawing.beforeWidth != null ? ` (width ${drawing.beforeWidth})` : ''}.</div>`
                  : '<div class="font-diff-empty">No drawing geometry or metadata changes to display.</div>';
        const metaChangesHtml =
            allMetaChanges.length > 0
                ? `<div class="font-diff-meta-changes">
                    <table class="font-diff-table font-diff-info-table">
                        <thead>
                            <tr><th>Changed Data</th><th>Before</th><th>After</th></tr>
                        </thead>
                        <tbody>
                            ${allMetaChanges
                                .map(
                                    (c) => `<tr>
                                        <td><code>${escapeHtml(c.label)}</code></td>
                                        <td>${formatExpandableValueHtml(c.beforeValue)}</td>
                                        <td>${formatExpandableValueHtml(c.afterValue)}</td>
                                    </tr>`
                                )
                                .join('')}
                        </tbody>
                    </table>
                </div>`
                : !hasShapes
                  ? emptyDrawingNote
                  : '';

        detailEl.innerHTML = `
            <div class="font-diff-detail-header">
                <h4>${escapeHtml(g.name)} ${kindBadgeHtml(g.kind)}</h4>
                ${modeTabs}
            </div>
            ${stationTabs}
            <div class="font-diff-detail-panel">
                ${conflictBannerFor(g.id)}
                ${svgHtml}
                ${
                    widthMeta || (drawing && drawing.changedFields.length > 0)
                        ? `<div class="font-diff-metrics-bar">
                            <span>${escapeHtml(widthMeta)}</span>
                            ${
                                drawing && drawing.changedFields.length > 0
                                    ? `<span>Changed: ${escapeHtml(drawing.changedFields.join(', '))}</span>`
                                    : ''
                            }
                        </div>`
                        : ''
                }
                ${metaChangesHtml}
            </div>
        `;

        detailEl
            .querySelectorAll<HTMLButtonElement>('.font-diff-expand-btn')
            .forEach((btn) => {
                btn.addEventListener('click', () => {
                    const wrap = btn.closest<HTMLElement>(
                        '.font-diff-expandable'
                    );
                    if (!wrap) return;
                    const next = wrap.dataset.expanded !== 'true';
                    wrap.dataset.expanded = String(next);
                    const shortEl = wrap.querySelector<HTMLElement>(
                        '.font-diff-pre-short'
                    );
                    const fullEl = wrap.querySelector<HTMLElement>(
                        '.font-diff-pre-full'
                    );
                    if (shortEl) shortEl.hidden = next;
                    if (fullEl) fullEl.hidden = !next;
                    btn.textContent = next
                        ? 'Show less'
                        : `Show more (${(fullEl?.textContent?.length ?? 0).toLocaleString()} chars)`;
                });
            });

        detailEl
            .querySelectorAll<HTMLButtonElement>('[data-drawing-idx]')
            .forEach((btn) => {
                btn.addEventListener('click', () => {
                    selectedDrawingIdx = Number(btn.dataset.drawingIdx) || 0;
                    renderGlyphDetail(detailEl, g);
                });
            });
        detailEl
            .querySelectorAll<HTMLButtonElement>('[data-render-mode]')
            .forEach((btn) => {
                btn.addEventListener('click', () => {
                    glyphRenderMode =
                        (btn.dataset.renderMode as GlyphDiffRenderMode) ??
                        'overlay';
                    renderGlyphDetail(detailEl, g);
                });
            });
    };

    const renderGlyphsTab = (q: string) => {
        if (diff.glyphs.length === 0) {
            panelEl.innerHTML =
                '<div class="font-diff-empty">No glyph changes.</div>';
            return;
        }
        const filtered = q
            ? diff.glyphs.filter((g) => g.name.toLowerCase().includes(q))
            : diff.glyphs;
        if (
            !selectedGlyphId ||
            !filtered.some((g) => g.id === selectedGlyphId)
        ) {
            selectedGlyphId = filtered[0]?.id ?? null;
            selectedDrawingIdx = 0;
        }
        panelEl.innerHTML = `
            <div class="font-diff-modal-body">
                <aside class="font-diff-sidebar">
                    <div class="font-diff-tree">
                        ${
                            filtered.length > 0
                                ? filtered
                                      .map((g) => {
                                          const active =
                                              g.id === selectedGlyphId
                                                  ? ' is-selected'
                                                  : '';
                                          return `<button type="button" class="font-diff-tree-item${active}" data-entry-id="${escapeHtml(g.id)}">
                                              <span class="font-diff-tree-label">${escapeHtml(g.name)}</span>
                                              <span class="font-diff-tree-meta">${conflictDotFor(g.id)}${g.kind === 'modified' ? '' : kindBadgeHtml(g.kind)}</span>
                                          </button>`;
                                      })
                                      .join('')
                                : '<div class="font-diff-empty">No matching glyphs.</div>'
                        }
                    </div>
                </aside>
                <section class="font-diff-detail"></section>
            </div>
        `;

        const detailEl =
            panelEl.querySelector<HTMLElement>('.font-diff-detail')!;
        const treeEl = panelEl.querySelector<HTMLElement>('.font-diff-tree')!;
        const selected = filtered.find((g) => g.id === selectedGlyphId);
        renderGlyphDetail(detailEl, selected);

        bindSelectableList(treeEl, (id) => {
            selectedGlyphId = id;
            selectedDrawingIdx = 0;
            renderGlyphDetail(
                detailEl,
                filtered.find((g) => g.id === selectedGlyphId)
            );
        });
    };

    const renderKerningGroupDetail = (
        detailEl: HTMLElement,
        k: FontDiffKerningItem | undefined
    ) => {
        if (!k) {
            detailEl.innerHTML =
                '<div class="font-diff-empty">Select a kerning group to inspect.</div>';
            return;
        }
        const label = k.left || k.right;
        const beforeList = Array.isArray(k.beforeValue)
            ? (k.beforeValue as string[])
            : [];
        const afterList = Array.isArray(k.afterValue)
            ? (k.afterValue as string[])
            : [];
        const beforeSet = new Set(beforeList);
        const afterSet = new Set(afterList);
        const added = afterList.filter((g) => !beforeSet.has(g));
        const removed = beforeList.filter((g) => !afterSet.has(g));
        const kept = afterList.length - added.length;
        const sideLabel = k.left
            ? 'Right Kerning Group (first side)'
            : 'Left Kerning Group (second side)';
        const chipsHtml = [
            ...added.map(
                (g) =>
                    `<span class="font-diff-member-chip is-added">+ ${escapeHtml(g)}</span>`
            ),
            ...removed.map(
                (g) =>
                    `<span class="font-diff-member-chip is-removed">− ${escapeHtml(g)}</span>`
            )
        ].join('');

        detailEl.innerHTML = `
            <div class="font-diff-detail-header">
                <h4>${escapeHtml(label)} ${kindBadgeHtml(k.kind)}</h4>
                <span class="font-diff-modal-subtitle">${escapeHtml(sideLabel)}</span>
            </div>
            <div class="font-diff-detail-panel">
                ${conflictBannerFor(k.id)}
                <div class="font-diff-metrics-bar">
                    <span>+${added.length} added</span>
                    <span>−${removed.length} removed</span>
                    <span>${kept} unchanged</span>
                </div>
                <div class="font-diff-member-chips">${chipsHtml || '<div class="font-diff-empty">No member changes.</div>'}</div>
            </div>
        `;
    };

    const renderKerningTab = (q: string) => {
        if (diff.kerning.length === 0) {
            panelEl.innerHTML =
                '<div class="font-diff-empty">No kerning changes.</div>';
            return;
        }

        const modeBarHtml = `
            <div class="font-diff-sub-bar">
                <div class="font-diff-seg-group">
                    ${
                        kernGroups.length > 0
                            ? `<button type="button" class="font-diff-seg-btn${kernSubMode === 'groups' ? ' is-active' : ''}" data-kern-mode="groups">Groups (${kernGroups.length})</button>`
                            : ''
                    }
                    ${
                        kernPairs.length > 0
                            ? `<button type="button" class="font-diff-seg-btn${kernSubMode === 'pairs' ? ' is-active' : ''}" data-kern-mode="pairs">Pairs (${kernPairs.length})</button>`
                            : ''
                    }
                </div>
                ${
                    kernSubMode === 'groups' && kernGroups.length > 0
                        ? `<div class="font-diff-seg-group">
                            <button type="button" class="font-diff-seg-btn${kernSideFilter === 'all' ? ' is-active' : ''}" data-kern-side="all">All</button>
                            <button type="button" class="font-diff-seg-btn${kernSideFilter === 'lkg' ? ' is-active' : ''}" data-kern-side="lkg">LKG</button>
                            <button type="button" class="font-diff-seg-btn${kernSideFilter === 'rkg' ? ' is-active' : ''}" data-kern-side="rkg">RKG</button>
                        </div>`
                        : ''
                }
            </div>
        `;

        if (kernSubMode === 'pairs') {
            const filtered = q
                ? kernPairs.filter(
                      (p) =>
                          p.left.toLowerCase().includes(q) ||
                          p.right.toLowerCase().includes(q) ||
                          (p.stationName ?? '').toLowerCase().includes(q)
                  )
                : kernPairs;
            panelEl.innerHTML = `
                ${modeBarHtml}
                <div class="font-diff-table-scroll">
                    <table class="font-diff-table">
                        <thead>
                            <tr><th>Station</th><th>Left</th><th>Right</th><th>Before</th><th>After</th><th>Delta</th></tr>
                        </thead>
                        <tbody>
                            ${filtered
                                .map((p) => {
                                    const delta =
                                        typeof p.beforeValue === 'number' &&
                                        typeof p.afterValue === 'number'
                                            ? p.afterValue - p.beforeValue
                                            : null;
                                    return `<tr>
                                        <td>${escapeHtml(p.stationName ?? 'All')}</td>
                                        <td><code>${escapeHtml(p.left)}</code></td>
                                        <td><code>${escapeHtml(p.right)}</code></td>
                                        <td><code>${escapeHtml(formatJsonPreview(p.beforeValue))}</code></td>
                                        <td><code>${escapeHtml(formatJsonPreview(p.afterValue))}</code></td>
                                        <td>${delta == null ? kindBadgeHtml(p.kind) : `${delta >= 0 ? '+' : ''}${delta}`}</td>
                                    </tr>`;
                                })
                                .join('')}
                        </tbody>
                    </table>
                </div>
            `;
        } else {
            const sideFiltered = kernGroups.filter((g) => {
                if (kernSideFilter === 'rkg') return Boolean(g.left);
                if (kernSideFilter === 'lkg') return Boolean(g.right);
                return true;
            });
            const filtered = q
                ? sideFiltered.filter((g) =>
                      (g.left || g.right).toLowerCase().includes(q)
                  )
                : sideFiltered;
            if (
                !selectedKernGroupId ||
                !filtered.some((g) => g.id === selectedKernGroupId)
            ) {
                selectedKernGroupId = filtered[0]?.id ?? null;
            }
            panelEl.innerHTML = `
                ${modeBarHtml}
                <div class="font-diff-modal-body">
                    <aside class="font-diff-sidebar">
                        <div class="font-diff-tree">
                            ${
                                filtered.length > 0
                                    ? filtered
                                          .map((g) => {
                                              const active =
                                                  g.id === selectedKernGroupId
                                                      ? ' is-selected'
                                                      : '';
                                              const label = g.left || g.right;
                                              return `<button type="button" class="font-diff-tree-item${active}" data-entry-id="${escapeHtml(g.id)}">
                                                  <span class="font-diff-tree-label">${escapeHtml(label)}</span>
                                                  <span class="font-diff-tree-meta">${conflictDotFor(g.id)}${g.kind === 'modified' ? '' : kindBadgeHtml(g.kind)}</span>
                                              </button>`;
                                          })
                                          .join('')
                                    : '<div class="font-diff-empty">No matching kerning groups.</div>'
                            }
                        </div>
                    </aside>
                    <section class="font-diff-detail"></section>
                </div>
            `;
            const detailEl =
                panelEl.querySelector<HTMLElement>('.font-diff-detail')!;
            const treeEl =
                panelEl.querySelector<HTMLElement>('.font-diff-tree')!;
            renderKerningGroupDetail(
                detailEl,
                filtered.find((g) => g.id === selectedKernGroupId)
            );
            bindSelectableList(treeEl, (id) => {
                selectedKernGroupId = id;
                renderKerningGroupDetail(
                    detailEl,
                    filtered.find((g) => g.id === selectedKernGroupId)
                );
            });
        }

        panelEl
            .querySelectorAll<HTMLButtonElement>('[data-kern-mode]')
            .forEach((btn) => {
                btn.addEventListener('click', () => {
                    kernSubMode =
                        btn.dataset.kernMode === 'pairs' ? 'pairs' : 'groups';
                    renderKerningTab(q);
                });
            });
        panelEl
            .querySelectorAll<HTMLButtonElement>('[data-kern-side]')
            .forEach((btn) => {
                btn.addEventListener('click', () => {
                    const s = btn.dataset.kernSide;
                    kernSideFilter = s === 'lkg' || s === 'rkg' ? s : 'all';
                    renderKerningTab(q);
                });
            });
    };

    const renderFeatureDetail = (
        detailEl: HTMLElement,
        f: FontDiffFeatureItem | undefined
    ) => {
        if (!f) {
            detailEl.innerHTML =
                '<div class="font-diff-empty">Select a feature block to inspect.</div>';
            return;
        }
        const beforeFormatted = formatOpenTypeCodeForDiff(
            f.section,
            f.beforeCode
        );
        const afterFormatted = formatOpenTypeCodeForDiff(
            f.section,
            f.afterCode
        );
        const splitDiff = buildSideBySideLineDiff(
            beforeFormatted,
            afterFormatted
        );
        const statsHtml = [
            splitDiff.addedLines > 0
                ? `<span class="font-diff-line-stat is-added">+${splitDiff.addedLines}</span>`
                : '',
            splitDiff.removedLines > 0
                ? `<span class="font-diff-line-stat is-removed">−${splitDiff.removedLines}</span>`
                : ''
        ]
            .filter(Boolean)
            .join('');
        detailEl.innerHTML = `
            <div class="font-diff-detail-header">
                <h4>${escapeHtml(f.section)}: ${escapeHtml(f.tag)} ${kindBadgeHtml(f.kind)}</h4>
                <div class="font-diff-line-stats">${statsHtml}</div>
            </div>
            <div class="font-diff-detail-panel font-diff-detail-panel-split">
                ${conflictBannerFor(f.id)}
                ${renderSplitDiffHtml(splitDiff, { beforeLabel: 'Before', afterLabel: 'After' })}
            </div>
        `;
        wireSplitDiffScrollSync(detailEl);
    };

    const renderFeaturesTab = (q: string) => {
        if (diff.features.length === 0) {
            panelEl.innerHTML =
                '<div class="font-diff-empty">No OpenType feature changes.</div>';
            return;
        }
        const addedCount = diff.features.filter(
            (f) => f.kind === 'added'
        ).length;
        const editedCount = diff.features.filter(
            (f) => f.kind === 'modified'
        ).length;
        const removedCount = diff.features.filter(
            (f) => f.kind === 'removed'
        ).length;

        const kindFiltered =
            featureKindFilter === 'all'
                ? diff.features
                : diff.features.filter((f) => f.kind === featureKindFilter);
        const filtered = q
            ? kindFiltered.filter((f) =>
                  `${f.section}: ${f.tag}`.toLowerCase().includes(q)
              )
            : kindFiltered;
        if (
            !selectedFeatureId ||
            !filtered.some((f) => f.id === selectedFeatureId)
        ) {
            selectedFeatureId = filtered[0]?.id ?? null;
        }

        panelEl.innerHTML = `
            <div class="font-diff-sub-bar">
                <div class="font-diff-seg-group">
                    <button type="button" class="font-diff-seg-btn${featureKindFilter === 'all' ? ' is-active' : ''}" data-feat-kind="all">All (${diff.features.length})</button>
                    ${addedCount > 0 ? `<button type="button" class="font-diff-seg-btn${featureKindFilter === 'added' ? ' is-active' : ''}" data-feat-kind="added">Added (${addedCount})</button>` : ''}
                    ${editedCount > 0 ? `<button type="button" class="font-diff-seg-btn${featureKindFilter === 'modified' ? ' is-active' : ''}" data-feat-kind="modified">Edited (${editedCount})</button>` : ''}
                    ${removedCount > 0 ? `<button type="button" class="font-diff-seg-btn${featureKindFilter === 'removed' ? ' is-active' : ''}" data-feat-kind="removed">Removed (${removedCount})</button>` : ''}
                </div>
            </div>
            <div class="font-diff-modal-body">
                <aside class="font-diff-sidebar">
                    <div class="font-diff-tree">
                        ${
                            filtered.length > 0
                                ? filtered
                                      .map((f) => {
                                          const active =
                                              f.id === selectedFeatureId
                                                  ? ' is-selected'
                                                  : '';
                                          return `<button type="button" class="font-diff-tree-item${active}" data-entry-id="${escapeHtml(f.id)}">
                                              <span class="font-diff-tree-label">${escapeHtml(`${f.section}: ${f.tag}`)}</span>
                                              <span class="font-diff-tree-meta">${conflictDotFor(f.id)}${f.kind === 'modified' ? '' : kindBadgeHtml(f.kind)}</span>
                                          </button>`;
                                      })
                                      .join('')
                                : '<div class="font-diff-empty">No matching feature blocks.</div>'
                        }
                    </div>
                </aside>
                <section class="font-diff-detail"></section>
            </div>
        `;

        const detailEl =
            panelEl.querySelector<HTMLElement>('.font-diff-detail')!;
        const treeEl = panelEl.querySelector<HTMLElement>('.font-diff-tree')!;
        renderFeatureDetail(
            detailEl,
            filtered.find((f) => f.id === selectedFeatureId)
        );

        panelEl
            .querySelectorAll<HTMLButtonElement>('[data-feat-kind]')
            .forEach((btn) => {
                btn.addEventListener('click', () => {
                    const k = btn.dataset.featKind;
                    featureKindFilter =
                        k === 'added' || k === 'modified' || k === 'removed'
                            ? k
                            : 'all';
                    renderFeaturesTab(q);
                });
            });
        bindSelectableList(treeEl, (id) => {
            selectedFeatureId = id;
            renderFeatureDetail(
                detailEl,
                filtered.find((f) => f.id === selectedFeatureId)
            );
        });
    };

    const renderFontInfoTab = (q: string) => {
        if (diff.fontInfo.length === 0) {
            panelEl.innerHTML =
                '<div class="font-diff-empty">No font info changes.</div>';
            return;
        }
        const filtered: FontDiffPropertyItem[] = q
            ? diff.fontInfo.filter((p) => p.label.toLowerCase().includes(q))
            : diff.fontInfo;

        const isScalarLine = (val: unknown): boolean => {
            if (val === undefined || val === null) return true;
            if (
                typeof val === 'number' ||
                typeof val === 'boolean' ||
                (typeof val === 'string' &&
                    !val.includes('\n') &&
                    val.length <= 80)
            ) {
                return true;
            }
            return false;
        };

        const itemsHtml = filtered
            .map((p, idx) => {
                if (isScalarLine(p.beforeValue) && isScalarLine(p.afterValue)) {
                    const beforeStr = formatJsonPreview(p.beforeValue);
                    const afterStr = formatJsonPreview(p.afterValue);
                    return `
                        <div class="font-diff-info-card is-scalar">
                            <div class="font-diff-info-card-header">
                                <span class="font-diff-info-card-title">${escapeHtml(p.label)} ${kindBadgeHtml(p.kind)}</span>
                                <span class="font-diff-info-scalar-values">
                                    <code class="font-diff-scalar-before">${escapeHtml(beforeStr)}</code>
                                    <span class="font-diff-scalar-arrow">→</span>
                                    <code class="font-diff-scalar-after">${escapeHtml(afterStr)}</code>
                                </span>
                            </div>
                        </div>
                    `;
                }

                const beforeText = formatDiffValueForLines(p.beforeValue);
                const afterText = formatDiffValueForLines(p.afterValue);
                const splitDiff = buildSideBySideLineDiff(
                    beforeText,
                    afterText
                );
                const statsHtml = [
                    splitDiff.addedLines > 0
                        ? `<span class="font-diff-line-stat is-added">+${splitDiff.addedLines}</span>`
                        : '',
                    splitDiff.removedLines > 0
                        ? `<span class="font-diff-line-stat is-removed">−${splitDiff.removedLines}</span>`
                        : ''
                ]
                    .filter(Boolean)
                    .join('');

                return `
                    <div class="font-diff-info-card" data-info-card="${idx}" data-expanded="false">
                        <button type="button" class="font-diff-info-card-toggle" aria-expanded="false">
                            <span class="font-diff-info-card-chevron" aria-hidden="true">▸</span>
                            <span class="font-diff-info-card-title">${escapeHtml(p.label)} ${kindBadgeHtml(p.kind)}</span>
                            <span class="font-diff-line-stats">${statsHtml}</span>
                            <span class="font-diff-info-card-action">Show diff</span>
                        </button>
                        <div class="font-diff-info-card-body" hidden>
                            ${renderSplitDiffHtml(splitDiff, {
                                beforeLabel: 'Before',
                                afterLabel: 'After',
                                compact: true
                            })}
                        </div>
                    </div>
                `;
            })
            .join('');

        panelEl.innerHTML = `
            <div class="font-diff-info-list">
                ${itemsHtml || '<div class="font-diff-empty">No matching font info fields.</div>'}
            </div>
        `;

        wireSplitDiffScrollSync(panelEl);

        panelEl
            .querySelectorAll<HTMLButtonElement>('.font-diff-info-card-toggle')
            .forEach((btn) => {
                btn.addEventListener('click', () => {
                    const card = btn.closest<HTMLElement>(
                        '.font-diff-info-card'
                    );
                    if (!card) return;
                    const next = card.dataset.expanded !== 'true';
                    card.dataset.expanded = String(next);
                    btn.setAttribute('aria-expanded', String(next));
                    const chevron = btn.querySelector<HTMLElement>(
                        '.font-diff-info-card-chevron'
                    );
                    const action = btn.querySelector<HTMLElement>(
                        '.font-diff-info-card-action'
                    );
                    const body = card.querySelector<HTMLElement>(
                        '.font-diff-info-card-body'
                    );
                    if (chevron) chevron.textContent = next ? '▾' : '▸';
                    if (action) {
                        action.textContent = next ? 'Hide diff' : 'Show diff';
                    }
                    if (body) body.hidden = !next;
                });
            });
    };

    const renderActiveTab = () => {
        syncTabButtons();
        const q = filterQuery.trim().toLowerCase();
        switch (activeCategory) {
            case 'stations':
                renderStationsTab(q);
                break;
            case 'renames':
                renderRenamesTab(q);
                break;
            case 'glyphs':
                renderGlyphsTab(q);
                break;
            case 'kerning':
                renderKerningTab(q);
                break;
            case 'features':
                renderFeaturesTab(q);
                break;
            case 'fontInfo':
                renderFontInfoTab(q);
                break;
        }
    };

    for (const btn of tabButtons) {
        btn.addEventListener('click', () => {
            const next = btn.dataset.diffTab as FontDiffCategory | undefined;
            if (!next || next === activeCategory) return;
            activeCategory = next;
            filterQuery = '';
            filterInput.value = '';
            options.onCategoryChange?.(next);
            renderActiveTab();
        });
    }

    filterInput.addEventListener('input', () => {
        filterQuery = filterInput.value;
        renderActiveTab();
    });

    renderActiveTab();
}

/**
 * Open the reusable full-size Font Diff Panel modal.
 */
export function openFontDiffPanel(
    options: OpenFontDiffPanelOptions
): MountedModalOverlay {
    const { diff } = options;
    const conflicts = options.conflicts ?? [];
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
            <div class="font-diff-mount-host"></div>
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

    const mountHost = mounted.overlay.querySelector<HTMLElement>(
        '.font-diff-mount-host'
    )!;
    mountFontDiffView(mountHost, {
        diff,
        conflicts,
        initialItemId: options.initialItemId,
        initialCategory: options.initialCategory,
        hideEmptyTabs: true,
        resolveDrawingShapes: options.resolveDrawingShapes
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

    return mounted;
}
