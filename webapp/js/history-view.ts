import type { CollaborationLogItem } from './patch-sync-engine';
import {
    deriveOriginatingDrawingFromPaths,
    formatHistoryOriginLabel,
    getUndoReachabilityForContext
} from './change-log';
import { getUndoRedoContext } from './undo-redo-context';
import { EDIT_BURST_EVENT, type EditBurstEventDetail } from './edit-burst';
import { Logger } from './logger';
import { onDocumentBroken } from './yjs-update-integrity';
import tippy, { type Instance as TippyInstance } from 'tippy.js';
import { getTheme } from './tippy-utils';
import { escapeHtml } from './ui/escape-html';
import {
    isHistoryUnreachableEnabled,
    setHistoryUnreachableEnabled
} from './window-ui-state';

const console = new Logger('HistoryView');

type HistoryScope =
    'layer' | 'glyph' | 'font' | 'feature' | 'overview' | 'automation';

type GlyphSelectedListener = (
    index: number,
    previousIndex: number,
    fromKeyboard?: boolean
) => void;

type TextRunSelectionEmitter = {
    on(eventName: 'glyphselected', listener: GlyphSelectedListener): void;
};

type HistoryUndoContext = {
    scope: HistoryScope;
    glyphName: string | null;
    layerId: string | null;
    historyTargetKey: string | null;
};

type HistoryDisplayItem = CollaborationLogItem & {
    historyItemIds: string[];
};

type HistoryListNode =
    | { kind: 'item'; item: HistoryDisplayItem; reachable: boolean }
    | { kind: 'hidden-run'; count: number; firstHiddenIndex: number };

class HistoryViewController {
    private initialized = false;
    private rootEl: HTMLElement | null = null;
    private listEl: HTMLElement | null = null;
    private showUnreachableToggle: HTMLButtonElement | null = null;
    private unsubscribeBridge: (() => void) | null = null;
    private attachedTextRunEditor: TextRunSelectionEmitter | null = null;
    private metadataTooltips: TippyInstance[] = [];
    private pendingRenderHandle: number | null = null;
    private dirtyWhileHidden = false;
    private collaborationItems: CollaborationLogItem[] = [];
    private showUnreachable = false;
    private revealHiddenRunIndex: number | null = null;
    /**
     * Development aid: where each edit burst stands. A burst has a pen while
     * its ticks go out and a check once it is final and sent to the room.
     */
    private burstPhases = new Map<string, 'active' | 'finalized'>();
    /** Bursts that have ticked but not committed yet: no history row exists. */
    private pendingBursts = new Set<string>();

    constructor() {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => this.init(), {
                once: true
            });
            return;
        }
        this.init();
    }

    private init(): void {
        if (this.initialized) {
            return;
        }

        const rootEl = document.getElementById('history-view-content');
        if (!rootEl) {
            console.warn('History view container not found');
            return;
        }

        this.initialized = true;
        this.rootEl = rootEl;
        this.showUnreachable = isHistoryUnreachableEnabled();
        window.getHistoryUndoContext = () => this.getUndoContext();
        this.bindTitleBarToggle();
        this.renderShell();
        this.bindWindowEvents();
        this.connectToBridge();
        this.attachTextRunListener();
        this.scheduleRender();
        this.render();
    }

    private bindTitleBarToggle(): void {
        const toggle = document.getElementById(
            'history-show-unreachable-toggle'
        ) as HTMLButtonElement | null;
        this.showUnreachableToggle = toggle;
        if (!toggle) {
            return;
        }
        this.syncToggleButton();
        toggle.addEventListener('click', () => {
            this.setShowUnreachable(!this.showUnreachable);
        });
    }

    private setShowUnreachable(value: boolean): void {
        this.showUnreachable = value;
        setHistoryUnreachableEnabled(value);
        this.syncToggleButton();
        // Toggle must refresh immediately (tests + UX); cancel any pending rAF.
        if (this.pendingRenderHandle !== null) {
            cancelAnimationFrame(this.pendingRenderHandle);
            this.pendingRenderHandle = null;
        }
        this.render();
    }

    private syncToggleButton(): void {
        const toggle = this.showUnreachableToggle;
        if (!toggle) {
            return;
        }
        const icon = toggle.querySelector('.material-symbols-outlined');
        if (icon) {
            icon.textContent = this.showUnreachable
                ? 'visibility'
                : 'visibility_off';
        }
        toggle.classList.toggle('active', this.showUnreachable);
        const label = this.showUnreachable
            ? 'Hide edits outside this undo surface'
            : 'Show edits outside this undo surface';
        toggle.title = label;
        toggle.setAttribute('aria-label', label);
        toggle.setAttribute(
            'aria-pressed',
            this.showUnreachable ? 'true' : 'false'
        );
    }

    private renderShell(): void {
        if (!this.rootEl) {
            return;
        }

        this.rootEl.innerHTML = `
            <div class="history-panel history-panel-flat">
                <div class="history-change-list" data-role="history-list"></div>
            </div>
        `;

        this.listEl = this.rootEl.querySelector('[data-role="history-list"]');
    }

    private onEditBurst = (event: Event): void => {
        if (!(window.isDevelopment?.() ?? false)) {
            return;
        }
        const detail = (event as CustomEvent<EditBurstEventDetail>).detail;
        if (!detail?.burstId) {
            return;
        }

        if (detail.phase === 'finalized') {
            const hadPending = this.pendingBursts.delete(detail.burstId);
            if (detail.historyItemId) {
                this.rememberBurstPhase(detail.historyItemId, 'finalized');
            }
            if (hadPending || !this.paintBurstIndicator(detail)) {
                this.scheduleRender();
            }
            return;
        }

        if (!detail.historyItemId) {
            // The gesture has not committed: a provisional row stands in.
            const isNew = !this.pendingBursts.has(detail.burstId);
            this.pendingBursts.add(detail.burstId);
            if (isNew) {
                this.scheduleRender();
            } else {
                this.flashBurstIndicator(
                    this.listEl?.querySelector(
                        `[data-burst-id="${detail.burstId}"] .history-burst-indicator`
                    ) ?? null
                );
            }
            return;
        }

        this.rememberBurstPhase(detail.historyItemId, 'active');
        if (!this.paintBurstIndicator(detail)) {
            // The row appears with the commit; it renders flashing.
            this.scheduleRender();
        }
    };

    private rememberBurstPhase(
        historyItemId: string,
        phase: 'active' | 'finalized'
    ): void {
        this.burstPhases.delete(historyItemId);
        this.burstPhases.set(historyItemId, phase);
        while (this.burstPhases.size > 200) {
            const oldest = this.burstPhases.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            this.burstPhases.delete(oldest);
        }
    }

    /** Update the indicator of an existing row in place; false when there is none. */
    private paintBurstIndicator(detail: EditBurstEventDetail): boolean {
        const historyItemId = detail.historyItemId;
        if (!historyItemId || !this.listEl) {
            return false;
        }
        const row = Array.from(
            this.listEl.querySelectorAll<HTMLElement>('[data-history-item-ids]')
        ).find((candidate) =>
            (candidate.dataset.historyItemIds ?? '')
                .split(' ')
                .includes(historyItemId)
        );
        const icon = row?.querySelector<HTMLElement>(
            '.history-burst-indicator'
        );
        if (!icon) {
            return false;
        }
        this.applyBurstIndicatorState(icon, detail.phase === 'finalized');
        if (detail.phase === 'tick') {
            this.flashBurstIndicator(icon);
        }
        return true;
    }

    private burstIndicatorMeta(finalized: boolean): {
        icon: string;
        state: 'finalized' | 'active';
        label: string;
    } {
        return finalized
            ? {
                  icon: 'check',
                  state: 'finalized',
                  label: 'Final; a cloud font has sent it'
              }
            : {
                  icon: 'edit',
                  state: 'active',
                  label: 'Still being edited; the cloud gets it when you pause'
              };
    }

    private renderBurstIndicatorHtml(
        finalized: boolean,
        ariaLabel?: string
    ): string {
        const meta = this.burstIndicatorMeta(finalized);
        return `<span class="history-burst-indicator material-symbols-outlined${finalized ? '' : ' is-flashing'}" data-burst-state="${meta.state}" title="${meta.label}" aria-label="${ariaLabel ?? meta.label}">${meta.icon}</span>`;
    }

    private applyBurstIndicatorState(
        icon: HTMLElement,
        finalized: boolean
    ): void {
        const meta = this.burstIndicatorMeta(finalized);
        icon.textContent = meta.icon;
        icon.dataset.burstState = meta.state;
        if (finalized) {
            icon.classList.remove('is-flashing');
            this.burstFlashAnimations.get(icon)?.cancel();
        }
        icon.title = meta.label;
        icon.setAttribute('aria-label', meta.label);
    }

    /** A short pulse that restarts at every tick. */
    private flashBurstIndicator(icon: HTMLElement | null): void {
        if (!icon) {
            return;
        }
        icon.classList.add('is-flashing');
        if (typeof icon.animate !== 'function') {
            return;
        }
        // Restart with the Web Animations API. Toggling the class back on
        // would need a forced layout per tick, which stalls drags.
        this.burstFlashAnimations.get(icon)?.cancel();
        this.burstFlashAnimations.set(
            icon,
            icon.animate(
                [
                    { color: 'var(--accent-orange)', transform: 'scale(1.35)' },
                    { color: 'var(--text-faint)', transform: 'scale(1)' }
                ],
                { duration: 400, easing: 'ease-out' }
            )
        );
    }

    private readonly burstFlashAnimations = new WeakMap<
        HTMLElement,
        Animation
    >();

    private burstIndicatorHtml(item: HistoryDisplayItem): string {
        if (!(window.isDevelopment?.() ?? false)) return '';
        let phase: 'active' | 'finalized' | null = null;
        for (const historyItemId of item.historyItemIds) {
            phase = this.burstPhases.get(historyItemId) ?? phase;
        }
        return phase
            ? this.renderBurstIndicatorHtml(phase === 'finalized')
            : '';
    }

    private createPendingBurstRow(burstId: string): HTMLElement {
        const row = document.createElement('div');
        row.className =
            'history-entry history-entry-flat history-entry-pending';
        row.dataset.burstId = burstId;
        row.innerHTML = `<div class="history-entry-main"><div class="history-entry-title-row"><div class="history-entry-summary">Editing…</div><div class="history-entry-trailing">${this.renderBurstIndicatorHtml(false, 'Still being edited')}</div></div></div>`;
        return row;
    }

    private bindWindowEvents(): void {
        window.addEventListener(EDIT_BURST_EVENT, this.onEditBurst);

        window.addEventListener('fontModelReady', () => {
            this.connectToBridge();
            this.attachTextRunListener();
            this.scheduleRender();
        });

        for (const eventName of [
            'glyphStackChanged',
            'glyphChanged',
            'editorModeChanged',
            'featureHistoryContextChanged',
            'viewFocused'
        ]) {
            window.addEventListener(eventName, () => this.scheduleRender());
        }
        // An edit may have waited for a packet of that document.
        onDocumentBroken(() => this.scheduleRender());
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden && this.dirtyWhileHidden) {
                this.scheduleRender();
            }
        });
    }

    private connectToBridge(): void {
        const bridge = window.patchSyncEngine;
        this.unsubscribeBridge?.();
        this.unsubscribeBridge = null;

        if (!bridge) {
            this.collaborationItems = [];
            this.render();
            return;
        }

        this.unsubscribeBridge = bridge.onCollaborationLogUpdate((items) => {
            this.collaborationItems = items;
            this.scheduleRender();
        });
    }

    private scheduleRender(): void {
        if (this.pendingRenderHandle !== null) {
            return;
        }
        this.pendingRenderHandle = requestAnimationFrame(() => {
            this.pendingRenderHandle = null;
            this.render();
        });
    }

    private attachTextRunListener(): void {
        const textRunEditor = window.glyphCanvas
            ?.textRunEditor as TextRunSelectionEmitter | null;
        if (!textRunEditor || this.attachedTextRunEditor === textRunEditor) {
            return;
        }

        this.attachedTextRunEditor = textRunEditor;
        textRunEditor.on('glyphselected', () => this.scheduleRender());
    }

    private render(): void {
        if (!this.initialized || !this.listEl) {
            return;
        }

        this.destroyMetadataTooltips();

        if (
            document.hidden ||
            (this.rootEl &&
                (this.rootEl.classList.contains('hidden') ||
                    this.rootEl.classList.contains('collapsed-width') ||
                    this.rootEl.style.display === 'none'))
        ) {
            this.dirtyWhileHidden = true;
            return;
        }
        this.dirtyWhileHidden = false;

        if (!window.patchSyncEngine) {
            this.listEl.innerHTML =
                '<div class="history-empty-state">Waiting for font data...</div>';
            return;
        }

        if (!this.collaborationItems.length) {
            this.listEl.innerHTML =
                '<div class="history-empty-state">No collaboration messages yet</div>';
            return;
        }

        const groupedItems = new Map<string, HistoryDisplayItem>();
        for (const item of this.collaborationItems) {
            const groupKey =
                item.promptGroupId || item.historyItemId || item.id;
            const existing = groupedItems.get(groupKey);
            if (!existing) {
                groupedItems.set(groupKey, {
                    ...item,
                    historyItemIds: [item.historyItemId],
                    groupedMessageCount: 1
                });
                continue;
            }

            groupedItems.set(groupKey, {
                ...item,
                historyItemIds: [
                    ...new Set([...existing.historyItemIds, item.historyItemId])
                ],
                changedGlyphNames: [
                    ...new Set([
                        ...existing.changedGlyphNames,
                        ...item.changedGlyphNames
                    ])
                ],
                changedLayerIds: [
                    ...new Set([
                        ...existing.changedLayerIds,
                        ...item.changedLayerIds
                    ])
                ],
                changes: [...existing.changes, ...item.changes],
                derivedForwardChanges: [
                    ...existing.derivedForwardChanges,
                    ...item.derivedForwardChanges
                ],
                groupedMessageCount: (existing.groupedMessageCount ?? 1) + 1
            });
        }

        const displayItems = [...groupedItems.values()].sort(
            (left, right) => left.timestamp - right.timestamp
        );
        const undoContext = getUndoRedoContext();
        const changeLog = window.patchSyncEngine.getChangeLog?.() ?? [];
        const { reachableHistoryItemIds } = getUndoReachabilityForContext(
            changeLog,
            {
                glyphName: undoContext.undoGlyphName,
                layerId: undoContext.undoDrawingId,
                historyTargetKey: undoContext.historyTargetKey,
                surface: undoContext.surface,
                isAwaited: window.patchSyncEngine.awaitsHistoryItem
            }
        );

        const newestFirst = [...displayItems].reverse();
        const listNodes = this.buildListNodes(
            newestFirst,
            reachableHistoryItemIds
        );
        const fragment = document.createDocumentFragment();
        let revealElement: HTMLElement | null = null;

        if (window.isDevelopment?.() ?? false) {
            for (const burstId of [...this.pendingBursts].reverse()) {
                fragment.appendChild(this.createPendingBurstRow(burstId));
            }
        }

        for (const node of listNodes) {
            if (node.kind === 'hidden-run') {
                const marker = this.createHiddenRunMarker(
                    node.count,
                    node.firstHiddenIndex
                );
                fragment.appendChild(marker);
                continue;
            }

            const row = this.createHistoryRow(node.item, node.reachable);
            if (
                this.revealHiddenRunIndex !== null &&
                !node.reachable &&
                newestFirst.indexOf(node.item) === this.revealHiddenRunIndex
            ) {
                revealElement = row;
            }
            fragment.appendChild(row);
        }

        this.listEl.innerHTML = '';
        this.listEl.appendChild(fragment);

        if (revealElement) {
            revealElement.scrollIntoView?.({ block: 'nearest' });
            this.revealHiddenRunIndex = null;
        }
    }

    private buildListNodes(
        newestFirst: HistoryDisplayItem[],
        reachableHistoryItemIds: Set<string>
    ): HistoryListNode[] {
        const nodes: HistoryListNode[] = [];
        let hiddenRun = 0;
        let hiddenRunStart = -1;

        const flushHidden = () => {
            if (hiddenRun <= 0) {
                return;
            }
            nodes.push({
                kind: 'hidden-run',
                count: hiddenRun,
                firstHiddenIndex: hiddenRunStart
            });
            hiddenRun = 0;
            hiddenRunStart = -1;
        };

        for (let index = 0; index < newestFirst.length; index++) {
            const item = newestFirst[index];
            const reachable = this.isHistoryItemInUndoRedoStack(
                item,
                reachableHistoryItemIds
            );
            if (reachable || this.showUnreachable) {
                flushHidden();
                nodes.push({ kind: 'item', item, reachable });
                continue;
            }
            if (hiddenRun === 0) {
                hiddenRunStart = index;
            }
            hiddenRun += 1;
        }
        flushHidden();
        return nodes;
    }

    /**
     * Bright = on this surface’s undo/redo stack (active or undone).
     * Undo/redo collaboration rows key off targetHistoryItemId.
     */
    private isHistoryItemInUndoRedoStack(
        item: HistoryDisplayItem,
        reachableHistoryItemIds: Set<string>
    ): boolean {
        if (
            item.historyItemIds.some((historyItemId) =>
                reachableHistoryItemIds.has(historyItemId)
            )
        ) {
            return true;
        }
        if (
            item.targetHistoryItemId &&
            reachableHistoryItemIds.has(item.targetHistoryItemId)
        ) {
            return true;
        }
        return false;
    }

    private createHiddenRunMarker(
        count: number,
        firstHiddenIndex: number
    ): HTMLButtonElement {
        const marker = document.createElement('button');
        marker.type = 'button';
        marker.className = 'history-hidden-run';
        const label =
            count === 1
                ? '1 hidden · other undo surface'
                : `${count} hidden · other undo surface`;
        marker.innerHTML = `<span class="history-hidden-run-dots">· · ·</span><span class="history-hidden-run-label">${escapeHtml(label)}</span>`;
        marker.title = 'Show edits outside this undo surface';
        marker.addEventListener('click', () => {
            this.revealHiddenRunIndex = firstHiddenIndex;
            this.setShowUnreachable(true);
        });
        return marker;
    }

    private createHistoryRow(
        item: HistoryDisplayItem,
        isReachable: boolean
    ): HTMLElement {
        const row = document.createElement('div');
        row.className = isReachable
            ? 'history-entry history-entry-flat'
            : 'history-entry history-entry-flat history-entry-cmdz-unreachable';
        if (!isReachable) {
            row.title =
                'Outside this undo surface — switch to its origin undo surface to undo or redo';
        }

        const actionChip = this.buildActionChip(item.historyAction);
        const originLabel = this.buildOriginLabel(item);
        const cascadeCount = this.countDownstreamRecompositions(item);
        const isDev = window.isDevelopment?.() ?? false;
        row.dataset.historyItemIds = item.historyItemIds.join(' ');

        row.innerHTML = `
            <div class="history-entry-main">
                <div class="history-entry-title-row">
                    <div class="history-entry-summary">${escapeHtml(item.summary)}</div>
                    <div class="history-entry-trailing">
                        ${this.burstIndicatorHtml(item)}
                        ${
                            cascadeCount > 0
                                ? `<span class="history-cascade-icon material-symbols-outlined" title="Also updated ${cascadeCount} dependent drawing${cascadeCount === 1 ? '' : 's'}" aria-label="Also updated ${cascadeCount} dependent drawings">account_tree</span>`
                                : ''
                        }
                        <button
                            type="button"
                            class="history-info-button material-symbols-outlined"
                            data-role="history-info-button"
                            aria-label="Show message details"
                        >info</button>
                    </div>
                </div>
                <div class="history-entry-meta-row">
                    ${actionChip}
                    <span class="history-origin-label">${escapeHtml(originLabel)}</span>
                </div>
                ${
                    isDev
                        ? `<div class="history-entry-devmeta">${escapeHtml(this.buildDevMeta(item))}</div>`
                        : ''
                }
            </div>
        `;

        const infoButton = row.querySelector<HTMLButtonElement>(
            '[data-role="history-info-button"]'
        );
        if (infoButton) this.attachMetadataTooltip(infoButton, item);

        return row;
    }

    private buildActionChip(
        action: CollaborationLogItem['historyAction']
    ): string {
        const kind = action === 'undo' || action === 'redo' ? action : 'edit';
        return `<span class="history-action-chip history-action-${kind}">${kind}</span>`;
    }

    private buildOriginLabel(item: HistoryDisplayItem): string {
        return formatHistoryOriginLabel({
            undoScope: item.undoScope,
            undoSurfaceAffinity: item.undoSurfaceAffinity,
            historyTargetKey: item.historyTargetKey,
            historyTargetLabel: item.historyTargetLabel,
            originatingGlyphName: item.originatingGlyphName,
            originatingLayerId: item.originatingLayerId,
            changePaths: item.changes.map((change) => change.path),
            resolveDrawingStationDisplayName: (glyphName, drawingOrStationId) =>
                this.resolveDrawingStationDisplayName(
                    glyphName,
                    drawingOrStationId
                )
        });
    }

    /**
     * Prefer the station display name for a drawing id (or station id).
     * Falls back to the drawing's own name, then the raw id.
     */
    private resolveDrawingStationDisplayName(
        glyphName: string,
        drawingOrStationId: string
    ): string {
        const fontModel =
            window.currentFontModel ??
            window.fontManager?.currentFont?.fontModel ??
            null;
        if (!fontModel) {
            return drawingOrStationId;
        }

        const stations = Array.isArray(fontModel.stations)
            ? fontModel.stations
            : [];
        const stationById = (id: string) =>
            (typeof fontModel.findStation === 'function'
                ? fontModel.findStation(id)
                : null) ??
            stations.find((station: { id?: string }) => station?.id === id) ??
            null;

        const formatStationName = (name: unknown): string | null => {
            if (typeof name === 'string' && name.trim()) {
                return name.trim();
            }
            if (name && typeof name === 'object') {
                const dict = name as Record<string, string>;
                const value = dict.dflt ?? dict.en ?? Object.values(dict)[0];
                if (typeof value === 'string' && value.trim()) {
                    return value.trim();
                }
            }
            return null;
        };

        const directStation = stationById(drawingOrStationId);
        if (directStation) {
            return formatStationName(directStation.name) || drawingOrStationId;
        }

        const glyph =
            typeof fontModel.getGlyph === 'function'
                ? fontModel.getGlyph(glyphName)
                : fontModel.glyphs?.find?.(
                      (candidate: { name?: string }) =>
                          candidate?.name === glyphName
                  );
        const drawing = glyph?.drawings?.find?.(
            (candidate: { id?: string }) => candidate?.id === drawingOrStationId
        );
        if (!drawing) {
            return drawingOrStationId;
        }

        const stationRef =
            drawing.station && typeof drawing.station === 'object'
                ? (drawing.station as { master?: string; type?: string })
                : null;
        const stationId =
            typeof stationRef?.master === 'string' ? stationRef.master : null;
        if (stationId) {
            const station = stationById(stationId);
            const stationName = station
                ? formatStationName(station.name)
                : null;
            if (stationName) {
                return stationName;
            }
        }

        if (typeof drawing.name === 'string' && drawing.name.trim()) {
            return drawing.name.trim();
        }

        return drawingOrStationId;
    }

    private countDownstreamRecompositions(item: HistoryDisplayItem): number {
        // Cascade markers are for drawing-origin edits that also refreshed
        // dependents. Font/glyph structural packets often list every touched
        // drawing as a replay target without being a cascade from one origin.
        if (item.undoScope !== 'layer') return 0;

        const derived =
            !item.originatingGlyphName || !item.originatingLayerId
                ? deriveOriginatingDrawingFromPaths(
                      item.changes.map((change) => change.path)
                  )
                : null;
        const originGlyph =
            item.originatingGlyphName ?? derived?.glyphName ?? null;
        const originDrawing =
            item.originatingLayerId ?? derived?.layerId ?? null;

        const targets = item.workerReplayTargets ?? [];
        if (!originGlyph || !originDrawing) {
            return targets.length > 1 ? targets.length - 1 : 0;
        }

        return targets.filter(
            (target) =>
                !(
                    target.glyphName === originGlyph &&
                    target.layerId === originDrawing
                )
        ).length;
    }

    private buildDevMeta(item: CollaborationLogItem): string {
        return [
            this.formatTime(item.timestamp),
            this.formatDuration(item.transactionDurationMs),
            `${item.updateByteLength} B`
        ]
            .filter(Boolean)
            .join(' · ');
    }

    private getUndoContext(): HistoryUndoContext {
        // Mirror the focused undo surface (sticky main view across History).
        const context = getUndoRedoContext();
        if (
            context.surface === 'feature' ||
            context.surface === 'overview' ||
            context.surface === 'font' ||
            context.surface === 'automation'
        ) {
            return {
                scope: context.surface,
                glyphName: null,
                layerId: null,
                historyTargetKey:
                    context.surface === 'feature'
                        ? context.historyTargetKey
                        : null
            };
        }
        return {
            scope: 'layer',
            glyphName: context.undoGlyphName ?? null,
            layerId: context.undoDrawingId,
            historyTargetKey: null
        };
    }

    private formatTime(timestamp: number): string {
        return new Date(timestamp).toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
        });
    }

    private formatDuration(
        durationMs: number | null | undefined
    ): string | null {
        if (durationMs == null || Number.isNaN(durationMs)) return null;
        return durationMs >= 1000
            ? `${(durationMs / 1000).toFixed(2)} s`
            : `${durationMs.toFixed(1)} ms`;
    }

    private destroyMetadataTooltips(): void {
        for (const tooltip of this.metadataTooltips) {
            tooltip.destroy();
        }
        this.metadataTooltips = [];
    }

    private attachMetadataTooltip(
        button: HTMLButtonElement,
        item: CollaborationLogItem
    ): void {
        // Built on first open: an add-station commit logs one item per glyph,
        // each listing every changed drawing, and building all tooltips up
        // front blocked the UI for many seconds.
        let contentBuilt = false;
        const tooltip = tippy(button, {
            content: '',
            onShow: (instance) => {
                if (!contentBuilt) {
                    instance.setContent(this.buildMetadataTooltip(item));
                    contentBuilt = true;
                }
            },
            allowHTML: true,
            interactive: true,
            trigger: 'click',
            appendTo: () => document.body,
            maxWidth: 520,
            placement: 'left-start',
            theme: getTheme()
        });
        this.metadataTooltips.push(tooltip);
    }

    private buildMetadataTooltip(item: CollaborationLogItem): string {
        const summaryFields: Array<[string, string | null]> = [
            ['Summary', item.summary],
            ['Label', item.label],
            ['Direction', item.direction],
            ['Source', item.source],
            ['Edit source', item.editSource],
            ['Timestamp', this.formatTimestamp(item.timestamp)],
            [
                'Transaction duration',
                this.formatDuration(item.transactionDurationMs)
            ],
            ['Window', item.windowRoleLabel],
            ['History action', item.historyAction],
            ['Undo scope', item.undoScope],
            ['Undo surface affinity', item.undoSurfaceAffinity],
            [
                'Originating drawing',
                item.originatingGlyphName && item.originatingLayerId
                    ? `${item.originatingGlyphName} / ${item.originatingLayerId}`
                    : null
            ],
            ['History item', item.historyItemId],
            [
                'Prompt calls',
                item.groupedMessageCount && item.groupedMessageCount > 1
                    ? String(item.groupedMessageCount)
                    : null
            ],
            ['Target item', item.targetHistoryItemId],
            ['Changed glyphs', this.formatList(item.changedGlyphNames)],
            ['Changed drawings', this.formatList(item.changedLayerIds)],
            [
                'Replay targets',
                this.formatReplayTargetList(item.workerReplayTargets)
            ],
            ['Yjs bytes', String(item.updateByteLength)],
            ['Yjs preview', item.updateBase64Preview || '—']
        ];

        const messageRows = item.changes
            .map((change, index) =>
                this.renderMetadataSection(`Message path ${index + 1}`, [
                    ['Path', change.path],
                    ['Operation', change.op],
                    [
                        'Replay targets',
                        this.formatReplayTargetList(change.workerReplayTargets)
                    ]
                ])
            )
            .join('');

        const changeRows = item.derivedForwardChanges
            .map((change, index) =>
                this.renderMetadataSection(`Forward change ${index + 1}`, [
                    ['Path', change.path],
                    ['Operation', change.op],
                    ['Object type', change.objectType],
                    ['Old value', this.formatFullValue(change.oldValue)],
                    ['New value', this.formatFullValue(change.newValue)]
                ])
            )
            .join('');

        return `<div class="history-metadata-tooltip">${this.renderMetadataSection('Message', summaryFields)}${messageRows}${changeRows}</div>`;
    }

    private renderMetadataSection(
        title: string,
        rows: Array<[string, string | null]>
    ): string {
        const body = rows
            .map(
                ([label, value]) =>
                    `<div class="history-metadata-row"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value ?? '—')}</dd></div>`
            )
            .join('');
        return `<section class="history-metadata-section"><h4 class="history-metadata-section-title">${escapeHtml(title)}</h4><dl class="history-metadata-grid">${body}</dl></section>`;
    }

    private formatList(values: string[]): string {
        return values.length ? values.join(', ') : '—';
    }

    private formatReplayTargetList(
        targets: Array<{ glyphName: string; layerId: string }> | undefined
    ): string {
        return targets?.length
            ? targets
                  .map((target) => `${target.glyphName}/${target.layerId}`)
                  .join(', ')
            : '—';
    }

    private formatFullValue(value: unknown): string {
        if (value === undefined) return '—';
        if (typeof value === 'string') return value;
        return JSON.stringify(value, null, 2) ?? String(value);
    }

    private formatTimestamp(timestamp: number): string {
        return new Date(timestamp).toLocaleString([], {
            year: 'numeric',
            month: 'short',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
        });
    }
}

new HistoryViewController();
