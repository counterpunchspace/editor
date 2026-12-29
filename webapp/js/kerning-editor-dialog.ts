import { ArrowAdjustableTextInput } from './arrow-adjustable-text-input';
import type { Station } from './babelfont-model';
import { forEachKerningPair } from './delete-glyphs-preflight';
import {
    getKerningPairValue,
    getStationDisplayLabel,
    kerningGroupListSide,
    setKerningPairValueOnStation,
    type KerningContainer
} from './kerning-utils';
import { Logger } from './logger';
import { runBridgeTransaction } from './bridge-transaction';
import { reportRefusedEdit } from './glyph-canvas/edit-refusal-notice';
import { trackPendingCommit } from './pending-edits';
import { escapeHtml } from './ui/escape-html';
import { bindModalEscape, type ModalEscapeBinding } from './ui/modal-escape';
import {
    commitKerningGroupMembershipEdit,
    commitKerningGroupRename,
    type KerningPairSide
} from './glyph-canvas/kerning-group-widget';
import {
    planAutomaticKerningGroupsForFont,
    inspectGlyphsKerningGroupStatus
} from './skills/managed-kerning-groups';

const console = new Logger('KerningEditorDialog');

type KerningEditorView = 'pairs' | 'groups';
type KerningDirection = 'ltr' | 'rtl';
type SortColumn = 'first' | 'second';
type SortDirection = 'asc' | 'desc';

type KerningPairRow = {
    first: string;
    second: string;
    values: Array<number | null>;
};

function compareStrings(left: string, right: string): number {
    return left.localeCompare(right, undefined, {
        numeric: true,
        sensitivity: 'base'
    });
}

function isSamePair(
    first: string | null,
    second: string | null,
    otherFirst: string,
    otherSecond: string
): boolean {
    return first === otherFirst && second === otherSecond;
}

function formatPairSideHtml(sideKey: string): string {
    const escaped = escapeHtml(sideKey);
    if (sideKey.startsWith('@')) {
        return `<strong class="kerning-editor-class-name">${escaped}</strong>`;
    }
    return escaped;
}

export class KerningEditorDialog {
    private readonly modal = document.getElementById('kerning-editor-modal');
    private readonly content = document.getElementById(
        'kerning-editor-modal-content'
    );
    private escapeBinding: ModalEscapeBinding | null = null;
    private activeView: KerningEditorView = 'pairs';
    private activeGroupSide: KerningPairSide = 'second';
    private direction: KerningDirection = 'ltr';
    private sortColumn: SortColumn = 'first';
    private sortDirection: SortDirection = 'asc';
    private selectedFirst: string | null = null;
    private selectedSecond: string | null = null;
    private searchQuery = '';
    private tableWrap: HTMLElement | null = null;
    private deleteButton: HTMLButtonElement | null = null;
    private cleanupButton: HTMLButtonElement | null = null;
    private managedCheckbox: HTMLInputElement | null = null;
    private statusMessageEl: HTMLElement | null = null;
    private directionGroupEl: HTMLElement | null = null;
    private groupSideGroupEl: HTMLElement | null = null;
    private searchInput: HTMLInputElement | null = null;
    private arrowInputs: ArrowAdjustableTextInput[] = [];
    private readonly handleFontModelSync = () => {
        if (this.isOpen()) {
            this.renderActiveView({ preserveScroll: true });
        }
    };
    private readonly handleKeyDown = (event: KeyboardEvent) => {
        if (!this.isOpen() || this.activeView !== 'pairs') {
            return;
        }
        if (event.key !== 'Delete' && event.key !== 'Backspace') {
            return;
        }
        const target = event.target;
        if (
            target instanceof HTMLInputElement ||
            target instanceof HTMLTextAreaElement ||
            (target instanceof HTMLElement && target.isContentEditable)
        ) {
            return;
        }
        if (this.selectedFirst === null || this.selectedSecond === null) {
            return;
        }
        if (!this.hasVisibleSelectedRow()) {
            return;
        }
        event.preventDefault();
        this.deleteSelectedRow();
    };

    constructor() {
        this.buildContent();
        this.registerEvents();
    }

    open(): void {
        if (!this.modal || !this.content) {
            return;
        }
        if (!window.currentFontModel) {
            console.warn('No font open; cannot open Kerning Editor');
            return;
        }

        const textModePair =
            window.glyphCanvas?.getActiveTextModeKerningPairSelection?.() ??
            null;
        let scrollSelectedToCenter = false;
        if (textModePair) {
            this.activeView = 'pairs';
            this.applyDirection(textModePair.isRTL ? 'rtl' : 'ltr', {
                clearSelection: false
            });
            this.selectedFirst = textModePair.firstKey;
            this.selectedSecond = textModePair.secondKey;
            // Clear search so the property-panel pair is not filtered out.
            this.searchQuery = '';
            if (this.searchInput) {
                this.searchInput.value = '';
            }
            scrollSelectedToCenter = true;
        }

        this.modal.style.display = 'flex';
        this.escapeBinding?.release();
        this.escapeBinding = bindModalEscape(() => this.close(), {
            isOpen: () => this.isOpen()
        });
        window.addEventListener('fontModelSync', this.handleFontModelSync);
        window.addEventListener('keydown', this.handleKeyDown);
        if (this.searchInput) {
            this.searchInput.value = this.searchQuery;
        }
        this.setStatusMessage('');
        this.syncToolbarControls();
        this.renderActiveView({
            preserveScroll: false,
            scrollSelectedToCenter
        });
        this.updateDeleteEnabled();
        if (!scrollSelectedToCenter) {
            requestAnimationFrame(() => this.searchInput?.focus());
        }
    }

    isOpen(): boolean {
        return this.modal?.style.display === 'flex';
    }

    private close(): void {
        this.escapeBinding?.release();
        this.escapeBinding = null;
        window.removeEventListener('fontModelSync', this.handleFontModelSync);
        window.removeEventListener('keydown', this.handleKeyDown);
        this.arrowInputs = [];
        if (this.modal) {
            this.modal.style.display = 'none';
        }
    }

    private buildContent(): void {
        if (!this.content) {
            return;
        }

        this.content.innerHTML = `
            <div class="kerning-editor-toolbar">
                <div class="kerning-editor-toolbar-start">
                    <div class="kerning-editor-direction" role="group" aria-label="Kerning editor view">
                        <button type="button" class="kerning-editor-view-btn active" data-view="pairs">Pairs</button>
                        <button type="button" class="kerning-editor-view-btn" data-view="groups">Groups</button>
                    </div>
                    <div class="kerning-editor-direction" id="kerning-editor-direction-group" role="group" aria-label="Kerning direction">
                        <button type="button" class="kerning-editor-direction-btn active" data-direction="ltr">LTR</button>
                        <button type="button" class="kerning-editor-direction-btn" data-direction="rtl">RTL</button>
                    </div>
                    <div class="kerning-editor-direction" id="kerning-editor-side-group" role="group" aria-label="Kerning group side" hidden>
                        <button type="button" class="kerning-editor-side-btn active" data-group-side="second">Left (LKG)</button>
                        <button type="button" class="kerning-editor-side-btn" data-group-side="first">Right (RKG)</button>
                    </div>
                    <div class="find-glyph-search overview-search-control kerning-editor-search">
                        <span class="material-symbols-outlined overview-search-icon">search</span>
                        <input
                            type="search"
                            class="find-glyph-search-input"
                            id="kerning-editor-search-input"
                            placeholder="Search classes or glyphs in classes"
                            aria-label="Search kerning classes or glyphs in classes"
                            spellcheck="false"
                        >
                    </div>
                    <label class="kerning-editor-managed-toggle" title="Counterpunch automatically assigns kerning groups from writing-script skills and automatic composites">
                        <input type="checkbox" id="kerning-editor-managed-toggle" />
                        <span>Automatic groups</span>
                    </label>
                </div>
                <div class="kerning-editor-toolbar-end">
                    <span class="kerning-editor-status" id="kerning-editor-status"></span>
                    <button type="button" class="dialog-button" id="kerning-editor-cleanup-btn" disabled>Clean up pairs</button>
                    <button type="button" class="dialog-button dialog-button-danger" id="kerning-editor-delete-btn" disabled>Delete</button>
                </div>
            </div>
            <div class="kerning-editor-table-wrap" id="kerning-editor-table-wrap"></div>
        `;

        this.tableWrap = this.content.querySelector(
            '#kerning-editor-table-wrap'
        );
        this.deleteButton = this.content.querySelector(
            '#kerning-editor-delete-btn'
        );
        this.cleanupButton = this.content.querySelector(
            '#kerning-editor-cleanup-btn'
        );
        this.managedCheckbox = this.content.querySelector(
            '#kerning-editor-managed-toggle'
        );
        this.statusMessageEl = this.content.querySelector(
            '#kerning-editor-status'
        );
        this.directionGroupEl = this.content.querySelector(
            '#kerning-editor-direction-group'
        );
        this.groupSideGroupEl = this.content.querySelector(
            '#kerning-editor-side-group'
        );
        this.searchInput = this.content.querySelector(
            '#kerning-editor-search-input'
        );
    }

    private registerEvents(): void {
        const closeBtn = document.getElementById(
            'kerning-editor-modal-close-btn'
        );
        closeBtn?.addEventListener('click', () => this.close());
        this.modal?.addEventListener('click', (event) => {
            if (event.target === this.modal) {
                this.close();
            }
        });

        this.searchInput?.addEventListener('input', () => {
            this.searchQuery = this.searchInput?.value || '';
            this.renderActiveView({ preserveScroll: true });
        });

        this.managedCheckbox?.addEventListener('change', () => {
            void this.handleManagedToggle(
                Boolean(this.managedCheckbox?.checked)
            );
        });

        this.content?.addEventListener('click', (event) => {
            const target = event.target;
            if (!(target instanceof Element)) {
                return;
            }

            const viewBtn = target.closest('.kerning-editor-view-btn');
            if (viewBtn instanceof HTMLElement) {
                const next = viewBtn.dataset.view;
                if (next === 'pairs' || next === 'groups') {
                    this.setView(next);
                }
                return;
            }

            const sideBtn = target.closest('.kerning-editor-side-btn');
            if (sideBtn instanceof HTMLElement) {
                const next = sideBtn.dataset.groupSide;
                if (next === 'first' || next === 'second') {
                    this.setGroupSide(next);
                }
                return;
            }

            const directionBtn = target.closest(
                '.kerning-editor-direction-btn'
            );
            if (directionBtn instanceof HTMLElement) {
                const next = directionBtn.dataset.direction;
                if (next === 'ltr' || next === 'rtl') {
                    this.setDirection(next);
                }
                return;
            }

            if (target.closest('#kerning-editor-cleanup-btn')) {
                this.runPairCleanup();
                return;
            }

            if (target.closest('#kerning-editor-delete-btn')) {
                this.deleteSelectedRow();
                return;
            }

            const groupAction = target.closest('[data-group-action]');
            if (groupAction instanceof HTMLElement) {
                this.handleGroupAction(groupAction);
                return;
            }

            const sortHeader = target.closest('th.kerning-editor-sortable');
            if (sortHeader instanceof HTMLElement) {
                const column = sortHeader.dataset.sortColumn;
                if (column === 'first' || column === 'second') {
                    this.toggleSort(column);
                }
                return;
            }

            const row = target.closest('tr[data-first][data-second]');
            if (row instanceof HTMLElement && !target.closest('input')) {
                this.selectedFirst = row.dataset.first || null;
                this.selectedSecond = row.dataset.second || null;
                this.syncRowSelection();
                this.updateDeleteEnabled();
            }
        });
    }

    private setDirection(direction: KerningDirection): void {
        if (this.direction === direction) {
            return;
        }
        this.applyDirection(direction, { clearSelection: true });
        this.renderActiveView();
        this.updateDeleteEnabled();
    }

    private setView(view: KerningEditorView): void {
        if (this.activeView === view) return;
        this.activeView = view;
        this.syncToolbarControls();
        this.renderActiveView();
    }

    private setGroupSide(side: KerningPairSide): void {
        if (this.activeGroupSide === side) return;
        this.activeGroupSide = side;
        this.syncToolbarControls();
        this.renderActiveView();
    }

    private setStatusMessage(text: string): void {
        if (this.statusMessageEl) {
            this.statusMessageEl.textContent = text;
        }
    }

    private syncToolbarControls(): void {
        const font = window.currentFontModel;
        this.content
            ?.querySelectorAll('.kerning-editor-view-btn')
            .forEach((btn) => {
                btn.classList.toggle(
                    'active',
                    btn instanceof HTMLElement &&
                        btn.dataset.view === this.activeView
                );
            });
        this.content
            ?.querySelectorAll('.kerning-editor-side-btn')
            .forEach((btn) => {
                btn.classList.toggle(
                    'active',
                    btn instanceof HTMLElement &&
                        btn.dataset.groupSide === this.activeGroupSide
                );
            });
        if (this.directionGroupEl) {
            this.directionGroupEl.hidden = this.activeView !== 'pairs';
        }
        if (this.groupSideGroupEl) {
            this.groupSideGroupEl.hidden = this.activeView !== 'groups';
        }
        if (this.deleteButton) {
            this.deleteButton.hidden = this.activeView !== 'pairs';
        }
        if (this.managedCheckbox) {
            this.managedCheckbox.checked = Boolean(
                font?.counterpunchManagesKerningGroups
            );
        }
        if (
            this.cleanupButton &&
            typeof font?.planKerningPairCleanup === 'function'
        ) {
            const plan = font.planKerningPairCleanup();
            const total = plan.promotedCount + plan.removedRedundantCount;
            this.cleanupButton.disabled = total === 0;
            this.cleanupButton.textContent =
                total > 0 ? `Clean up pairs (${total})` : 'Clean up pairs';
            this.cleanupButton.title =
                total > 0
                    ? `Promote ${plan.promotedCount} glyph pair${plan.promotedCount === 1 ? '' : 's'} and remove ${plan.removedRedundantCount} redundant exception${plan.removedRedundantCount === 1 ? '' : 's'}`
                    : 'No pairs to promote or clean up';
        }
    }

    private renderActiveView(
        options: {
            preserveScroll?: boolean;
            scrollSelectedToCenter?: boolean;
        } = {}
    ): void {
        this.syncToolbarControls();
        if (this.activeView === 'groups') {
            this.renderGroupsView(options);
        } else {
            this.renderTable(options);
        }
    }

    private async handleManagedToggle(enabled: boolean): Promise<void> {
        const font = window.currentFontModel;
        if (!font) return;
        try {
            if (!enabled) {
                runBridgeTransaction(
                    window.patchSyncEngine,
                    'Turn off automatic kerning groups',
                    null,
                    {
                        compileChangeSource: 'keyboard-kerning-groups',
                        compileEditType: 'kerning-groups'
                    },
                    () => font.setCounterpunchManagesKerningGroups(false)
                );
                this.setStatusMessage('Automatic kerning groups turned off.');
            } else {
                const preflight = await planAutomaticKerningGroupsForFont(
                    font,
                    {
                        mode: 'fill-missing'
                    }
                );
                if (window.currentFontModel !== font) return;
                runBridgeTransaction(
                    window.patchSyncEngine,
                    'Turn on automatic kerning groups',
                    null,
                    {
                        compileChangeSource: 'keyboard-kerning-groups',
                        compileEditType: 'kerning-groups'
                    },
                    () => {
                        font.applyAutomaticKerningGroups(preflight.skillHints, {
                            mode: 'fill-missing',
                            skipGlyphs: preflight.skipGlyphs,
                            enableManaged: true
                        });
                    }
                );
                const n = preflight.plan.changes.length;
                this.setStatusMessage(
                    n > 0
                        ? `Enabled automatic groups (${n} filled).`
                        : 'Enabled automatic groups.'
                );
            }
        } catch (error) {
            reportRefusedEdit(error);
        }
        window.glyphCanvas?.updatePropertyPanel?.();
        window.glyphOverviewInstance?.updatePropertyPanel?.();
        this.renderActiveView({ preserveScroll: true });
    }

    private runPairCleanup(): void {
        const font = window.currentFontModel;
        if (!font) return;
        try {
            const result = runBridgeTransaction(
                window.patchSyncEngine,
                'Clean up kerning pairs',
                null,
                {
                    compileChangeSource: 'keyboard-kerning-value',
                    compileEditType: 'kerning-value'
                },
                () => font.cleanUpKerningPairs()
            );
            const parts: string[] = [];
            if (result.promotedCount > 0) {
                parts.push(
                    `Promoted ${result.promotedCount} ${result.promotedCount === 1 ? 'pair' : 'pairs'}`
                );
            }
            if (result.removedRedundantCount > 0) {
                parts.push(`removed ${result.removedRedundantCount} redundant`);
            }
            this.setStatusMessage(
                parts.length ? `${parts.join(', ')}.` : 'Nothing to clean up.'
            );
        } catch (error) {
            reportRefusedEdit(error);
        }
        this.renderActiveView({ preserveScroll: true });
    }

    private renderGroupsView(options: { preserveScroll?: boolean } = {}): void {
        if (!this.tableWrap) return;
        const font = window.currentFontModel;
        if (!font) {
            this.tableWrap.innerHTML =
                '<div class="kerning-editor-empty">No font open.</div>';
            return;
        }
        const scrollTop = options.preserveScroll ? this.tableWrap.scrollTop : 0;
        const side = this.activeGroupSide;
        const groupMap =
            side === 'first' ? font.first_kern_groups : font.second_kern_groups;
        const query = this.searchQuery.trim().toLowerCase();
        const managed = font.counterpunchManagesKerningGroups;

        const allEntries = Object.entries(groupMap || {})
            .filter(
                ([, members]) => Array.isArray(members) && members.length > 0
            )
            .map(([name, members]) => ({ name, members: [...members].sort() }))
            .sort((a, b) => compareStrings(a.name, b.name));

        const groupedGlyphs = new Set<string>();
        for (const entry of allEntries) {
            for (const m of entry.members) groupedGlyphs.add(m);
        }

        const filteredEntries = allEntries.filter((entry) => {
            if (!query) return true;
            return (
                entry.name.toLowerCase().includes(query) ||
                entry.members.some((m) => m.toLowerCase().includes(query))
            );
        });

        const ungrouped = (font.glyphs || [])
            .filter(
                (g) =>
                    g?.name &&
                    g.name !== '.notdef' &&
                    g.name !== 'space' &&
                    g.category !== 'Mark' &&
                    !groupedGlyphs.has(g.name) &&
                    (!query || g.name.toLowerCase().includes(query))
            )
            .map((g) => g.name);

        const memberStatuses = managed
            ? inspectGlyphsKerningGroupStatus(
                  font,
                  filteredEntries.flatMap((entry) => entry.members),
                  side
              )
            : null;

        const groupRowsHtml = filteredEntries
            .map((entry) => {
                const mergeOptions = allEntries
                    .filter((other) => other.name !== entry.name)
                    .map(
                        (other) =>
                            `<option value="${escapeHtml(other.name)}">@${escapeHtml(other.name)}</option>`
                    )
                    .join('');
                const chipsHtml = entry.members
                    .map((member) => {
                        const status = memberStatuses?.get(member) ?? null;
                        const autoCls =
                            status?.status === 'auto' ? ' is-auto' : '';
                        return `<span class="kerning-editor-member-chip${autoCls}" title="${escapeHtml(status?.sourceLabel || member)}">
                            <span>${escapeHtml(member)}</span>
                            <button type="button" class="kerning-editor-member-remove" data-group-action="remove-member" data-group-name="${escapeHtml(entry.name)}" data-glyph-name="${escapeHtml(member)}" aria-label="Remove ${escapeHtml(member)}">×</button>
                        </span>`;
                    })
                    .join('');
                return `<div class="kerning-editor-group-row" data-group-row="${escapeHtml(entry.name)}">
                    <div class="kerning-editor-group-header">
                        <div class="kerning-editor-group-title">
                            <strong class="kerning-editor-class-name">@${escapeHtml(entry.name)}</strong>
                            <span class="kerning-editor-group-count">${entry.members.length}</span>
                        </div>
                        <div class="kerning-editor-group-actions">
                            <button type="button" class="kerning-editor-mini-btn" data-group-action="select-members" data-group-name="${escapeHtml(entry.name)}">Select</button>
                            <button type="button" class="kerning-editor-mini-btn" data-group-action="rename-group" data-group-name="${escapeHtml(entry.name)}">Rename</button>
                            ${mergeOptions ? `<select class="kerning-editor-merge-select" data-merge-source="${escapeHtml(entry.name)}" aria-label="Merge @${escapeHtml(entry.name)} into"><option value="">Merge into…</option>${mergeOptions}</select>` : ''}
                            <button type="button" class="kerning-editor-mini-btn is-danger" data-group-action="delete-group" data-group-name="${escapeHtml(entry.name)}">Delete</button>
                        </div>
                    </div>
                    <div class="kerning-editor-group-members">${chipsHtml}</div>
                </div>`;
            })
            .join('');

        const ungroupedChips = ungrouped
            .slice(0, 120)
            .map(
                (name) =>
                    `<span class="kerning-editor-member-chip is-ungrouped">${escapeHtml(name)}</span>`
            )
            .join('');
        const ungroupedSection =
            ungrouped.length > 0
                ? `<div class="kerning-editor-ungrouped">
                    <div class="kerning-editor-group-header">
                        <div class="kerning-editor-group-title">
                            <strong>Ungrouped glyphs</strong>
                            <span class="kerning-editor-group-count">${ungrouped.length}</span>
                        </div>
                        <button type="button" class="kerning-editor-mini-btn" data-group-action="fill-missing">Assign automatic groups</button>
                    </div>
                    <div class="kerning-editor-group-members">${ungroupedChips}${ungrouped.length > 120 ? `<span class="kerning-editor-group-count">+${ungrouped.length - 120} more</span>` : ''}</div>
                </div>`
                : '';

        const emptyHtml =
            filteredEntries.length === 0
                ? `<div class="kerning-editor-empty">${query ? 'No kerning groups match this search.' : `No ${side === 'second' ? 'left (LKG)' : 'right (RKG)'} kerning groups defined.`}</div>`
                : '';

        this.tableWrap.innerHTML = `<div class="kerning-editor-groups-wrap">${groupRowsHtml}${emptyHtml}${ungroupedSection}</div>`;

        // Bind merge selects
        this.tableWrap
            .querySelectorAll<HTMLSelectElement>('.kerning-editor-merge-select')
            .forEach((select) => {
                select.addEventListener('change', () => {
                    const source = select.dataset.mergeSource || '';
                    const target = select.value;
                    if (!source || !target) return;
                    this.mergeGroups(source, target);
                });
            });

        if (options.preserveScroll) {
            this.tableWrap.scrollTop = scrollTop;
        }
    }

    private handleGroupAction(btn: HTMLElement): void {
        const font = window.currentFontModel;
        if (!font) return;
        const action = btn.dataset.groupAction;
        const groupName = btn.dataset.groupName || '';
        const side = this.activeGroupSide;

        if (action === 'select-members' && groupName) {
            const map =
                side === 'first'
                    ? font.first_kern_groups
                    : font.second_kern_groups;
            const members = map?.[groupName] || [];
            if (members.length > 0) {
                this.close();
                window.glyphOverviewInstance?.selectGlyphsByNames?.(members);
                window.focusView?.('view-overview');
            }
            return;
        }

        if (action === 'remove-member' && groupName) {
            const glyphName = btn.dataset.glyphName || '';
            if (!glyphName) return;
            commitKerningGroupMembershipEdit(
                font,
                side,
                [glyphName],
                groupName,
                false,
                () => this.renderActiveView({ preserveScroll: true })
            );
            this.renderActiveView({ preserveScroll: true });
            return;
        }

        if (action === 'rename-group' && groupName) {
            const row = btn.closest('.kerning-editor-group-row');
            const titleEl = row?.querySelector('.kerning-editor-group-title');
            if (!titleEl) return;
            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'kerning-editor-value-input';
            input.style.textAlign = 'left';
            input.style.width = '11rem';
            input.value = groupName;
            input.spellcheck = false;
            let settled = false;
            let renameEscapeBinding: ModalEscapeBinding | null = null;
            const cleanup = () => {
                renameEscapeBinding?.release();
                renameEscapeBinding = null;
            };
            const cancel = () => {
                if (settled) return;
                settled = true;
                cleanup();
                this.renderActiveView({ preserveScroll: true });
            };
            const commit = () => {
                if (settled) return;
                settled = true;
                cleanup();
                const next = input.value.trim().replace(/^@+/, '');
                if (next && next !== groupName) {
                    const res = commitKerningGroupRename(
                        font,
                        side,
                        groupName,
                        next,
                        () => this.renderActiveView({ preserveScroll: true })
                    );
                    if (res.changed) {
                        this.setStatusMessage(
                            `Renamed @${groupName} to @${next}${res.updatedPairCount ? ` (${res.updatedPairCount} pairs updated)` : ''}.`
                        );
                    }
                }
                this.renderActiveView({ preserveScroll: true });
            };
            renameEscapeBinding = bindModalEscape(cancel, {
                isOpen: () => !settled && input.isConnected
            });
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    commit();
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    cancel();
                }
            });
            input.addEventListener('blur', commit);
            titleEl.innerHTML = '';
            titleEl.appendChild(input);
            input.focus();
            input.select();
            return;
        }

        if (action === 'delete-group' && groupName) {
            const map =
                side === 'first'
                    ? font.first_kern_groups
                    : font.second_kern_groups;
            const members = map?.[groupName] ? [...map[groupName]!] : [];
            if (!members.length) return;
            try {
                runBridgeTransaction(
                    window.patchSyncEngine,
                    `Delete kerning group @${groupName}`,
                    null,
                    {
                        compileChangeSource: 'keyboard-kerning-groups',
                        compileEditType: 'kerning-groups'
                    },
                    () => {
                        const nextMap: Record<string, string[]> = {};
                        for (const [k, v] of Object.entries(map || {})) {
                            if (k !== groupName && Array.isArray(v)) {
                                nextMap[k] = [...v];
                            }
                        }
                        if (side === 'first') font.first_kern_groups = nextMap;
                        else font.second_kern_groups = nextMap;
                        const classKey = `@${groupName}`;
                        for (const station of font.stations || []) {
                            for (const isRTL of [false, true]) {
                                const container = isRTL
                                    ? station.kerning_rtl
                                    : station.kerning;
                                const matchFirst =
                                    kerningGroupListSide('first', isRTL) ===
                                    side;
                                const toDelete: Array<[string, string]> = [];
                                forEachKerningPair(
                                    container as KerningContainer | undefined,
                                    (f, s) => {
                                        if (
                                            (matchFirst && f === classKey) ||
                                            (!matchFirst && s === classKey)
                                        ) {
                                            toDelete.push([f, s]);
                                        }
                                    }
                                );
                                for (const [f, s] of toDelete) {
                                    setKerningPairValueOnStation(
                                        station,
                                        f,
                                        s,
                                        null,
                                        isRTL
                                    );
                                }
                            }
                        }
                    }
                );
                this.setStatusMessage(`Deleted @${groupName}.`);
            } catch (error) {
                reportRefusedEdit(error);
            }
            this.renderActiveView({ preserveScroll: true });
            return;
        }

        if (action === 'fill-missing') {
            void planAutomaticKerningGroupsForFont(font, {
                mode: 'fill-missing'
            }).then((preflight) => {
                if (window.currentFontModel !== font) return;
                try {
                    runBridgeTransaction(
                        window.patchSyncEngine,
                        'Assign automatic kerning groups',
                        null,
                        {
                            compileChangeSource: 'keyboard-kerning-groups',
                            compileEditType: 'kerning-groups'
                        },
                        () => {
                            font.applyAutomaticKerningGroups(
                                preflight.skillHints,
                                {
                                    mode: 'fill-missing',
                                    skipGlyphs: preflight.skipGlyphs
                                }
                            );
                        }
                    );
                    this.setStatusMessage(
                        `Assigned ${preflight.plan.changes.length} automatic group ${preflight.plan.changes.length === 1 ? 'membership' : 'memberships'}.`
                    );
                } catch (error) {
                    reportRefusedEdit(error);
                }
                this.renderActiveView({ preserveScroll: true });
            });
        }
    }

    private mergeGroups(sourceName: string, targetName: string): void {
        const font = window.currentFontModel;
        if (!font) return;
        const side = this.activeGroupSide;
        try {
            const res = runBridgeTransaction(
                window.patchSyncEngine,
                `Merge @${sourceName} into @${targetName}`,
                null,
                {
                    compileChangeSource: 'keyboard-kerning-groups',
                    compileEditType: 'kerning-groups'
                },
                () => font.mergeKerningGroups(side, sourceName, targetName)
            );
            if (res.changed) {
                this.setStatusMessage(
                    `Merged @${sourceName} into @${targetName} (${res.movedMemberCount} glyphs, ${res.migratedPairCount} pairs migrated).`
                );
            }
        } catch (error) {
            reportRefusedEdit(error);
        }
        this.renderActiveView({ preserveScroll: true });
    }

    private applyDirection(
        direction: KerningDirection,
        options: { clearSelection: boolean }
    ): void {
        this.direction = direction;
        if (options.clearSelection) {
            this.selectedFirst = null;
            this.selectedSecond = null;
        }
        this.content
            ?.querySelectorAll('.kerning-editor-direction-btn')
            .forEach((button) => {
                button.classList.toggle(
                    'active',
                    button instanceof HTMLElement &&
                        button.dataset.direction === direction
                );
            });
    }

    private toggleSort(column: SortColumn): void {
        if (this.sortColumn === column) {
            this.sortDirection = this.sortDirection === 'asc' ? 'desc' : 'asc';
        } else {
            this.sortColumn = column;
            this.sortDirection = 'asc';
        }
        this.renderTable({ preserveScroll: true });
    }

    private getStations(): Station[] {
        const font = window.currentFontModel;
        if (!font?.stations) {
            return [];
        }
        return [...font.stations];
    }

    private hasSelectedPair(rows: KerningPairRow[]): boolean {
        return (
            this.selectedFirst !== null &&
            this.selectedSecond !== null &&
            rows.some((row) =>
                isSamePair(
                    this.selectedFirst,
                    this.selectedSecond,
                    row.first,
                    row.second
                )
            )
        );
    }

    private getStationKerning(station: Station): KerningContainer | undefined {
        return (
            this.direction === 'rtl' ? station.kerning_rtl : station.kerning
        ) as KerningContainer | undefined;
    }

    private runKerningTransaction(label: string, fn: () => void): void {
        runBridgeTransaction(
            window.patchSyncEngine,
            label,
            null,
            {
                compileChangeSource: 'keyboard-kerning-value',
                compileEditType: 'kerning-value'
            },
            fn
        );
    }

    private collectRows(stations: Station[]): KerningPairRow[] {
        const byPair = new Map<string, KerningPairRow>();

        for (const station of stations) {
            forEachKerningPair(
                this.getStationKerning(station),
                (first, second) => {
                    const key = `${first}\u0000${second}`;
                    if (!byPair.has(key)) {
                        byPair.set(key, {
                            first,
                            second,
                            values: stations.map(() => null)
                        });
                    }
                }
            );
        }

        for (const row of byPair.values()) {
            stations.forEach((station, stationIndex) => {
                row.values[stationIndex] = getKerningPairValue(
                    this.getStationKerning(station),
                    row.first,
                    row.second
                );
            });
        }

        const rows = [...byPair.values()].filter((row) =>
            this.rowMatchesSearch(row.first, row.second)
        );
        const directionFactor = this.sortDirection === 'asc' ? 1 : -1;
        rows.sort((left, right) => {
            const primary =
                this.sortColumn === 'first'
                    ? compareStrings(left.first, right.first)
                    : compareStrings(left.second, right.second);
            if (primary !== 0) {
                return primary * directionFactor;
            }
            const secondary =
                this.sortColumn === 'first'
                    ? compareStrings(left.second, right.second)
                    : compareStrings(left.first, right.first);
            return secondary * directionFactor;
        });
        return rows;
    }

    private rowMatchesSearch(first: string, second: string): boolean {
        const query = this.searchQuery.trim();
        if (!query) {
            return true;
        }
        const font = window.currentFontModel;
        const isRTL = this.direction === 'rtl';
        const firstGroups =
            kerningGroupListSide('first', isRTL) === 'first'
                ? font?.first_kern_groups
                : font?.second_kern_groups;
        const secondGroups =
            kerningGroupListSide('second', isRTL) === 'first'
                ? font?.first_kern_groups
                : font?.second_kern_groups;
        return (
            this.sideMatchesSearch(first, query, firstGroups) ||
            this.sideMatchesSearch(second, query, secondGroups)
        );
    }

    private sideMatchesSearch(
        sideKey: string,
        query: string,
        groups: Record<string, string[]> | undefined
    ): boolean {
        if (sideKey.includes(query)) {
            return true;
        }

        if (!sideKey.startsWith('@') || !groups) {
            return false;
        }

        const groupName = sideKey.slice(1);
        if (groupName.includes(query)) {
            return true;
        }

        const members = groups[groupName];
        if (!Array.isArray(members)) {
            return false;
        }

        return members.some((member) => String(member).includes(query));
    }

    private sortIndicator(column: SortColumn): string {
        if (this.sortColumn !== column) {
            return '';
        }
        return this.sortDirection === 'asc' ? ' ▲' : ' ▼';
    }

    private renderTable(
        options: {
            preserveScroll?: boolean;
            scrollSelectedToCenter?: boolean;
        } = {}
    ): void {
        if (!this.tableWrap) {
            return;
        }

        const scrollTop = options.preserveScroll ? this.tableWrap.scrollTop : 0;
        const scrollLeft = options.preserveScroll
            ? this.tableWrap.scrollLeft
            : 0;

        const stations = this.getStations();
        const rows = this.collectRows(stations);
        let hasSelectedRow = this.hasSelectedPair(rows);

        if (
            options.scrollSelectedToCenter &&
            this.selectedFirst !== null &&
            this.selectedSecond !== null &&
            !hasSelectedRow
        ) {
            // Property-panel pair is not defined in this direction's table.
            this.selectedFirst = null;
            this.selectedSecond = null;
            hasSelectedRow = false;
        }

        this.arrowInputs = [];

        if (stations.length === 0) {
            this.tableWrap.innerHTML =
                '<div class="kerning-editor-empty">No stations in this font.</div>';
            this.updateDeleteEnabled(false);
            return;
        }

        if (rows.length === 0) {
            const emptyMessage = this.searchQuery.trim()
                ? 'No kerning pairs match this search.'
                : `No ${this.direction.toUpperCase()} kerning pairs defined.`;
            this.tableWrap.innerHTML = `<div class="kerning-editor-empty">${emptyMessage}</div>`;
            this.updateDeleteEnabled(false);
            return;
        }

        const stationHeaders = stations
            .map(
                (station) =>
                    `<th class="kerning-editor-value-col" title="${escapeHtml(station.id)}">${escapeHtml(getStationDisplayLabel(station))}</th>`
            )
            .join('');

        const body = rows
            .map((row) => {
                const selectedClass = isSamePair(
                    this.selectedFirst,
                    this.selectedSecond,
                    row.first,
                    row.second
                )
                    ? ' selected'
                    : '';
                const valueCells = row.values
                    .map((value, stationIndex) => {
                        const display =
                            value === null || value === undefined
                                ? ''
                                : String(value);
                        return `<td class="kerning-editor-value-col"><input type="text" class="kerning-editor-value-input" inputmode="numeric" data-station-index="${stationIndex}" data-first="${escapeHtml(row.first)}" data-second="${escapeHtml(row.second)}" value="${escapeHtml(display)}" spellcheck="false"></td>`;
                    })
                    .join('');
                return `<tr class="${selectedClass.trim()}" data-first="${escapeHtml(row.first)}" data-second="${escapeHtml(row.second)}"><td class="kerning-editor-pair-col">${formatPairSideHtml(row.first)}</td><td class="kerning-editor-pair-col">${formatPairSideHtml(row.second)}</td>${valueCells}</tr>`;
            })
            .join('');

        this.tableWrap.innerHTML = `
            <table class="kerning-editor-table">
                <thead>
                    <tr>
                        <th class="kerning-editor-pair-col kerning-editor-sortable" data-sort-column="first">First${this.sortIndicator('first')}</th>
                        <th class="kerning-editor-pair-col kerning-editor-sortable" data-sort-column="second">Second${this.sortIndicator('second')}</th>
                        ${stationHeaders}
                    </tr>
                </thead>
                <tbody>${body}</tbody>
            </table>
        `;

        this.bindValueInputs();
        this.updateDeleteEnabled(hasSelectedRow);

        if (options.preserveScroll) {
            this.tableWrap.scrollTop = scrollTop;
            this.tableWrap.scrollLeft = scrollLeft;
        } else if (options.scrollSelectedToCenter && hasSelectedRow) {
            this.scrollSelectedRowToCenter();
        }
    }

    private scrollSelectedRowToCenter(): void {
        const wrap = this.tableWrap;
        if (!wrap) {
            return;
        }
        const row = wrap.querySelector('tr.selected');
        if (!(row instanceof HTMLElement)) {
            return;
        }

        // Jump (no animation): place the row in the vertical middle of the wrap.
        requestAnimationFrame(() => {
            const wrapRect = wrap.getBoundingClientRect();
            const rowRect = row.getBoundingClientRect();
            const delta =
                rowRect.top -
                wrapRect.top -
                (wrap.clientHeight - rowRect.height) / 2;
            wrap.scrollTop += delta;
        });
    }

    private bindValueInputs(): void {
        if (!this.tableWrap) {
            return;
        }

        const inputs = this.tableWrap.querySelectorAll(
            '.kerning-editor-value-input'
        );
        inputs.forEach((element) => {
            if (!(element instanceof HTMLInputElement)) {
                return;
            }

            element.addEventListener('focus', () => {
                this.selectedFirst = element.dataset.first || null;
                this.selectedSecond = element.dataset.second || null;
                this.syncRowSelection();
                this.updateDeleteEnabled();
            });

            element.addEventListener('change', () => {
                if (element.dataset.skipNextCommit === 'true') {
                    delete element.dataset.skipNextCommit;
                    return;
                }
                void trackPendingCommit(this.commitCellValue(element));
            });
            element.addEventListener('keydown', (event) => {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    element.dataset.skipNextCommit = 'true';
                    void trackPendingCommit(this.commitCellValue(element)).then(
                        () => {
                            element.blur();
                            delete element.dataset.skipNextCommit;
                        }
                    );
                }
            });

            const stationIndex = Number(element.dataset.stationIndex);
            const first = element.dataset.first || '';
            const second = element.dataset.second || '';

            this.arrowInputs.push(
                new ArrowAdjustableTextInput({
                    input: element,
                    getValue: () => {
                        const trimmed = element.value.trim();
                        if (
                            trimmed !== '' &&
                            Number.isFinite(Number(trimmed))
                        ) {
                            return Number(trimmed);
                        }
                        const station = this.getStations()[stationIndex];
                        return station
                            ? (getKerningPairValue(
                                  this.getStationKerning(station),
                                  first,
                                  second
                              ) ?? 0)
                            : 0;
                    },
                    applyValue: async (nextValue) => {
                        element.dataset.skipNextCommit = 'true';
                        element.value = String(nextValue);
                        await trackPendingCommit(
                            this.commitCellValue(element, nextValue)
                        );
                    },
                    findReplacementInput: () => {
                        const inputs = this.tableWrap?.querySelectorAll(
                            `.kerning-editor-value-input[data-station-index="${stationIndex}"]`
                        );
                        if (!inputs) {
                            return null;
                        }
                        for (const candidate of inputs) {
                            if (
                                candidate instanceof HTMLInputElement &&
                                candidate.dataset.first === first &&
                                candidate.dataset.second === second
                            ) {
                                return candidate;
                            }
                        }
                        return null;
                    },
                    burstScope: () =>
                        [this.direction, stationIndex, first, second].join(',')
                })
            );
        });
    }

    private syncRowSelection(): void {
        this.tableWrap
            ?.querySelectorAll('tr[data-first][data-second]')
            .forEach((row) => {
                if (!(row instanceof HTMLElement)) {
                    return;
                }
                row.classList.toggle(
                    'selected',
                    isSamePair(
                        this.selectedFirst,
                        this.selectedSecond,
                        row.dataset.first || '',
                        row.dataset.second || ''
                    )
                );
            });
    }

    private updateDeleteEnabled(forceEnabled?: boolean): void {
        if (!this.deleteButton) {
            return;
        }
        if (typeof forceEnabled === 'boolean') {
            this.deleteButton.disabled = !forceEnabled;
            return;
        }
        this.deleteButton.disabled = !this.hasVisibleSelectedRow();
    }

    private hasVisibleSelectedRow(): boolean {
        if (this.selectedFirst === null || this.selectedSecond === null) {
            return false;
        }
        return !!this.tableWrap?.querySelector(
            'tr.selected[data-first][data-second]'
        );
    }

    private async ensureSparseKerningBlockersHydrated(
        stations: Station[],
        first: string,
        second: string,
        isRTL: boolean
    ): Promise<Station[] | null> {
        const expectedFont = window.fontManager?.currentFont;
        const expectedBridge = window.patchSyncEngine;
        const blockerSet = new Set<string>();
        for (const station of stations) {
            const blockers =
                expectedBridge?.listSparseKerningWriteBlockers?.(
                    station.id || '',
                    first,
                    second,
                    isRTL
                ) ?? [];
            for (const b of blockers) blockerSet.add(b);
        }
        if (blockerSet.size === 0) return stations;
        const stationIds = stations.map((s) => s.id);
        const blockers = Array.from(blockerSet);
        if (
            typeof window.fontManager?.ensureSparseHydration === 'function' &&
            !window.fontManager?.isLocalSparseFont?.()
        ) {
            await window.fontManager.ensureSparseHydration({
                glyphNames: blockers,
                purpose: 'ui'
            });
        } else if (
            typeof window.fontManager?.ensureLocalGlyphsHydrated === 'function'
        ) {
            await window.fontManager.ensureLocalGlyphsHydrated(blockers);
        }
        if (
            window.fontManager?.currentFont !== expectedFont ||
            window.patchSyncEngine !== expectedBridge
        ) {
            return null;
        }
        const liveStations = this.getStations();
        const reResolved: Station[] = [];
        for (const id of stationIds) {
            const match = liveStations.find((s) => s.id === id);
            if (!match) return null;
            reResolved.push(match);
        }
        return reResolved;
    }

    private async commitCellValue(
        input: HTMLInputElement,
        forcedValue?: number | null
    ): Promise<void> {
        const stations = this.getStations();
        const stationIndex = Number(input.dataset.stationIndex);
        const station = stations[stationIndex];
        const first = input.dataset.first || '';
        const second = input.dataset.second || '';
        if (!station || !first || !second) {
            delete input.dataset.skipNextCommit;
            return;
        }

        let nextValue: number | null;
        if (forcedValue !== undefined) {
            nextValue = forcedValue;
        } else {
            const trimmed = input.value.trim();
            if (trimmed === '') {
                nextValue = null;
            } else {
                const parsed = Number(trimmed);
                if (!Number.isFinite(parsed)) {
                    this.renderTable({ preserveScroll: true });
                    return;
                }
                nextValue = parsed;
            }
        }

        const isRTL = this.direction === 'rtl';
        const currentValue = getKerningPairValue(
            this.getStationKerning(station),
            first,
            second
        );
        if (currentValue === nextValue) {
            delete input.dataset.skipNextCommit;
            input.value = nextValue === null ? '' : String(nextValue);
            return;
        }

        const hydrated = await this.ensureSparseKerningBlockersHydrated(
            [station],
            first,
            second,
            isRTL
        );
        if (!hydrated || hydrated.length === 0) {
            delete input.dataset.skipNextCommit;
            return;
        }
        const liveStation = hydrated[0];

        try {
            this.runKerningTransaction('Edit kerning pair', () =>
                setKerningPairValueOnStation(
                    liveStation,
                    first,
                    second,
                    nextValue,
                    isRTL
                )
            );
            this.selectedFirst = first;
            this.selectedSecond = second;
        } catch (error) {
            delete input.dataset.skipNextCommit;
            reportRefusedEdit(error);
        }

        this.renderTable({ preserveScroll: true });
    }

    private async deleteSelectedRow(): Promise<void> {
        if (
            this.selectedFirst === null ||
            this.selectedSecond === null ||
            !this.hasVisibleSelectedRow()
        ) {
            return;
        }

        const first = this.selectedFirst;
        const second = this.selectedSecond;
        const stations = this.getStations();
        if (stations.length === 0) return;

        const isRTL = this.direction === 'rtl';
        const liveStations = await this.ensureSparseKerningBlockersHydrated(
            stations,
            first,
            second,
            isRTL
        );
        if (!liveStations || liveStations.length === 0) return;

        try {
            this.runKerningTransaction('Delete kerning pair', () => {
                for (const station of liveStations) {
                    setKerningPairValueOnStation(
                        station,
                        first,
                        second,
                        null,
                        isRTL
                    );
                }
            });
        } catch (error) {
            reportRefusedEdit(error);
        }

        this.renderTable({ preserveScroll: true });
    }
}

window.kerningEditorDialog = new KerningEditorDialog();
