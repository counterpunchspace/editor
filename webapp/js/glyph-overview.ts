// Glyph Overview
// Displays grid of glyph tiles with selection support
// Uses direct canvas rendering for fast display

import type { Instance as TippyInstance } from 'tippy.js';
import { showNotice } from './font-windows/dialogs';
import {
    getActivePropertyPanelInputState,
    restoreActivePropertyPanelInput
} from './ui/property-panel-input';
import 'tippy.js/dist/tippy.css';
import { attachGlyphDataPopup } from './glyph-data-popup';
import {
    formatCodepointsHexList,
    parseCodepointsHexList
} from './glyph-search';
// Import filter manager to bundle it with glyph-overview entry point
// It self-registers on window.glyphOverviewFilterManager
import './glyph-overview-filters';
import {
    GlyphOverviewView,
    invalidateSharedGlyphOutlines,
    type FilterResult,
    type GlyphTile
} from './glyph-overview-view';
import { Logger } from './logger';
import { listOverviewGlyphRecords } from './filesystem-plugins/cloud-glyph-catalog';
import {
    createBackdropTippyMenu,
    keyboardShortcutHtml,
    MENU_SHIFT_SYMBOL,
    setupMenuKeyboardNav
} from './tippy-utils';
import { isOverviewFollowStackScrollEnabled } from './window-ui-state';
import { PATH_FILL_OPACITY_CHANGED_EVENT } from './path-fill-opacity-pref';
import {
    conversionMenuLabel,
    type CompositionOffer
} from './skills/composition-conversion';
import {
    appendGlyphOverviewTypeaheadBuffer,
    GLYPH_OVERVIEW_TYPEAHEAD_TIMEOUT_MS,
    matchGlyphOverviewTypeahead
} from './glyph-overview-typeahead';
import { getGlyphRenamePreflightErrors } from './rename-glyphs-preflight';
import { ArrowAdjustableTextInput } from './arrow-adjustable-text-input';
import {
    buildEditViewKerningGroupSide,
    commitKerningGroupMembershipEdit,
    formatKerningGroupKindLabel,
    renderKerningGroupWidget,
    type KerningPairSide
} from './glyph-canvas/kerning-group-widget';
import { openKerningGroupPopover } from './glyph-canvas/kerning-group-popover';
import {
    getSidebearingTransactionLabel,
    type SidebearingSide
} from './sidebearing-utils';
import { reportRefusedEdit } from './glyph-canvas/edit-refusal-notice';
import { runBridgeTransaction } from './bridge-transaction';
import { trackPendingCommit } from './pending-edits';

const console = new Logger('GlyphOverview');

type OverviewPropertyInputState = {
    fieldKey: string;
    selectionStart: number | null;
    selectionEnd: number | null;
};

type OverviewSidebearingDrawing = {
    lsb: number;
    rsb: number;
    width: number;
    leftMetricsKey?: string;
    rightMetricsKey?: string;
    isAutomaticAlignedDrawing: () => boolean;
    getBoundingBox?: (includeAnchors?: boolean) => {
        minX: number;
        maxX: number;
        minY: number;
        maxY: number;
    } | null;
    resolveMetricsKey: (side: SidebearingSide) => {
        input: string;
        value: number | null;
        error: string | null;
    };
    applySidebearingInput: (
        side: SidebearingSide,
        value: string
    ) => {
        error: string | null;
        value: number | null;
        affectedGlyphNames?: string[];
        rejected?: boolean;
    };
    parent?: () =>
        | {
              name?: string;
              leftMetricsKey?: string;
              rightMetricsKey?: string;
          }
        | null
        | undefined;
};

type OverviewSidebearingDisplayState = {
    displayedValue: string;
    resolvedValue: number;
    automaticDrawing: boolean;
    showAutoPlaceholder: boolean;
    error: string | null;
};

type OverviewSidebearingSideSummary = {
    sharedDisplay: string | null;
    sharedResolved: number | null;
    allAutomatic: boolean;
    anyError: boolean;
    showAutoPlaceholder: boolean;
    /** First-drawing state for arrow-adjust fallback when values are shared. */
    sampleState: OverviewSidebearingDisplayState | null;
};

type DragTileRect = {
    glyphId: string;
    left: number;
    top: number;
    right: number;
    bottom: number;
};

function isPlainNumericInputValue(value: string): boolean {
    return /^[+-]?\d+(?:\.\d+)?$/.test(value.trim());
}

function locationsMatchWithinTolerance(
    stationLocation: Record<string, number> | undefined,
    currentLocation: Record<string, number>,
    tolerance = 0.001
): boolean {
    if (!stationLocation) {
        return false;
    }
    for (const tag in stationLocation) {
        const stationValue = Number(stationLocation[tag]);
        const currentValue =
            currentLocation[tag] === undefined
                ? undefined
                : Number(currentLocation[tag]);
        if (
            currentValue === undefined ||
            Math.abs(stationValue - currentValue) > tolerance
        ) {
            return false;
        }
    }
    return true;
}

function conversionMenuItem(
    action: string,
    target: 'ccmp' | 'Components',
    count: number,
    reason: string | null,
    canMutate: boolean,
    selectedCount: number
): string {
    const enabled = canMutate && count > 0;
    const disabledClass = enabled ? '' : ' disabled plugin-menu-item-disabled';
    const disabledAttr = enabled ? '' : ' aria-disabled="true"';
    const note = !enabled && canMutate && reason ? reason : '';
    return `
                <div class="plugin-menu-item${disabledClass}" data-action="${action}"${disabledAttr}>
                    <span class="material-symbols-outlined">account_tree</span>
                    <span>${conversionMenuLabel(target, count, selectedCount)}</span>
                    ${note ? `<span class="plugin-menu-shortcut">${note}</span>` : ''}
                </div>`;
}

function formatNameList(names: readonly string[]): string {
    const shown = names.slice(0, 6);
    const extra = names.length - shown.length;
    const body =
        shown.length <= 1
            ? shown[0] || ''
            : shown.length === 2
              ? `${shown[0]} and ${shown[1]}`
              : `${shown.slice(0, -1).join(', ')}, and ${shown[shown.length - 1]}`;
    return extra > 0 ? `${body}, and ${extra} more` : body;
}

export type DragSelectionState =
    | { kind: 'idle' }
    | { kind: 'pressed'; startX: number; startY: number }
    | {
          kind: 'dragging';
          startX: number;
          startY: number;
          selectionBox: HTMLDivElement;
          tileRects: DragTileRect[] | null;
          propertyPanelDeferred: boolean;
      }
    | { kind: 'suppress-next-click' };

class GlyphOverview extends GlyphOverviewView {
    private propertyPanel: HTMLElement | null = null;
    private glyphDataPopup: TippyInstance | null = null;
    private propertyPanelUpdateRafId: number | null = null;
    private selectionUiFlushPending = false;
    private dragSelection: DragSelectionState = { kind: 'idle' };
    private tileContextMenu: TippyInstance | null = null;
    private contextMenuRequest = 0;
    private listenerAbortController = new AbortController();
    private fontModelSyncRafId: number | null = null;
    private fontModelSyncTimeoutId: ReturnType<typeof setTimeout> | null = null;

    private cancelFontModelSyncSchedule(): void {
        if (
            this.fontModelSyncRafId !== null &&
            typeof cancelAnimationFrame === 'function'
        ) {
            cancelAnimationFrame(this.fontModelSyncRafId);
        }
        this.fontModelSyncRafId = null;
        if (this.fontModelSyncTimeoutId !== null) {
            clearTimeout(this.fontModelSyncTimeoutId);
            this.fontModelSyncTimeoutId = null;
        }
    }

    private pendingHiddenFontModelSync = false;
    private pendingHiddenPropertyPanelUpdate = false;
    private pendingHiddenGlyphSync = false;
    private overviewVisibilityObserver: MutationObserver | null = null;

    public markPendingHiddenGlyphSync(): void {
        this.pendingHiddenGlyphSync = true;
    }

    public flushPendingHiddenGlyphSync(): void {
        if (!this.pendingHiddenGlyphSync) return;
        this.pendingHiddenGlyphSync = false;
        const fontJson = window.fontManager?.currentFont?.babelfontData as
            Record<string, unknown> | null | undefined;
        const hydratedGlyphNames = fontJson?.glyphCatalog
            ? window.currentFontModel?.getResidentGlyphNames?.()
            : undefined;
        const glyphs = listOverviewGlyphRecords(
            hydratedGlyphNames
                ? { fontJson, hydratedGlyphNames }
                : {
                      fontJson,
                      hydratedGlyphs: window.currentFontModel?.glyphs || []
                  }
        ).map((glyph) => ({
            id: glyph.id,
            name: glyph.name,
            codepoints: glyph.codepoints
        }));
        void this.syncGlyphs(glyphs);
    }

    protected override isOverviewHidden(): boolean {
        if (typeof document === 'undefined') return false;
        const overviewView = document.getElementById('view-overview');
        if (!overviewView) return false;
        if (
            overviewView.classList.contains('collapsed-width') ||
            overviewView.classList.contains('hidden') ||
            overviewView.style.display === 'none'
        ) {
            return true;
        }
        return this.container?.parentElement?.style?.display === 'none';
    }

    public override setOutlinePaintAllowed(allowed: boolean): void {
        super.setOutlinePaintAllowed(allowed);
        if (allowed && !this.isOverviewHidden()) {
            this.flushPendingHiddenGlyphSync();
            if (this.pendingHiddenFontModelSync) {
                this.pendingHiddenFontModelSync = false;
                this.onFontModelSyncBound();
            }
            if (this.pendingHiddenPropertyPanelUpdate) {
                this.pendingHiddenPropertyPanelUpdate = false;
                this.updatePropertyPanel();
            }
            this.flushPendingHiddenFullOutlineRender();
            if (
                this.pendingChangedGlyphs.size > 0 ||
                this.pendingComponentDependentExpansionGlyphs.size > 0
            ) {
                this.schedulePendingChangedGlyphRefresh(true);
            }
            if (this.needsFullViewportRepaint) {
                this.scheduleViewportPaint();
            }
        }
    }

    private pendingFullFontModelSync = false;

    // A cloud commit fetches or publishes one glyph shard at a time, and
    // each one fires fontModelSync. Every refresh walks all tiles, so
    // refresh once per frame instead of once per shard.
    private onFontModelSyncBound = (event?: Event): void => {
        const detail = (
            event as
                | CustomEvent<{
                      kerningOnly?: boolean;
                      outlineUnaffected?: boolean;
                      drawingContentOnly?: boolean;
                  }>
                | undefined
        )?.detail;
        if (
            detail?.outlineUnaffected === true ||
            detail?.kerningOnly === true
        ) {
            return;
        }
        const drawingContentOnly =
            detail?.drawingContentOnly === true &&
            !window.patchSyncEngine?.hasSparseWorkingSet?.() &&
            (this.unhydratedTileIds?.size ?? 0) === 0 &&
            !this.pendingHiddenFontModelSync;
        if (drawingContentOnly) {
            if (
                this.isOverviewHidden() ||
                this.getSelectedGlyphNames().length === 0
            ) {
                return;
            }
        } else {
            if (this.isOverviewHidden()) {
                this.pendingHiddenFontModelSync = true;
                return;
            }
            this.pendingFullFontModelSync = true;
        }
        if (
            this.fontModelSyncRafId !== null ||
            this.fontModelSyncTimeoutId !== null
        ) {
            return;
        }
        const runSync = (): void => {
            this.fontModelSyncRafId = null;
            this.fontModelSyncTimeoutId = null;
            const runFullSync = this.pendingFullFontModelSync;
            this.pendingFullFontModelSync = false;
            if (this.isOverviewHidden()) {
                if (runFullSync) {
                    this.pendingHiddenFontModelSync = true;
                }
                return;
            }
            if (!runFullSync) {
                if (this.getSelectedGlyphNames().length > 0) {
                    this.updatePropertyPanel();
                }
                return;
            }
            if (window.cloudPlugin?.isHydratingOverviewGlyphs?.()) {
                this.pendingFullFontModelSync = true;
                this.fontModelSyncTimeoutId = setTimeout(runSync, 50);
                return;
            }
            this.pendingHiddenFontModelSync = false;
            this.reconcileTileHydration();
            this.refreshCcmpTiles();
            this.updatePropertyPanel();
        };
        if (typeof requestAnimationFrame === 'function') {
            this.fontModelSyncRafId = requestAnimationFrame(runSync);
        } else {
            this.fontModelSyncTimeoutId = setTimeout(runSync, 16);
        }
    };
    // Currently highlighted editing glyph
    private highlightedGlyphName: string | null = null;
    private highlightScrollRafId: number | null = null;
    private highlightScrollAttempts = 0;

    private cancelHighlightScrollSync(): void {
        if (this.highlightScrollRafId !== null) {
            cancelAnimationFrame(this.highlightScrollRafId);
            this.highlightScrollRafId = null;
        }
        this.highlightScrollAttempts = 0;
    }
    private readonly maxHighlightScrollSyncAttempts = 8;
    private pendingChangedGlyphs = new Set<string>();
    private pendingComponentDependentExpansionGlyphs = new Set<string>();
    private changedGlyphRefreshTimer: number | null = null;
    private changedGlyphRefreshForceImmediate = false;

    private cancelChangedGlyphRefresh(): void {
        if (this.changedGlyphRefreshTimer !== null) {
            clearTimeout(this.changedGlyphRefreshTimer);
            this.changedGlyphRefreshTimer = null;
        }
        this.pendingChangedGlyphs.clear();
        this.pendingComponentDependentExpansionGlyphs.clear();
        this.changedGlyphRefreshForceImmediate = false;
    }

    private readonly deferredGlyphRefreshDelayMs = 16;
    private readonly activeDragGlyphRefreshDelayMs = 120;
    // Error overlay for filter errors
    private errorOverlay: HTMLDivElement | null = null;
    // Track the last glyph clicked by mouse (for keyboard navigation reference)
    private lastClickedGlyphId: string | null = null;
    // Track anchor point for shift+keyboard selection
    private keyboardAnchorGlyphId: string | null = null;
    // Snapshot of selection before last plain single-click (used to restore on double-click)
    private preDoubleClickSelectionGlyphIds: string[] = [];
    private preDoubleClickGlyphId: string | null = null;
    private preDoubleClickTimestamp = 0;
    /** Names to select after the next overview rebuild (paste / duplicate). */
    private pendingSelectGlyphNames: string[] | null = null;
    private pendingForceRevealGlyphId: string | null = null;
    /** Bumps to cancel stale post-layout selection reveals. */
    private selectionRevealGeneration = 0;
    /** Bumps only when a new paste/duplicate force-reveal supersedes another. */
    private forceRevealGeneration = 0;
    /** Type-to-select buffer (codepoint when length 1; name prefix when longer). */
    private typeaheadBuffer = '';
    private typeaheadLastKeyAtMs = 0;
    private typeaheadTimerId: number | null = null;

    constructor(parentElement: HTMLElement) {
        // The Overview title bar holds the view's mode switch, search and size.
        const titleBarRight = document.querySelector<HTMLElement>(
            '#view-overview .view-title-right'
        );
        super(parentElement, {
            mainWindow: true,
            controlsHost: titleBarRight ?? undefined
        });
        this.init();
        this.initKeyboardShortcuts();
    }

    /**
     * Attach the overview property panel (created by overview-view under
     * `#overview-main`) and render the initial empty state.
     */
    public attachPropertyPanel(panel: HTMLElement): void {
        this.propertyPanel = panel;
        this.updatePropertyPanel();
    }

    private init(): void {
        if (!this.container) {
            return;
        }
        const { signal } = this.listenerAbortController;
        // Set up mouse event listeners for drag selection
        this.container.addEventListener(
            'mousedown',
            this.onMouseDown.bind(this),
            { signal }
        );
        document.addEventListener('mousemove', this.onMouseMove.bind(this), {
            signal
        });
        document.addEventListener('mouseup', this.onMouseUp.bind(this), {
            signal
        });
        this.initTileContextMenu();

        // Listen for glyph changes to update tiles
        window.addEventListener(
            'glyphChanged',
            this.onGlyphChanged.bind(this),
            { signal }
        );
        window.addEventListener('fontModelSync', this.onFontModelSyncBound, {
            signal
        });
        if (
            typeof document !== 'undefined' &&
            typeof MutationObserver !== 'undefined'
        ) {
            const overviewView = document.getElementById('view-overview');
            if (overviewView) {
                this.overviewVisibilityObserver = new MutationObserver(() => {
                    if (this.isOverviewHidden()) return;
                    this.flushPendingHiddenGlyphSync();
                    if (this.pendingHiddenFontModelSync) {
                        this.pendingHiddenFontModelSync = false;
                        this.onFontModelSyncBound();
                    }
                    if (this.pendingHiddenPropertyPanelUpdate) {
                        this.pendingHiddenPropertyPanelUpdate = false;
                        this.updatePropertyPanel();
                    }
                    this.flushPendingHiddenFullOutlineRender();
                    if (
                        this.pendingChangedGlyphs.size > 0 ||
                        this.pendingComponentDependentExpansionGlyphs.size > 0
                    ) {
                        this.schedulePendingChangedGlyphRefresh(true);
                    }
                });
                this.overviewVisibilityObserver.observe(overviewView, {
                    attributes: true,
                    attributeFilter: ['class', 'style']
                });
            }
        }
        window.addEventListener(
            'generatedFeaturesChanged',
            () => this.refreshCcmpTiles(),
            { signal }
        );
        const repaintAllOutlines = () => {
            if (!this.outlinePaintAllowed) {
                this.pendingHiddenFullOutlineRender = {
                    location: { ...this.currentLocation },
                    invalidateSharedOutlines: true
                };
                this.markViewportFullRepaint();
                return;
            }
            this.markViewportFullRepaint();
            this.scheduleViewportPaint();
            void this.renderGlyphOutlines(this.currentLocation, {
                invalidateSharedOutlines: true
            });
        };
        window.addEventListener(
            'placeholderOutlinesReady',
            repaintAllOutlines,
            { signal }
        );
        window.addEventListener(
            PATH_FILL_OPACITY_CHANGED_EVENT,
            repaintAllOutlines,
            { signal }
        );

        // Listen for glyph stack changes to update highlight immediately
        window.addEventListener(
            'glyphStackChanged',
            this.onGlyphStackChanged.bind(this),
            { signal }
        );

        // Listen for mode changes to clear border when switching to text mode
        window.addEventListener(
            'editorModeChanged',
            this.onModeChanged.bind(this),
            { signal }
        );

        // Listen for variation location changes to re-render tiles.
        // Blocked until overview-view allows paints after the fontReady open render.
        // Ignore no-op events where the location did not actually change (e.g.
        // updateAxesUI() firing after every edit commit), which otherwise wipes
        // and re-fetches all tiles and causes a visible flicker on every commit.
        window.addEventListener(
            'variationLocationChanged',
            ((e: CustomEvent) => {
                if (!this.outlinePaintAllowed) {
                    return;
                }
                const nextLocation = e.detail?.location || {};
                if (
                    this.isSameOutlineLocation(nextLocation) &&
                    this.hasAnyRenderedTile()
                ) {
                    return;
                }
                void this.renderGlyphOutlines(nextLocation, {
                    invalidateSharedOutlines: true
                });
            }) as EventListener,
            { signal }
        );
    }

    private isEditableEventTarget(target: EventTarget | null): boolean {
        const el = target as HTMLElement | null;
        return Boolean(
            el &&
            (el.tagName === 'INPUT' ||
                el.tagName === 'TEXTAREA' ||
                el.isContentEditable)
        );
    }

    private initKeyboardShortcuts(): void {
        // Listen for keyboard shortcut (Cmd+F; Cmd+Shift+F is Rename Glyphs)
        document.addEventListener(
            'keydown',
            (e) => {
                if (!this.isViewActive()) return;
                const mod = e.metaKey || e.ctrlKey;
                const keyLower = e.key.toLowerCase();

                if (mod && !e.shiftKey && keyLower === 'f') {
                    e.preventDefault();
                    this.searchInput?.focus();
                    this.searchInput?.select();
                    return;
                }
                if (mod && e.key === 'Enter') {
                    e.preventDefault();
                    this.insertSelectedGlyphTokens();
                    return;
                }
                if (this.isEditableEventTarget(e.target)) return;

                if (e.key === 'Escape') {
                    e.preventDefault();
                    this.clearTypeaheadBuffer();
                    this.clearSelection();
                    this.keyboardAnchorGlyphId = null;
                    window.glyphOverviewFilterManager?.clearGroupSelection();
                } else if (e.key === 'Backspace' || e.key === 'Delete') {
                    if (this.typeaheadBuffer.length > 0) {
                        e.preventDefault();
                        this.clearTypeaheadBuffer();
                    } else if (
                        this.getSelectedGlyphNames().length > 0 &&
                        window.fontManager?.currentFont
                    ) {
                        e.preventDefault();
                        window.deleteGlyphsDialog?.open();
                    }
                } else if (
                    mod &&
                    !e.shiftKey &&
                    !e.altKey &&
                    keyLower === 'd'
                ) {
                    if (
                        this.getSelectedGlyphNames().length > 0 &&
                        window.fontManager?.currentFont
                    ) {
                        e.preventDefault();
                        this.duplicateSelectedGlyphs();
                    }
                } else if (
                    e.key === 'ArrowUp' ||
                    e.key === 'ArrowDown' ||
                    e.key === 'ArrowLeft' ||
                    e.key === 'ArrowRight'
                ) {
                    e.preventDefault();
                    this.clearTypeaheadBuffer();
                    this.handleArrowKeyNavigation(e.key, e.shiftKey);
                } else {
                    this.handleTypeaheadKeydown(e);
                }
            },
            { signal: this.listenerAbortController.signal }
        );
    }

    /**
     * Type-to-select while the overview is focused.
     * One key → Unicode codepoint; rapid keys within 1s → glyph-name prefix.
     */
    private handleTypeaheadKeydown(event: KeyboardEvent): void {
        if (
            event.metaKey ||
            event.ctrlKey ||
            event.altKey ||
            this.isEditableEventTarget(event.target)
        ) {
            return;
        }
        if (event.key.length !== 1) {
            return;
        }

        const now = performance.now();
        const previousBuffer = this.typeaheadBuffer;
        const elapsed =
            this.typeaheadBuffer.length > 0
                ? now - this.typeaheadLastKeyAtMs
                : Number.POSITIVE_INFINITY;
        const nextBuffer = appendGlyphOverviewTypeaheadBuffer(
            previousBuffer,
            event.key,
            elapsed,
            GLYPH_OVERVIEW_TYPEAHEAD_TIMEOUT_MS
        );
        this.activateTypeahead(nextBuffer, now);

        const matchName = matchGlyphOverviewTypeahead(
            nextBuffer,
            this.collectTypeaheadGlyphs()
        );
        // Consume the key once a multi-character typeahead session is active,
        // even if the current prefix has no match yet.
        if (matchName || nextBuffer.length > 1) {
            event.preventDefault();
        }
        if (!matchName) {
            return;
        }

        this.selectGlyphsByNames([matchName]);
    }

    private collectTypeaheadGlyphs(): Array<{
        name: string;
        codepoints?: readonly number[] | null;
    }> {
        const glyphs: Array<{
            name: string;
            codepoints?: readonly number[] | null;
        }> = [];
        for (const glyphId of this.visibleGlyphIds) {
            const tile = this.tiles.get(glyphId);
            if (!tile) {
                continue;
            }
            glyphs.push({
                name: tile.glyphName,
                codepoints: this.getOverviewCodepoints(tile.glyphName)
            });
        }
        return glyphs;
    }

    private activateTypeahead(buffer: string, now: number): void {
        if (this.typeaheadTimerId !== null) {
            window.clearTimeout(this.typeaheadTimerId);
        }
        this.typeaheadBuffer = buffer;
        this.typeaheadLastKeyAtMs = now;
        const timerId = window.setTimeout(() => {
            if (this.typeaheadTimerId === timerId) {
                this.typeaheadTimerId = null;
                this.typeaheadBuffer = '';
                this.typeaheadLastKeyAtMs = 0;
            }
        }, GLYPH_OVERVIEW_TYPEAHEAD_TIMEOUT_MS);
        this.typeaheadTimerId = timerId;
    }

    private clearTypeaheadBuffer(): void {
        if (this.typeaheadTimerId !== null) {
            window.clearTimeout(this.typeaheadTimerId);
            this.typeaheadTimerId = null;
        }
        this.typeaheadBuffer = '';
        this.typeaheadLastKeyAtMs = 0;
    }

    protected override getCurrentActiveGlyphName(): string | null {
        const glyphCanvas = (window as any).glyphCanvas;
        const isEditMode = glyphCanvas?.outlineEditor?.active;
        if (!isEditMode) {
            return this.highlightedGlyphName;
        }

        if (glyphCanvas?.outlineEditor?.parseGlyphStack) {
            const parsed = glyphCanvas.outlineEditor.parseGlyphStack();
            if (parsed.length > 0) {
                return parsed[parsed.length - 1].glyphName;
            }
        }

        return this.highlightedGlyphName;
    }

    public isViewActive(): boolean {
        const overviewView = document.querySelector('#view-overview');
        return overviewView?.classList.contains('focused') ?? false;
    }

    /**
     * Set the active filter and apply visibility/colors
     * @param results - Array of filter results or null to clear filter
     */
    public override setActiveFilter(results: FilterResult[] | null): void {
        // Clear any previous error
        this.clearFilterError();
        super.setActiveFilter(results);
    }

    protected override onGlyphsSynced(): void {
        this.reconcileSelectionAfterGlyphSync();
    }

    protected override onTilesScrolled(): void {
        if (this.dragSelection.kind === 'dragging') {
            this.dragSelection.tileRects = null;
        }
    }

    protected override onBeforeTileResize(): void {
        this.cancelHighlightScrollSync();
    }

    protected override onTileCreated(tile: GlyphTile): void {
        const tileElement = tile.element;
        const glyphId = tile.glyphId;
        const glyphName = tile.glyphName;
        if (glyphName === this.highlightedGlyphName) {
            tileElement.style.boxShadow = 'inset 0 0 0 2px var(--accent-blue)';
        }

        // Click handler for selection
        tileElement.addEventListener('click', (e) => {
            // Don't handle click if a drag just occurred
            if (
                this.dragSelection.kind === 'dragging' ||
                this.dragSelection.kind === 'suppress-next-click'
            ) {
                return;
            }

            // Keep click immediate (no lag). For plain clicks, capture selection snapshot
            // so a following double-click can restore it.
            if (!e.shiftKey && !e.metaKey && !e.ctrlKey) {
                this.preDoubleClickSelectionGlyphIds = this.getSelectedGlyphs();
                this.preDoubleClickGlyphId = glyphId;
                this.preDoubleClickTimestamp = Date.now();
            }

            this.handleTileClick(glyphId, e);
        });

        // Double-click inserts explicit glyph token into text buffer
        tileElement.addEventListener('dblclick', (e) => {
            if (
                this.dragSelection.kind === 'dragging' ||
                this.dragSelection.kind === 'suppress-next-click'
            ) {
                return;
            }

            e.preventDefault();
            e.stopPropagation();

            if (e.altKey) {
                this.insertSelectedGlyphsAsUnicode();
                return;
            }

            if (this.shouldRestoreSelectionForDoubleClick(glyphId)) {
                this.applySelectionByGlyphIds(
                    this.preDoubleClickSelectionGlyphIds
                );
            }

            this.insertGlyphToken(glyphName);
        });
    }

    /** Keep selection visibility consistent after either incremental or full sync. */
    private reconcileSelectionAfterGlyphSync(): void {
        if (this.applyPendingGlyphSelection()) {
            // Paste/duplicate: force-center the new glyph after the overview
            // has rebuilt its DOM and restored the previous scroll position.
            this.forceRevealSelectedGlyphs();
            return;
        }

        // Concurrent identity sync: keep an existing selection visible.
        this.scheduleSelectedGlyphsReveal();
    }

    /**
     * Handle glyph change events - re-render the affected tile
     */
    private async onGlyphChanged(event: Event): Promise<void> {
        const detail = (event as CustomEvent).detail;
        const forceImmediateRefresh = detail?.forceImmediateRefresh === true;
        const expandComponentDependentsOnFlush =
            detail?.expandComponentDependentsOnFlush === true;
        const rawGlyphNames: string[] = Array.isArray(detail?.glyphNames)
            ? detail.glyphNames.filter(
                  (glyphName: unknown): glyphName is string =>
                      typeof glyphName === 'string' && glyphName.length > 0
              )
            : typeof detail?.glyphName === 'string' && detail.glyphName.length
              ? [detail.glyphName]
              : [];
        if (!rawGlyphNames.length) {
            return;
        }
        let glyphNames = rawGlyphNames;
        if (expandComponentDependentsOnFlush) {
            if (forceImmediateRefresh || !this.isOverviewHidden()) {
                const fontModel =
                    window.fontManager?.currentFont?.fontModel ??
                    window.currentFontModel;
                if (fontModel?.collectComponentDependentGlyphs) {
                    const expanded = new Set(rawGlyphNames);
                    for (const dep of fontModel.collectComponentDependentGlyphs(
                        expanded
                    )) {
                        expanded.add(dep);
                    }
                    glyphNames = Array.from(expanded);
                }
            } else {
                for (const name of rawGlyphNames) {
                    this.pendingComponentDependentExpansionGlyphs.add(name);
                }
            }
        }

        // Every overview widget shares outline data; drop the stale copies
        // even for glyphs this overview has no tile for, and bump per-glyph
        // refresh generation synchronously for tiles this overview holds so
        // any in-flight full-batch render started before this event cannot
        // overwrite them with stale data.
        invalidateSharedGlyphOutlines(glyphNames);

        let queuedAnyGlyph = false;
        const immediateGlyphNames = new Set<string>();
        const targetedGlyphNames: string[] = [];

        for (const glyphName of glyphNames) {
            const targetTile = this.getTileByGlyphName(glyphName);
            if (!targetTile) {
                continue;
            }
            targetedGlyphNames.push(glyphName);

            if (this.isGlyphHydrated(glyphName)) {
                this.applyTileHydrationAppearance(targetTile);
            }
            // Stale-while-revalidate: keep the previous CompiledTileGlyph painted
            // until refreshChangedGlyphTiles() swaps in the fresh outline, avoiding
            // a blank-frame flash during the async worker round-trip.
            if (forceImmediateRefresh) {
                immediateGlyphNames.add(glyphName);
                this.pendingChangedGlyphs.delete(glyphName);
                if (
                    this.pendingChangedGlyphs.size === 0 &&
                    this.pendingComponentDependentExpansionGlyphs.size === 0
                ) {
                    this.cancelChangedGlyphRefresh();
                }
            } else {
                // PM-216: While the overview is hidden, drop stale tile data
                // immediately instead of retaining stale-while-revalidate
                // geometry until visibility returns.
                if (this.isOverviewHidden()) {
                    targetTile.cachedData = undefined;
                }
                this.pendingChangedGlyphs.add(glyphName);
            }
            queuedAnyGlyph = true;
        }

        if (!queuedAnyGlyph) {
            return;
        }
        this.bumpGlyphRefreshGeneration(targetedGlyphNames);

        const selectedNames = new Set(this.getSelectedGlyphNames());
        if (glyphNames.some((name: string) => selectedNames.has(name))) {
            if (this.isOverviewHidden()) {
                this.pendingHiddenPropertyPanelUpdate = true;
            } else {
                this.updatePropertyPanel();
            }
        }

        if (forceImmediateRefresh) {
            void this.refreshChangedGlyphTiles(Array.from(immediateGlyphNames));
            return;
        }

        this.schedulePendingChangedGlyphRefresh();
    }

    /**
     * Handle glyph stack change events for immediate highlight updates
     */
    private onGlyphStackChanged(event: Event): void {
        const detail = (event as CustomEvent).detail;
        const glyphStack = detail?.glyphStack;
        if (!glyphStack) {
            this.setEditingHighlight(null);
            return;
        }

        this.syncActiveGlyphFocus();
    }

    public syncActiveGlyphFocus(options?: { forceScroll?: boolean }): void {
        const glyphCanvas = (window as any).glyphCanvas;
        const isEditMode = glyphCanvas?.outlineEditor?.active;

        if (!isEditMode) {
            // In text mode, don't show the editing border
            this.setEditingHighlight(null);
            return;
        }

        // Parse the stack to get the last glyph (deepest component being edited)
        if (glyphCanvas?.outlineEditor?.parseGlyphStack) {
            const parsed = glyphCanvas.outlineEditor.parseGlyphStack();
            if (parsed.length > 0) {
                const stackedGlyphName = parsed[parsed.length - 1].glyphName;
                const editingGlyph =
                    glyphCanvas.outlineEditor.getAuthoringGlyphName?.(
                        stackedGlyphName
                    ) ?? stackedGlyphName;
                // Scrolls when the editing glyph name changes, or when
                // forceScroll is set (overview open/render after URL edit restore).
                this.setEditingHighlight(editingGlyph, options);
            } else {
                this.setEditingHighlight(null);
            }
        }
    }

    /**
     * Handle mode changes to clear border when switching to text mode
     */
    private onModeChanged(event: Event): void {
        const detail = (event as CustomEvent).detail;
        const mode = detail?.mode;

        if (mode === 'text') {
            // Clear editing highlight when switching to text mode
            this.setEditingHighlight(null);
            if (!this.isOverviewHidden()) {
                this.schedulePendingChangedGlyphRefresh(true);
            }
        }
    }

    private isOutlineDragActive(): boolean {
        return !!(window as any).glyphCanvas?.outlineEditor?.draggingSomething;
    }

    private schedulePendingChangedGlyphRefresh(forceImmediate = false): void {
        if (
            this.pendingChangedGlyphs.size === 0 &&
            this.pendingComponentDependentExpansionGlyphs.size === 0
        ) {
            return;
        }
        // PM-158: Keep invalidated glyph names queued while the overview is
        // hidden instead of compiling overview worker outlines off-screen;
        // overviewVisibilityObserver flushes them on return to the overview.
        if (!forceImmediate && this.isOverviewHidden()) {
            return;
        }
        if (this.changedGlyphRefreshTimer !== null) {
            clearTimeout(this.changedGlyphRefreshTimer);
            this.changedGlyphRefreshTimer = null;
        }
        this.changedGlyphRefreshForceImmediate = forceImmediate;

        const delay = forceImmediate
            ? 0
            : this.isOutlineDragActive()
              ? this.activeDragGlyphRefreshDelayMs
              : this.deferredGlyphRefreshDelayMs;

        const timerId = window.setTimeout(() => {
            if (this.changedGlyphRefreshTimer !== timerId) {
                return;
            }
            this.changedGlyphRefreshTimer = null;
            if (
                !this.changedGlyphRefreshForceImmediate &&
                (this.isOutlineDragActive() ||
                    window.autoCompileManager?.getStatus?.()?.isCompiling ===
                        true)
            ) {
                this.schedulePendingChangedGlyphRefresh();
                return;
            }

            void this.flushPendingChangedGlyphRefreshes();
        }, delay);

        this.changedGlyphRefreshTimer = timerId;
    }

    private async flushPendingChangedGlyphRefreshes(): Promise<void> {
        if (
            this.pendingChangedGlyphs.size === 0 &&
            this.pendingComponentDependentExpansionGlyphs.size === 0
        ) {
            return;
        }
        const pendingSet = new Set(this.pendingChangedGlyphs);
        if (this.pendingComponentDependentExpansionGlyphs.size > 0) {
            const fontModel =
                window.fontManager?.currentFont?.fontModel ??
                window.currentFontModel;
            if (fontModel?.collectComponentDependentGlyphs) {
                const addedDeps: string[] = [];
                for (const dep of fontModel.collectComponentDependentGlyphs(
                    this.pendingComponentDependentExpansionGlyphs
                )) {
                    if (!pendingSet.has(dep)) {
                        addedDeps.push(dep);
                        if (this.getTileByGlyphName(dep)) {
                            pendingSet.add(dep);
                        }
                    }
                }
                if (addedDeps.length > 0) {
                    invalidateSharedGlyphOutlines(addedDeps);
                    this.bumpGlyphRefreshGeneration(addedDeps);
                }
            }
        }
        const glyphNames = Array.from(pendingSet);
        this.cancelChangedGlyphRefresh();
        if (glyphNames.length > 0) {
            await this.refreshChangedGlyphTiles(glyphNames);
        }
    }

    /**
     * Set the editing highlight on a specific glyph tile.
     * Optionally scrolls into view when the highlighted glyph changes, if
     * Editing View → View → Follow Active Glyph in Overview is enabled.
     * Pass forceScroll after overview open/render so a glyph already marked
     * during URL edit-mode restore still scrolls once tiles exist.
     */
    private setEditingHighlight(
        glyphName: string | null,
        options?: { forceScroll?: boolean }
    ): void {
        const forceScroll = options?.forceScroll === true;

        if (glyphName === this.highlightedGlyphName) {
            if (!glyphName) {
                return;
            }

            const tile = this.getTileByGlyphName(glyphName);
            if (tile) {
                tile.element.style.boxShadow =
                    'inset 0 0 0 2px var(--accent-blue)';
                if (forceScroll && isOverviewFollowStackScrollEnabled()) {
                    this.scheduleHighlightedGlyphVisibilitySync();
                }
            }

            return;
        }

        this.cancelHighlightScrollSync();

        // Remove highlight from previous tile
        if (this.highlightedGlyphName) {
            const prevTile = this.getTileByGlyphName(this.highlightedGlyphName);
            if (prevTile) {
                prevTile.element.style.boxShadow = '';
            }
        }

        // Add highlight to new tile; optionally scroll when the preference is on
        this.highlightedGlyphName = glyphName;
        if (glyphName) {
            const nextTile = this.getTileByGlyphName(glyphName);
            if (nextTile) {
                nextTile.element.style.boxShadow =
                    'inset 0 0 0 2px var(--accent-blue)';
                if (isOverviewFollowStackScrollEnabled()) {
                    this.scheduleHighlightedGlyphVisibilitySync();
                }
            }
        }
    }

    private scheduleHighlightedGlyphVisibilitySync(): void {
        if (!this.highlightedGlyphName || !this.container) {
            return;
        }

        this.cancelHighlightScrollSync();

        const syncStep = () => {
            if (
                this.highlightScrollRafId === null ||
                !this.highlightedGlyphName ||
                !this.container
            ) {
                this.highlightScrollRafId = null;
                this.highlightScrollAttempts = 0;
                return;
            }

            const highlightedTile =
                this.getTileByGlyphName(this.highlightedGlyphName) ?? null;

            if (!highlightedTile) {
                this.highlightScrollRafId = null;
                this.highlightScrollAttempts = 0;
                return;
            }

            if (!this.isTileFullyVisible(highlightedTile.element)) {
                this.scrollToTile(highlightedTile.element);
            }

            this.highlightScrollAttempts += 1;
            if (
                this.highlightScrollAttempts <
                this.maxHighlightScrollSyncAttempts
            ) {
                this.highlightScrollRafId = requestAnimationFrame(syncStep);
                return;
            }

            this.highlightScrollRafId = null;
            this.highlightScrollAttempts = 0;
        };

        this.highlightScrollAttempts = 0;
        this.highlightScrollRafId = requestAnimationFrame(syncStep);
    }

    private isGlyphResidentForEdit(glyphName: string): boolean {
        return !!(
            window.fontManager?.currentFont?.fontModel ??
            window.currentFontModel
        )?.findGlyph?.(glyphName);
    }

    private needsSparseDownload(glyphName: string): boolean {
        return (
            !this.isGlyphResidentForEdit(glyphName) ||
            this.isSparseHiddenSupportGlyph(glyphName) ||
            (window.patchSyncEngine?.listSparseWriteBlockers?.([glyphName])
                ?.length ?? 0) > 0
        );
    }

    /**
     * Sparse sessions: a hidden support glyph, or a glyph whose composites
     * or metrics-key inheritors are not resident, must not be edited here.
     * The cascade would skip the missing dependents and leave them stale.
     */
    private canEditSparseGlyphs(glyphNames: string[]): boolean {
        if (!glyphNames.length) {
            return true;
        }
        for (const name of glyphNames) {
            if (
                !this.isGlyphResidentForEdit(name) ||
                this.isSparseHiddenSupportGlyph(name)
            ) {
                return false;
            }
        }
        return (
            (window.patchSyncEngine?.listSparseWriteBlockers?.(glyphNames)
                ?.length ?? 0) === 0
        );
    }

    private async hydrateSelectedUnhydratedGlyphs(): Promise<void> {
        const selectedNames = this.getSelectedGlyphNames();
        if (!selectedNames.length) {
            return;
        }
        const unhydratedOrHidden: string[] = [];
        const hydrated: string[] = [];
        for (const name of selectedNames) {
            if (
                !this.isGlyphResidentForEdit(name) ||
                this.isSparseHiddenSupportGlyph(name)
            ) {
                unhydratedOrHidden.push(name);
            } else {
                hydrated.push(name);
            }
        }
        const blockers = hydrated.length
            ? (window.patchSyncEngine?.listSparseWriteBlockers?.(hydrated) ??
              [])
            : [];
        const seedNames = [...new Set([...unhydratedOrHidden, ...blockers])];
        if (!seedNames.length) {
            return;
        }
        try {
            if (
                window.fontManager?.usesLocalSparseHydration?.() ??
                window.fontManager?.isLocalSparseFont?.()
            ) {
                await window.fontManager.ensureSparseHydration?.({
                    glyphNames: seedNames,
                    purpose: 'ui'
                });
            } else {
                await window.cloudPlugin?.hydrateOverviewGlyphs?.(seedNames);
            }
            this.reconcileTileHydration();
        } catch (error) {
            const message =
                error instanceof Error ? error.message : String(error);
            console.error('[GlyphOverview] Failed to hydrate glyphs:', message);
        }
    }

    private initTileContextMenu(): void {
        if (!this.container) {
            return;
        }

        this.tileContextMenu = createBackdropTippyMenu(this.container, {
            backdropClass: 'glyph-overview-tile-context-menu-backdrop',
            content: this.createTileContextMenuHtml(),
            getReferenceClientRect: null as any,
            onCreate: (instance) => {
                instance.popper.addEventListener('click', (event) => {
                    const menuItem = (
                        event.target as HTMLElement | null
                    )?.closest('.plugin-menu-item');
                    if (
                        !menuItem ||
                        menuItem.classList.contains('disabled') ||
                        menuItem.classList.contains('plugin-menu-item-disabled')
                    ) {
                        return;
                    }
                    const action = menuItem.getAttribute('data-action');
                    instance.hide();
                    if (action === 'insert-as-unicode') {
                        this.insertSelectedGlyphsAsUnicode();
                    } else if (action === 'hydrate-glyphs') {
                        void this.hydrateSelectedUnhydratedGlyphs();
                    } else if (action === 'rename-glyphs') {
                        window.renameGlyphsDialog?.open();
                    } else if (action === 'delete-glyphs') {
                        window.deleteGlyphsDialog?.open();
                    } else if (action === 'duplicate-glyphs') {
                        this.duplicateSelectedGlyphs();
                    } else if (action === 'convert-to-ccmp') {
                        void this.convertSelection('ccmp');
                    } else if (action === 'convert-to-components') {
                        void this.convertSelection('materialized');
                    }
                });
            },
            onShown: (instance) => {
                const menu = instance.popper.querySelector('.plugin-menu');
                if (!menu) return;
                setupMenuKeyboardNav(menu);
            }
        });

        this.container.addEventListener('contextmenu', (event) => {
            const target = event.target as HTMLElement | null;
            const tileElement = target?.closest(
                '.glyph-tile'
            ) as HTMLElement | null;
            if (!tileElement || !this.tileContextMenu) {
                return;
            }

            event.preventDefault();
            event.stopPropagation();

            const glyphId = tileElement.dataset.glyphId;
            if (!glyphId) {
                return;
            }

            const tile = this.tiles.get(glyphId);
            if (!tile) {
                return;
            }

            // Right-click on an unselected tile selects it alone; keep
            // multi-selection when right-clicking an already-selected tile.
            if (!tile.selected) {
                this.clearSelection(false);
                this.selectTile(glyphId, false);
                this.flushSelectionUi();
                this.lastClickedGlyphId = glyphId;
                this.keyboardAnchorGlyphId = glyphId;
            }

            const selectedNames = this.getSelectedGlyphNames();
            const canAct =
                !!window.fontManager?.currentFont && selectedNames.length > 0;
            const hasUnhydrated =
                selectedNames.some(
                    (name) => !this.isGlyphResidentForEdit(name)
                ) || !this.canEditSparseGlyphs(selectedNames);
            const isCloud =
                window.fontManager?.currentFont?.sourcePlugin?.getId?.() ===
                'cloud';
            const isLocalSparse =
                (window.fontManager?.usesLocalSparseHydration?.() ??
                    window.fontManager?.isLocalSparseFont?.()) === true;
            const canHydrate =
                selectedNames.some((name) => this.needsSparseDownload(name)) &&
                (isCloud || isLocalSparse);
            const point = { x: event.clientX, y: event.clientY };
            void this.presentTileContextMenu(
                canAct,
                canHydrate,
                hasUnhydrated,
                selectedNames,
                point
            );
        });
    }

    private async presentTileContextMenu(
        canAct: boolean,
        canHydrate: boolean,
        hasUnhydrated: boolean,
        selectedNames: string[],
        point: { x: number; y: number }
    ): Promise<void> {
        if (!this.tileContextMenu) {
            return;
        }
        const request = ++this.contextMenuRequest;
        const canMutate = canAct && !hasUnhydrated;
        let offer: CompositionOffer | null = null;
        if (canMutate) {
            const { loadCompositionOffer } =
                await import('./skills/composition-conversion');
            offer = await loadCompositionOffer(selectedNames);
        }
        if (request !== this.contextMenuRequest || !this.tileContextMenu) {
            return;
        }
        this.tileContextMenu.hide();
        this.tileContextMenu.setContent(
            this.createTileContextMenuHtml(
                canAct,
                canHydrate,
                hasUnhydrated,
                offer,
                selectedNames.length
            )
        );
        this.tileContextMenu.setProps({
            getReferenceClientRect: () => ({
                width: 0,
                height: 0,
                top: point.y,
                bottom: point.y,
                left: point.x,
                right: point.x,
                x: point.x,
                y: point.y,
                toJSON: () => ({})
            })
        });
        this.tileContextMenu.show();
    }

    private async convertSelection(
        output: 'ccmp' | 'materialized'
    ): Promise<void> {
        const font = window.currentFontModel;
        if (!font) {
            return;
        }
        const names = this.getSelectedGlyphNames();
        const { loadCompositionOffer, convertSelectedGlyphs } =
            await import('./skills/composition-conversion');
        const offer = await loadCompositionOffer(names);
        if (window.currentFontModel !== font) {
            return;
        }
        const targets = output === 'ccmp' ? offer.toCcmp : offer.toComponents;
        const drawn =
            output === 'ccmp'
                ? offer.outlinesLostByCcmp
                : offer.outlinesLostByComponents;
        if (!targets.length) {
            return;
        }
        if (drawn.length) {
            const { showProceedDialog } = await import('./ui/confirm-dialog');
            const proceed = await showProceedDialog(
                output === 'ccmp' ? 'Convert to ccmp' : 'Convert to Components',
                `Replace the outlines of ${formatNameList(drawn)}?`
            );
            if (!proceed || window.currentFontModel !== font) {
                return;
            }
        }
        let kept: string[];
        try {
            kept = await convertSelectedGlyphs(targets, output);
        } catch (error) {
            reportRefusedEdit(error);
            return;
        }
        if (kept.length) {
            const { showProceedDialog: showKept } =
                await import('./ui/confirm-dialog');
            await showKept(
                'Kept glyphs',
                `${formatNameList(kept)} stayed in the font because another glyph, feature, or kerning pair uses them.`
            );
        }
    }

    private createTileContextMenuHtml(
        canAct = true,
        canHydrate = false,
        hasUnhydrated = false,
        offer: CompositionOffer | null = null,
        selectedCount = 0
    ): string {
        const canMutate = canAct && !hasUnhydrated;
        const actionMenuItem = (
            action: string,
            icon: string,
            label: string,
            shortcut?: string,
            disabled = false
        ) => {
            const disabledClass = disabled
                ? ' disabled plugin-menu-item-disabled'
                : '';
            const disabledAttr = disabled ? ' aria-disabled="true"' : '';
            const shortcutHtml = shortcut
                ? keyboardShortcutHtml(shortcut, 'plugin-menu-shortcut')
                : '';
            return `
                <div class="plugin-menu-item${disabledClass}" data-action="${action}"${disabledAttr}>
                    <span class="material-symbols-outlined">${icon}</span>
                    <span>${label}</span>
                    ${shortcutHtml}
                </div>`;
        };
        const isLocalSparse =
            (window.fontManager?.usesLocalSparseHydration?.() ??
                window.fontManager?.isLocalSparseFont?.()) === true;
        return `
            <div class="plugin-menu">
                ${
                    canHydrate
                        ? actionMenuItem(
                              'hydrate-glyphs',
                              isLocalSparse ? 'download' : 'cloud_download',
                              isLocalSparse
                                  ? 'Load Glyph(s)'
                                  : 'Download Glyph(s)'
                          )
                        : ''
                }
                ${
                    this.getSelectedGlyphUnicodeText().length > 0
                        ? actionMenuItem(
                              'insert-as-unicode',
                              'text_fields',
                              'Insert as Unicode',
                              'Alt + Double-click'
                          )
                        : ''
                }
                ${conversionMenuItem(
                    'convert-to-ccmp',
                    'ccmp',
                    offer?.toCcmp.length || 0,
                    offer?.ccmpReason || null,
                    canMutate,
                    selectedCount
                )}
                ${conversionMenuItem(
                    'convert-to-components',
                    'Components',
                    offer?.toComponents.length || 0,
                    offer?.componentsReason || null,
                    canMutate,
                    selectedCount
                )}
                ${actionMenuItem(
                    'duplicate-glyphs',
                    'content_copy',
                    'Duplicate Glyph(s)',
                    '⌘D',
                    !canMutate
                )}
                ${actionMenuItem(
                    'rename-glyphs',
                    'edit',
                    'Rename Glyph(s)…',
                    `⌘${MENU_SHIFT_SYMBOL}F`,
                    !canMutate
                )}
                ${actionMenuItem(
                    'delete-glyphs',
                    'delete',
                    'Delete Glyph(s)',
                    '⌫',
                    !canMutate
                )}
            </div>
        `;
    }

    private handleTileClick(glyphId: string, event: MouseEvent): void {
        const tile = this.tiles.get(glyphId);
        if (!tile) return;

        // Track this glyph as the last clicked (for keyboard navigation reference)
        this.lastClickedGlyphId = glyphId;
        // Also set as keyboard anchor for shift+keyboard selection
        this.keyboardAnchorGlyphId = glyphId;

        if (event.shiftKey) {
            // Shift+click: range selection
            this.handleRangeSelection(glyphId);
        } else if (event.metaKey || event.ctrlKey) {
            // Cmd/Ctrl+click: toggle selection
            this.toggleSelection(glyphId);
        } else {
            // Regular click: select only this tile
            this.clearSelection(false);
            this.selectTile(glyphId, false);
            this.flushSelectionUi();
        }
    }

    private shouldRestoreSelectionForDoubleClick(glyphId: string): boolean {
        const maxDelayMs = 500;
        return (
            this.preDoubleClickGlyphId === glyphId &&
            Date.now() - this.preDoubleClickTimestamp <= maxDelayMs
        );
    }

    private applySelectionByGlyphIds(glyphIds: string[]): void {
        const selectedSet = new Set(glyphIds);
        this.tiles.forEach((tile) => {
            const shouldBeSelected = selectedSet.has(tile.glyphId);
            if (tile.selected === shouldBeSelected) {
                return;
            }

            tile.selected = shouldBeSelected;
            tile.element.classList.toggle('selected', shouldBeSelected);
        });
        this.updateSelectedGlyphGroups();
    }

    public getSelectedGlyphNames(): string[] {
        return Array.from(this.tiles.values())
            .filter((tile) => tile.selected)
            .map((tile) => tile.glyphName);
    }

    public selectGlyphsByNames(
        names: string[],
        scheduleReveal: boolean = true
    ): void {
        const nameSet = new Set(
            names.filter((name) => typeof name === 'string' && name.length > 0)
        );
        this.clearSelection(false);
        const selectedIds: string[] = [];
        this.tiles.forEach((tile) => {
            if (!nameSet.has(tile.glyphName)) {
                return;
            }
            this.selectTile(tile.glyphId, false);
            selectedIds.push(tile.glyphId);
        });
        this.flushSelectionUi();
        if (selectedIds.length > 0) {
            this.lastClickedGlyphId = selectedIds[selectedIds.length - 1];
            this.keyboardAnchorGlyphId = this.lastClickedGlyphId;
            if (scheduleReveal) {
                this.scheduleGlyphIdsReveal(selectedIds);
            }
        }
    }

    /**
     * Select by name and keep revealing across post-sync layout frames.
     * Safe to call before tiles exist — names stay pending until sync.
     * Clears the prior selection immediately so we never scroll to old tiles.
     */
    public selectAndRevealGlyphNames(names: string[]): void {
        const cleaned = names.filter(
            (name) => typeof name === 'string' && name.length > 0
        );
        if (cleaned.length === 0) {
            return;
        }
        this.clearSelection(false);
        this.pendingSelectGlyphNames = cleaned;
        if (this.applyPendingGlyphSelection()) {
            this.forceRevealSelectedGlyphs();
        } else if (this.selectionUiFlushPending) {
            this.flushSelectionUi();
        }
    }

    /**
     * Hard reveal for paste/duplicate: center the new glyphs. Lines mode uses
     * index math (ignores stale DOM); grid mode uses mounted-tile geometry
     * because the variant grid is not a flat flow.
     */
    private forceRevealSelectedGlyphs(): void {
        const selectedIds = this.getSelectedGlyphs();
        if (!selectedIds.length) {
            this.pendingForceRevealGlyphId = null;
            return;
        }
        const targetId = selectedIds[0];
        if (
            this.viewMode !== 'grid' &&
            !this.visibleGlyphIds.includes(targetId)
        ) {
            this.pendingForceRevealGlyphId = targetId;
            return;
        }
        this.pendingForceRevealGlyphId = null;
        const generation = ++this.forceRevealGeneration;
        const reveal = () => {
            if (generation !== this.forceRevealGeneration) {
                return;
            }

            const tile = this.tiles.get(selectedIds[0]);
            if (
                tile?.element.isConnected &&
                typeof tile.element.scrollIntoView === 'function'
            ) {
                // Let the browser resolve the real scroll container and tile
                // geometry after layout. Manual index/row estimates are only
                // reliable for virtualized, unmounted lines tiles.
                tile.element.scrollIntoView({
                    block: 'center',
                    inline: 'nearest'
                });
                return;
            }

            this.scrollToGlyphId(selectedIds[0], true);
        };
        reveal();
        requestAnimationFrame(() => {
            reveal();
            requestAnimationFrame(reveal);
        });
    }

    private scheduleSelectedGlyphsReveal(): void {
        this.scheduleGlyphIdsReveal(this.getSelectedGlyphs());
    }

    protected override onVisibleGlyphIdsUpdated(): void {
        if (
            this.pendingForceRevealGlyphId &&
            this.visibleGlyphIds.includes(this.pendingForceRevealGlyphId) &&
            this.getSelectedGlyphs().includes(this.pendingForceRevealGlyphId)
        ) {
            this.forceRevealSelectedGlyphs();
        }
    }

    /**
     * Reveal immediately, then again after one and two animation frames so
     * post-sync DOM reorder / scrollHeight updates cannot leave selection hidden.
     */
    private scheduleGlyphIdsReveal(glyphIds: string[]): void {
        if (!glyphIds.length) {
            return;
        }
        const generation = ++this.selectionRevealGeneration;
        const ids = [...glyphIds];
        const reveal = () => {
            if (generation !== this.selectionRevealGeneration) {
                return;
            }
            this.ensureGlyphIdsInView(ids, false);
        };
        reveal();
        requestAnimationFrame(() => {
            reveal();
            requestAnimationFrame(reveal);
        });
    }

    /**
     * Select glyphs after the next overview rebuild (or immediately if tiles exist).
     */
    public queueSelectGlyphsByNames(names: string[]): void {
        this.selectAndRevealGlyphNames(names);
    }

    private applyPendingGlyphSelection(): boolean {
        if (!this.pendingSelectGlyphNames?.length) {
            return false;
        }
        const nameSet = new Set(this.pendingSelectGlyphNames);
        // Wait until every requested glyph exists — "any present" cleared pending
        // too early on multi-glyph pastes and skipped later reveals.
        const allPresent = [...nameSet].every((name) =>
            Array.from(this.tiles.values()).some(
                (tile) => tile.glyphName === name
            )
        );
        if (!allPresent) {
            return false;
        }
        this.selectGlyphsByNames(this.pendingSelectGlyphNames, false);
        this.pendingSelectGlyphNames = null;
        return true;
    }

    /**
     * Duplicate selected overview glyphs with Glyphs-style .001 names.
     * Direct model clone — not clipboard copy/paste.
     */
    public duplicateSelectedGlyphs(): Array<{ name: string }> {
        const names = this.getSelectedGlyphNames();
        if (names.length === 0) {
            return [];
        }
        const hasUnhydrated =
            names.some((name) => !this.isGlyphHydrated(name)) ||
            !this.canEditSparseGlyphs(names);
        if (hasUnhydrated) {
            reportRefusedEdit(
                new Error(
                    'Duplicating has to wait until the selected glyphs are loaded.'
                )
            );
            return [];
        }
        const fontModel =
            window.fontManager?.currentFont?.fontModel ??
            window.currentFontModel;
        if (!fontModel?.duplicateGlyphs) {
            return [];
        }
        let created: Array<{ name: string }>;
        try {
            created = fontModel.duplicateGlyphs(names) || [];
        } catch (error) {
            reportRefusedEdit(error);
            return [];
        }
        const createdNames = created
            .map((glyph: { name?: string }) => glyph?.name)
            .filter((name: string | undefined): name is string => !!name);
        if (createdNames.length > 0) {
            this.queueSelectGlyphsByNames(createdNames);
        }
        return created;
    }

    private insertSelectedGlyphTokens(fallbackGlyphName?: string): void {
        const selectedGlyphNames = this.getSelectedGlyphNames();
        const glyphNamesToInsert =
            selectedGlyphNames.length > 0
                ? selectedGlyphNames
                : fallbackGlyphName
                  ? [fallbackGlyphName]
                  : [];

        if (!glyphNamesToInsert.length) {
            return;
        }

        const tokenText = glyphNamesToInsert
            .map((glyphName) => `/${glyphName}`)
            .join(' ');
        this.insertExplicitGlyphTokenText(`${tokenText} `);
    }

    private insertGlyphToken(glyphName: string): void {
        this.insertExplicitGlyphTokenText(`/${glyphName} `);
    }

    /** Return Unicode characters for selected glyphs that have valid codepoints. */
    private getSelectedGlyphUnicodeText(): string {
        return this.getSelectedGlyphNames()
            .flatMap((glyphName) => {
                const codepoints = this.getOverviewCodepoints(glyphName);
                return Array.isArray(codepoints) ? codepoints : [];
            })
            .filter(
                (codepoint): codepoint is number =>
                    Number.isInteger(codepoint) &&
                    codepoint >= 0 &&
                    codepoint <= 0x10ffff &&
                    (codepoint < 0xd800 || codepoint > 0xdfff)
            )
            .map((codepoint) => String.fromCodePoint(codepoint))
            .join('');
    }

    /** Insert selected encoded glyphs as Unicode characters at the text cursor. */
    private insertSelectedGlyphsAsUnicode(): void {
        const unicodeText = this.getSelectedGlyphUnicodeText();
        if (!unicodeText) {
            return;
        }

        const glyphCanvas = window.glyphCanvas;
        const textRunEditor = glyphCanvas?.textRunEditor;
        if (!textRunEditor) {
            console.warn(
                'Cannot insert Unicode text: textRunEditor unavailable'
            );
            return;
        }

        if (
            glyphCanvas?.outlineEditor?.active &&
            typeof textRunEditor.insertTextPreservingSelectedGlyph ===
                'function'
        ) {
            textRunEditor.insertTextPreservingSelectedGlyph(unicodeText);
        } else {
            textRunEditor.insertText(unicodeText);
        }
        console.log('Inserted Unicode text:', unicodeText);
    }

    private insertExplicitGlyphTokenText(tokenText: string): void {
        const glyphCanvas = window.glyphCanvas;
        const textRunEditor = glyphCanvas?.textRunEditor;
        if (!textRunEditor) {
            console.warn(
                '[GlyphOverview]',
                'Cannot insert explicit glyph token: textRunEditor unavailable'
            );
            return;
        }

        textRunEditor.insertText(tokenText);
        console.log(
            '[GlyphOverview]',
            'Inserted explicit glyph token text:',
            tokenText
        );
    }

    private handleRangeSelection(glyphId: string): void {
        const selectedGlyphs = this.getSelectedGlyphs();
        if (selectedGlyphs.length === 0) {
            // No previous selection, just select this one
            this.selectTile(glyphId);
            return;
        }

        // Find range between last selected and current
        const glyphArray = this.getVisibleGlyphIds();
        const lastSelected = [...selectedGlyphs]
            .reverse()
            .find((id) => glyphArray.includes(id));
        if (!lastSelected) return;
        const startIdx = glyphArray.indexOf(lastSelected);
        const endIdx = glyphArray.indexOf(glyphId);

        if (startIdx === -1 || endIdx === -1) return;

        const [from, to] =
            startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];

        for (let i = from; i <= to; i++) {
            this.selectTile(glyphArray[i], false);
        }
        this.flushSelectionUi();
    }

    private toggleSelection(glyphId: string): void {
        const tile = this.tiles.get(glyphId);
        if (!tile) return;

        if (tile.selected) {
            this.deselectTile(glyphId);
        } else {
            this.selectTile(glyphId);
        }
    }

    private selectTile(glyphId: string, notify: boolean = true): void {
        const tile = this.tiles.get(glyphId);
        if (!tile || tile.selected) return;

        tile.selected = true;
        tile.element.classList.add('selected');

        if (notify) {
            this.flushSelectionUi();
        } else {
            this.selectionUiFlushPending = true;
        }
    }

    private deselectTile(glyphId: string, notify: boolean = true): void {
        const tile = this.tiles.get(glyphId);
        if (!tile || !tile.selected) return;

        tile.selected = false;
        tile.element.classList.remove('selected');

        if (notify) {
            this.flushSelectionUi();
        } else {
            this.selectionUiFlushPending = true;
        }
    }

    private clearSelection(notify: boolean = true): void {
        this.tiles.forEach((tile) => {
            if (tile.selected) {
                tile.selected = false;
                tile.element.classList.remove('selected');
                this.selectionUiFlushPending = true;
            }
        });

        if (notify) {
            this.flushSelectionUi();
        }
    }

    private flushSelectionUi(): void {
        this.selectionUiFlushPending = false;
        this.updateSelectedGlyphGroups();
    }

    /**
     * Handle arrow key navigation for glyph selection
     * Navigates to adjacent glyphs based on visual grid layout
     * When shift is held, performs range selection from the anchor point
     */
    private handleArrowKeyNavigation(
        key: string,
        shiftKey: boolean = false
    ): void {
        const selectedGlyphs = this.getSelectedGlyphs();
        if (selectedGlyphs.length === 0) {
            const firstVisibleTile = this.findFirstVisibleTile();
            if (firstVisibleTile) {
                if (shiftKey) {
                    this.keyboardAnchorGlyphId = firstVisibleTile.glyphId;
                }
                this.selectTile(firstVisibleTile.glyphId);
                this.scrollToTile(firstVisibleTile.element);
            }
            return;
        }

        const currentGlyphId =
            key === 'ArrowLeft'
                ? selectedGlyphs[0]
                : key === 'ArrowRight'
                  ? selectedGlyphs[selectedGlyphs.length - 1]
                  : this.lastClickedGlyphId &&
                      selectedGlyphs.includes(this.lastClickedGlyphId)
                    ? this.lastClickedGlyphId
                    : selectedGlyphs[selectedGlyphs.length - 1];
        const visibleGlyphIds = this.getVisibleGlyphIds();
        if (!currentGlyphId || visibleGlyphIds.length === 0) return;

        let targetGlyphId: string | null = null;
        if (this.viewMode === 'grid') {
            targetGlyphId = this.getGridNavigationTarget(currentGlyphId, key);
        } else {
            const columns = this.getGridColumns();
            const currentIndex = visibleGlyphIds.indexOf(currentGlyphId);
            if (columns === 0 || currentIndex === -1) return;
            const deltas: Record<string, number> = {
                ArrowRight: 1,
                ArrowLeft: -1,
                ArrowDown: columns,
                ArrowUp: -columns
            };
            const targetIndex = currentIndex + (deltas[key] ?? 0);
            if (
                key in deltas &&
                targetIndex >= 0 &&
                targetIndex < visibleGlyphIds.length
            ) {
                targetGlyphId = visibleGlyphIds[targetIndex];
            }
        }

        const targetTile = targetGlyphId ? this.tiles.get(targetGlyphId) : null;
        if (!targetGlyphId || !targetTile) return;

        if (shiftKey) {
            this.handleKeyboardRangeSelection(targetGlyphId, visibleGlyphIds);
        } else {
            this.clearSelection(false);
            this.selectTile(targetGlyphId, false);
            this.flushSelectionUi();
            this.keyboardAnchorGlyphId = targetGlyphId;
        }

        this.lastClickedGlyphId = targetGlyphId;
        this.scrollToTile(targetTile.element);
    }

    private getGridNavigationTarget(
        currentGlyphId: string,
        key: string
    ): string | null {
        const position = this.findGridPosition(currentGlyphId);
        if (!position) return null;

        const { row, column } = position;

        if (key === 'ArrowRight' || key === 'ArrowLeft') {
            const step = key === 'ArrowRight' ? 1 : -1;
            for (
                let col = column + step;
                col >= 0 && col < this.gridColumnCount;
                col += step
            ) {
                const glyphId = this.gridRowsForNavigation[row]?.[col] ?? null;
                if (glyphId) {
                    return glyphId;
                }
            }

            const visibleGlyphIds = this.getVisibleGlyphIds();
            const currentIndex = visibleGlyphIds.indexOf(currentGlyphId);
            if (currentIndex === -1) return null;
            const fallbackIndex =
                key === 'ArrowRight' ? currentIndex + 1 : currentIndex - 1;
            return visibleGlyphIds[fallbackIndex] ?? null;
        }

        const rowStep = key === 'ArrowDown' ? 1 : -1;
        for (
            let targetRow = row + rowStep;
            targetRow >= 0 && targetRow < this.gridRowsForNavigation.length;
            targetRow += rowStep
        ) {
            const glyphId =
                this.gridRowsForNavigation[targetRow]?.[column] ?? null;
            if (glyphId) {
                return glyphId;
            }
        }

        return null;
    }

    private findGridPosition(
        glyphId: string
    ): { row: number; column: number } | null {
        for (let row = 0; row < this.gridRowsForNavigation.length; row++) {
            const column = this.gridRowsForNavigation[row].indexOf(glyphId);
            if (column !== -1) {
                return { row, column };
            }
        }
        return null;
    }

    /**
     * Handle range selection for keyboard navigation (shift+arrow keys)
     * Selects all glyphs between the anchor and target, following the linear order
     * (like text selection: goes along the line, then wraps to next line)
     */
    private handleKeyboardRangeSelection(
        targetGlyphId: string,
        visibleGlyphIds: string[]
    ): void {
        // If no anchor is set, use the last clicked glyph or first selected
        if (!this.keyboardAnchorGlyphId) {
            const selectedGlyphs = this.getSelectedGlyphs();
            if (selectedGlyphs.length > 0) {
                this.keyboardAnchorGlyphId = selectedGlyphs[0];
            } else {
                // No anchor and no selection, just select the target
                this.selectTile(targetGlyphId);
                this.keyboardAnchorGlyphId = targetGlyphId;
                return;
            }
        }

        const anchorIndex = visibleGlyphIds.indexOf(this.keyboardAnchorGlyphId);
        const targetIndex = visibleGlyphIds.indexOf(targetGlyphId);

        if (anchorIndex === -1 || targetIndex === -1) return;

        // Clear current selection
        this.clearSelection(false);

        // Select all glyphs between anchor and target (inclusive)
        const [from, to] =
            anchorIndex < targetIndex
                ? [anchorIndex, targetIndex]
                : [targetIndex, anchorIndex];

        for (let i = from; i <= to; i++) {
            this.selectTile(visibleGlyphIds[i], false);
        }
        this.flushSelectionUi();
    }

    /**
     * Update the filter manager with groups of currently selected glyphs
     */
    public updateSelectedGlyphGroups(): void {
        if (!this.activeFilterResults) {
            // No filter active, nothing to update
            if (window.glyphOverviewFilterManager) {
                window.glyphOverviewFilterManager.updateSelectedGlyphGroups(
                    new Set()
                );
            }
            this.schedulePropertyPanelUpdate();
            return;
        }

        // Build set of all groups that selected glyphs belong to
        const selectedGroups = new Set<string>();

        this.tiles.forEach((tile) => {
            if (tile.selected) {
                const result = this.activeFilterResults!.get(tile.glyphName);
                if (result && result.groups) {
                    result.groups.forEach((group) => selectedGroups.add(group));
                }
            }
        });

        // Notify filter manager
        if (window.glyphOverviewFilterManager) {
            window.glyphOverviewFilterManager.updateSelectedGlyphGroups(
                selectedGroups
            );
        }
        this.schedulePropertyPanelUpdate();
    }

    /**
     * Coalesce property-panel rebuilds to one animation frame. During an active
     * drag-select, defer until mouseup so selection stays responsive.
     */
    private schedulePropertyPanelUpdate(): void {
        if (this.dragSelection.kind === 'dragging') {
            this.dragSelection.propertyPanelDeferred = true;
            return;
        }

        if (this.propertyPanelUpdateRafId !== null) {
            return;
        }

        if (typeof window.requestAnimationFrame !== 'function') {
            this.updatePropertyPanel();
            return;
        }

        this.propertyPanelUpdateRafId = window.requestAnimationFrame(() => {
            this.propertyPanelUpdateRafId = null;
            this.updatePropertyPanel();
        });
    }

    private flushDeferredPropertyPanelUpdate(
        propertyPanelDeferred: boolean = false
    ): void {
        if (this.propertyPanelUpdateRafId !== null) {
            window.cancelAnimationFrame(this.propertyPanelUpdateRafId);
            this.propertyPanelUpdateRafId = null;
        }
        if (propertyPanelDeferred || this.selectionUiFlushPending) {
            if (this.selectionUiFlushPending) {
                this.flushSelectionUi();
                return;
            }
        }
        this.updatePropertyPanel();
    }

    private getActiveOverviewPropertyInputState(): OverviewPropertyInputState | null {
        return getActivePropertyPanelInputState(this.propertyPanel);
    }

    private restoreActiveOverviewPropertyInput(
        activeInputState: OverviewPropertyInputState | null
    ): void {
        restoreActivePropertyPanelInput(this.propertyPanel, activeInputState);
    }

    private getSelectedGlyphModel(): {
        name: string;
        codepoints?: number[];
    } | null {
        const selectedNames = this.getSelectedGlyphNames();
        if (selectedNames.length !== 1) {
            return null;
        }

        const glyphName = selectedNames[0];
        const codepoints = this.getOverviewCodepoints(glyphName);
        const fontModel = window.currentFontModel;
        const glyph =
            typeof fontModel?.findGlyph === 'function'
                ? fontModel.findGlyph(glyphName)
                : fontModel?.glyphs?.find(
                      (candidate: { name?: string }) =>
                          candidate.name === glyphName
                  );
        if (!glyph) {
            return {
                name: glyphName,
                ...(codepoints.length ? { codepoints } : {})
            };
        }
        return {
            name: glyph.name || glyphName,
            codepoints: codepoints.length ? codepoints : glyph.codepoints
        };
    }

    private resolveOverviewStationId(): string | null {
        const selectedStationId =
            window.glyphCanvas?.textRunEditor?.selectedStationId;
        if (typeof selectedStationId === 'string' && selectedStationId) {
            return selectedStationId;
        }

        const stations = window.currentFontModel?.stations;
        if (!Array.isArray(stations) || stations.length === 0) {
            return null;
        }

        for (const station of stations) {
            const stationLocation = station?.location as
                Record<string, number> | undefined;
            if (
                locationsMatchWithinTolerance(
                    stationLocation,
                    this.currentLocation
                )
            ) {
                return station.id || null;
            }
        }

        return stations[0]?.id || null;
    }

    private resolveOverviewDrawingForGlyph(
        glyphName: string
    ): OverviewSidebearingDrawing | null {
        const fontModel = window.currentFontModel;
        if (!fontModel || typeof fontModel.findGlyph !== 'function') {
            return null;
        }

        const glyph = fontModel.findGlyph(glyphName);
        if (!glyph) {
            return null;
        }

        const stationId = this.resolveOverviewStationId();
        if (stationId && typeof glyph.findDrawingByStationId === 'function') {
            const stationDrawing = glyph.findDrawingByStationId(stationId);
            if (stationDrawing) {
                return stationDrawing;
            }
        }

        const drawings = Array.isArray(glyph.drawings) ? glyph.drawings : [];
        const defaultDrawing = drawings.find(
            (drawing: { station?: { type?: string } }) =>
                drawing?.station?.type === 'DefaultForMaster'
        );
        return defaultDrawing || drawings[0] || null;
    }

    private getSelectedOverviewDrawings(
        glyphNames: string[] = this.getSelectedGlyphNames()
    ): OverviewSidebearingDrawing[] {
        const drawings: OverviewSidebearingDrawing[] = [];
        for (const glyphName of glyphNames) {
            const drawing = this.resolveOverviewDrawingForGlyph(glyphName);
            if (drawing) {
                drawings.push(drawing);
            }
        }
        return drawings;
    }

    private getStoredSidebearingKey(
        drawing: OverviewSidebearingDrawing,
        side: SidebearingSide
    ): string | undefined {
        const parent =
            typeof drawing.parent === 'function' ? drawing.parent() : null;
        return (
            (side === 'left'
                ? drawing.leftMetricsKey || parent?.leftMetricsKey
                : drawing.rightMetricsKey || parent?.rightMetricsKey) ||
            undefined
        );
    }

    private getDirectSidebearingsFromDrawing(
        drawing: OverviewSidebearingDrawing,
        bboxCache: WeakMap<
            OverviewSidebearingDrawing,
            { lsb: number; rsb: number }
        >
    ): { lsb: number; rsb: number } {
        const cached = bboxCache.get(drawing);
        if (cached) {
            return cached;
        }

        let pair: { lsb: number; rsb: number };
        if (typeof drawing.getBoundingBox === 'function') {
            const bbox = drawing.getBoundingBox(false);
            const width = Number(drawing.width) || 0;
            if (!bbox) {
                pair = { lsb: 0, rsb: Math.round(width) };
            } else {
                pair = {
                    lsb: Math.round(bbox.minX),
                    rsb: Math.round(width - bbox.maxX)
                };
            }
        } else {
            // Fallback: drawing.lsb/rsb each recompute bbox independently.
            pair = {
                lsb: Number(drawing.lsb) || 0,
                rsb: Number(drawing.rsb) || 0
            };
        }
        bboxCache.set(drawing, pair);
        return pair;
    }

    /**
     * Build LSB/RSB panel summaries with early mixed-value exit and one shared
     * bbox per drawing when numeric sidebearings are needed.
     */
    private summarizeOverviewSidebearings(
        drawings: OverviewSidebearingDrawing[]
    ): {
        left: OverviewSidebearingSideSummary;
        right: OverviewSidebearingSideSummary;
    } {
        const bboxCache = new WeakMap<
            OverviewSidebearingDrawing,
            { lsb: number; rsb: number }
        >();

        const summarizeSide = (
            side: SidebearingSide
        ): OverviewSidebearingSideSummary => {
            if (drawings.length === 0) {
                return {
                    sharedDisplay: null,
                    sharedResolved: null,
                    allAutomatic: false,
                    anyError: false,
                    showAutoPlaceholder: false,
                    sampleState: null
                };
            }

            let sharedDisplay: string | null = null;
            let mixed = false;
            let allAutomatic = true;
            let showAutoPlaceholder = true;
            let anyError = false;
            let sampleState: OverviewSidebearingDisplayState | null = null;

            for (let index = 0; index < drawings.length; index++) {
                const drawing = drawings[index];
                const automaticDrawing = drawing.isAutomaticAlignedDrawing();
                if (!automaticDrawing) {
                    allAutomatic = false;
                }

                const storedKey = this.getStoredSidebearingKey(drawing, side);
                let displayedValue: string;
                let resolvedValue: number;
                let error: string | null = null;

                if (!storedKey && automaticDrawing) {
                    displayedValue = '';
                    // Avoid bbox for auto placeholders unless we need a shared
                    // resolved value later for a non-mixed single-path case.
                    resolvedValue = Number.NaN;
                } else if (storedKey) {
                    // Prefer the stored key string for display identity. Only
                    // resolve when we still have a shared candidate and need
                    // arrow-adjust / invalid state (after the loop for sample).
                    displayedValue = storedKey;
                    resolvedValue = Number.NaN;
                } else {
                    const pair = this.getDirectSidebearingsFromDrawing(
                        drawing,
                        bboxCache
                    );
                    displayedValue = String(
                        side === 'left' ? pair.lsb : pair.rsb
                    );
                    resolvedValue = side === 'left' ? pair.lsb : pair.rsb;
                }

                const showAutoPlaceholderForDrawing =
                    !storedKey && automaticDrawing;
                if (!showAutoPlaceholderForDrawing) {
                    showAutoPlaceholder = false;
                }

                if (sharedDisplay === null) {
                    sharedDisplay = displayedValue;
                    sampleState = {
                        displayedValue,
                        resolvedValue,
                        automaticDrawing,
                        showAutoPlaceholder: showAutoPlaceholderForDrawing,
                        error
                    };
                } else if (displayedValue !== sharedDisplay) {
                    mixed = true;
                    // Still finish the automatic/placeholder scan without more
                    // numeric bbox work when the display fingerprint already
                    // diverged.
                    for (let rest = index + 1; rest < drawings.length; rest++) {
                        if (!drawings[rest].isAutomaticAlignedDrawing()) {
                            allAutomatic = false;
                        }
                        if (
                            this.getStoredSidebearingKey(
                                drawings[rest],
                                side
                            ) ||
                            !drawings[rest].isAutomaticAlignedDrawing()
                        ) {
                            showAutoPlaceholder = false;
                        }
                    }
                    break;
                }
            }

            if (mixed) {
                return {
                    sharedDisplay: null,
                    sharedResolved: null,
                    allAutomatic,
                    anyError: false,
                    showAutoPlaceholder: false,
                    sampleState: null
                };
            }

            // Shared display: resolve metrics / bbox once on the sample drawing
            // for arrow-adjust and invalid marking.
            const sampleDrawing = drawings[0];
            if (sampleDrawing && sampleState) {
                const storedKey = this.getStoredSidebearingKey(
                    sampleDrawing,
                    side
                );
                if (storedKey) {
                    const resolution = sampleDrawing.resolveMetricsKey(side);
                    sampleState = {
                        ...sampleState,
                        resolvedValue:
                            resolution.value ??
                            this.getDirectSidebearingsFromDrawing(
                                sampleDrawing,
                                bboxCache
                            )[side === 'left' ? 'lsb' : 'rsb'],
                        error: resolution.error
                    };
                    anyError = Boolean(resolution.error);
                } else if (
                    !sampleState.showAutoPlaceholder &&
                    !Number.isFinite(sampleState.resolvedValue)
                ) {
                    const pair = this.getDirectSidebearingsFromDrawing(
                        sampleDrawing,
                        bboxCache
                    );
                    sampleState = {
                        ...sampleState,
                        resolvedValue: side === 'left' ? pair.lsb : pair.rsb
                    };
                }
            }

            return {
                sharedDisplay,
                sharedResolved: sampleState ? sampleState.resolvedValue : null,
                allAutomatic,
                anyError,
                showAutoPlaceholder:
                    showAutoPlaceholder && allAutomatic && sharedDisplay === '',
                sampleState
            };
        };

        return {
            left: summarizeSide('left'),
            right: summarizeSide('right')
        };
    }

    private createPropertyInputControl(options: {
        wrapperClass?: string;
        labelText: string;
        labelTitle: string;
        propertyField: string;
        disabled: boolean;
        value: string;
        placeholder?: string;
        labelExtra?: HTMLElement;
        kerningSide?: 'first' | 'second';
        sidebearingSide?: SidebearingSide;
    }): { wrapper: HTMLDivElement; input: HTMLInputElement } {
        const wrapper = document.createElement('div');
        wrapper.className = options.wrapperClass
            ? `glyph-property-control ${options.wrapperClass}`
            : 'glyph-property-control';

        const label = document.createElement('span');
        label.className = 'glyph-property-control-label';
        label.textContent = options.labelText;
        label.title = options.labelTitle;
        if (options.kerningSide)
            label.dataset.kerningSide = options.kerningSide;

        if (options.labelExtra) {
            const labelRow = document.createElement('div');
            labelRow.className = 'glyph-property-control-label-row';
            labelRow.append(label, options.labelExtra);
            wrapper.appendChild(labelRow);
        } else {
            wrapper.appendChild(label);
        }

        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'glyph-property-input';
        input.dataset.propertyField = options.propertyField;
        if (options.sidebearingSide) {
            input.dataset.sidebearingSide = options.sidebearingSide;
        }
        input.spellcheck = false;
        input.disabled = options.disabled;
        input.value = options.value;
        if (options.placeholder) input.placeholder = options.placeholder;
        wrapper.appendChild(input);

        return { wrapper, input };
    }

    updatePropertyPanel(): void {
        if (!this.propertyPanel) {
            return;
        }

        const activeInputState = this.getActiveOverviewPropertyInputState();
        this.glyphDataPopup?.destroy();
        this.glyphDataPopup = null;
        this.propertyPanel.textContent = '';
        this.propertyPanel.classList.remove('glyph-kerning-groups-panel');

        const content = document.createElement('div');
        content.className = 'glyph-property-panel-content';

        const selectedNames = this.getSelectedGlyphNames();
        const singleGlyph =
            selectedNames.length === 1 ? this.getSelectedGlyphModel() : null;
        const nameEditable = Boolean(singleGlyph);
        const sparseEditable = this.canEditSparseGlyphs(selectedNames);
        const unicodeEditable =
            nameEditable &&
            sparseEditable &&
            this.isGlyphHydrated(singleGlyph?.name || '');
        const drawings = this.getSelectedOverviewDrawings();
        const sidebearingSummary = this.summarizeOverviewSidebearings(drawings);
        const fontModel = window.currentFontModel;

        const { wrapper: nameControl, input: nameInput } =
            this.createPropertyInputControl({
                wrapperClass: 'glyph-overview-property-name',
                labelText: 'Name',
                labelTitle: 'Glyph name',
                propertyField: 'glyph-name',
                disabled: !nameEditable || !unicodeEditable,
                value: singleGlyph?.name || '',
                placeholder: selectedNames.length > 1 ? 'Multiple' : undefined
            });
        this.bindOverviewPropertyInput(nameInput, () => {
            this.commitOverviewGlyphName(nameInput.value);
        });

        const glyphDataButton = document.createElement('button');
        glyphDataButton.type = 'button';
        glyphDataButton.className =
            'glyph-property-info-btn material-symbols-outlined';
        glyphDataButton.textContent = 'info';
        glyphDataButton.title = 'Glyph data';
        glyphDataButton.setAttribute('aria-label', 'Show glyph data');
        glyphDataButton.disabled = !singleGlyph;
        const glyphDataName = singleGlyph?.name ?? null;
        this.glyphDataPopup = attachGlyphDataPopup(
            glyphDataButton,
            () => glyphDataName
        );

        const { wrapper: unicodeControl, input: unicodeInput } =
            this.createPropertyInputControl({
                wrapperClass: 'glyph-overview-property-unicode',
                labelText: 'Unicode',
                labelTitle: 'Unicode codepoints (comma-separated hex)',
                propertyField: 'glyph-unicode',
                disabled: !unicodeEditable,
                value:
                    selectedNames.length === 1
                        ? formatCodepointsHexList(singleGlyph?.codepoints)
                        : '',
                placeholder:
                    selectedNames.length > 1
                        ? 'Multiple'
                        : nameEditable
                          ? '0041, 00E4'
                          : undefined,
                labelExtra: glyphDataButton
            });
        this.bindOverviewPropertyInput(unicodeInput, () => {
            this.commitOverviewGlyphCodepoints(unicodeInput.value);
        });

        const sideEditable = drawings.length > 0 && sparseEditable;
        content.append(
            this.createOverviewSidebearingControl(
                'left',
                'LSB',
                sideEditable,
                sidebearingSummary.left
            ),
            nameControl,
            unicodeControl,
            this.createOverviewSidebearingControl(
                'right',
                'RSB',
                sideEditable,
                sidebearingSummary.right
            )
        );

        const startSide = buildEditViewKerningGroupSide(
            'second',
            selectedNames,
            fontModel?.second_kern_groups,
            false,
            fontModel
        );
        const endSide = buildEditViewKerningGroupSide(
            'first',
            selectedNames,
            fontModel?.first_kern_groups,
            false,
            fontModel
        );

        this.propertyPanel.classList.add('glyph-kerning-groups-panel');
        renderKerningGroupWidget(this.propertyPanel, {
            startSide,
            endSide,
            center: content,
            onSelectChip: (chip, anchorEl) => {
                if (chip.kind !== 'group') {
                    return;
                }
                const missingGlyphNames =
                    chip.pairSide === 'second'
                        ? startSide.missingGlyphNames
                        : endSide.missingGlyphNames;
                if (missingGlyphNames.length > 0) {
                    this.updateOverviewKerningGroupMembership(
                        chip.pairSide,
                        missingGlyphNames,
                        chip.name,
                        true
                    );
                    return;
                }
                this.promptAndAddOverviewKerningGroup(
                    chip.pairSide,
                    selectedNames,
                    formatKerningGroupKindLabel(chip.pairSide),
                    anchorEl,
                    chip.name
                );
            },
            onInspectChip: (chip, anchorEl) => {
                if (chip.kind !== 'group') {
                    return;
                }
                this.promptAndAddOverviewKerningGroup(
                    chip.pairSide,
                    selectedNames,
                    formatKerningGroupKindLabel(chip.pairSide),
                    anchorEl,
                    chip.name
                );
            },
            onRemoveChip: (chip) => {
                this.updateOverviewKerningGroupMembership(
                    chip.pairSide,
                    selectedNames,
                    chip.name,
                    false
                );
            },
            onAdd: (pairSide, glyphNames, anchorEl) => {
                this.promptAndAddOverviewKerningGroup(
                    pairSide,
                    glyphNames,
                    formatKerningGroupKindLabel(pairSide),
                    anchorEl
                );
            }
        });
        this.restoreActiveOverviewPropertyInput(activeInputState);
    }

    private createOverviewSidebearingControl(
        side: SidebearingSide,
        shortLabel: string,
        editable: boolean,
        summary: OverviewSidebearingSideSummary
    ): HTMLDivElement {
        const isMixed = editable && summary.sharedDisplay === null;
        const { wrapper, input } = this.createPropertyInputControl({
            labelText: shortLabel,
            labelTitle:
                side === 'left' ? 'Left sidebearing' : 'Right sidebearing',
            propertyField: `side-${side}`,
            kerningSide: side === 'left' ? 'second' : 'first',
            sidebearingSide: side,
            disabled: !editable,
            value: editable && !isMixed ? (summary.sharedDisplay ?? '') : '',
            placeholder: isMixed
                ? 'Multiple values'
                : editable && summary.showAutoPlaceholder
                  ? '=+0 or ==+0'
                  : undefined
        });

        if (isMixed) input.classList.add('glyph-property-input-mixed');
        if (summary.allAutomatic) {
            input.title =
                'Automatic drawings only accept =+/- or ==+/- sidebearing adjustments';
        }
        if (summary.anyError) input.classList.add('invalid');

        const arrowInputController =
            editable && !summary.allAutomatic
                ? new ArrowAdjustableTextInput({
                      input,
                      getValue: () => {
                          const trimmedValue = input.value.trim();
                          if (isPlainNumericInputValue(trimmedValue)) {
                              return Number(trimmedValue);
                          }
                          return (
                              summary.sharedResolved ??
                              summary.sampleState?.resolvedValue ??
                              Number.NaN
                          );
                      },
                      applyValue: (nextValue) => {
                          input.dataset.skipNextPropertyCommit = 'true';
                          void trackPendingCommit(
                              this.commitOverviewSidebearing(
                                  side,
                                  String(nextValue)
                              )
                          );
                      },
                      findReplacementInput: () =>
                          this.propertyPanel?.querySelector(
                              `.glyph-property-input[data-property-field="side-${side}"]`
                          ) as HTMLInputElement | null,
                      burstScope: () => this.getSelectedGlyphNames().join(',')
                  })
                : null;

        this.bindOverviewPropertyInput(input, () => {
            if (arrowInputController?.isApplyingStep) {
                return;
            }
            void trackPendingCommit(
                this.commitOverviewSidebearing(side, input.value)
            );
        });

        return wrapper;
    }

    private bindOverviewPropertyInput(
        input: HTMLInputElement,
        commit: () => void
    ): void {
        input.addEventListener('change', () => {
            if (input.dataset.skipNextPropertyCommit === 'true') {
                delete input.dataset.skipNextPropertyCommit;
                return;
            }
            commit();
        });
        input.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                this.updatePropertyPanel();
                input.blur();
                window.restoreFocusedViewDomFocus?.();
                return;
            }
            if (event.key === 'Enter') {
                event.preventDefault();
                input.dataset.skipNextPropertyCommit = 'true';
                commit();
                input.blur();
                window.restoreFocusedViewDomFocus?.();
            }
        });
    }

    private async commitOverviewSidebearing(
        side: SidebearingSide,
        rawValue: string
    ): Promise<void> {
        const fontBefore = window.currentFontModel;
        const openedFont = window.fontManager?.currentFont;
        const targetGlyphNames = this.getSelectedGlyphNames();
        if (!fontBefore || targetGlyphNames.length === 0) {
            this.updatePropertyPanel();
            return;
        }
        const trimmed = rawValue.trim();
        if (trimmed && !isPlainNumericInputValue(trimmed)) {
            if (
                window.fontManager?.usesLocalSparseHydration?.() ??
                window.fontManager?.isLocalSparseFont?.()
            ) {
                const missing =
                    window.patchSyncEngine?.listNonResidentMetricsKeyReferences?.(
                        trimmed
                    ) ?? [];
                if (missing.length > 0) {
                    await window.fontManager.ensureSparseHydration?.({
                        glyphNames: missing,
                        purpose: 'ui'
                    });
                }
                const stillMissing =
                    window.patchSyncEngine?.listNonResidentMetricsKeyReferences?.(
                        trimmed
                    ) ?? [];
                if (stillMissing.length > 0) {
                    showNotice(
                        `“${stillMissing[0]}” could not be loaded, so the metrics key was not changed.`
                    );
                    this.updatePropertyPanel();
                    return;
                }
            } else if (
                window.cloudPlugin?.prepareMetricsKeyInput &&
                !(await window.cloudPlugin.prepareMetricsKeyInput(trimmed))
            ) {
                this.updatePropertyPanel();
                return;
            }
        }
        if (
            window.currentFontModel !== fontBefore ||
            window.fontManager?.currentFont !== openedFont
        ) {
            this.updatePropertyPanel();
            return;
        }
        const drawings = this.getSelectedOverviewDrawings(targetGlyphNames);
        if (
            drawings.length === 0 ||
            !this.canEditSparseGlyphs(targetGlyphNames)
        ) {
            this.updatePropertyPanel();
            return;
        }

        window.fontManager?.setEditingCompileContext?.(
            'keyboard-sidebearing',
            null
        );

        const label = getSidebearingTransactionLabel(side);
        try {
            runBridgeTransaction(
                window.patchSyncEngine,
                label,
                null,
                {
                    compileChangeSource: 'keyboard-sidebearing',
                    compileEditType: null
                },
                () => {
                    for (const drawing of drawings) {
                        const resolution = drawing.applySidebearingInput(
                            side,
                            rawValue
                        );
                        if (resolution?.rejected) {
                            // The same key is refused for every drawing.
                            if (resolution.error) {
                                showNotice(resolution.error);
                            }
                            break;
                        }
                    }
                }
            );
        } catch (error) {
            reportRefusedEdit(error);
        }

        this.updatePropertyPanel();
    }

    private commitOverviewGlyphName(rawValue: string): void {
        const singleGlyph = this.getSelectedGlyphModel();
        const fontModel = window.currentFontModel;
        if (
            !singleGlyph ||
            !fontModel ||
            !this.canEditSparseGlyphs([singleGlyph.name])
        ) {
            this.updatePropertyPanel();
            return;
        }

        const oldName = singleGlyph.name;
        const newName = rawValue.trim();
        if (!newName || newName === oldName) {
            this.updatePropertyPanel();
            return;
        }

        const renames = new Map([[oldName, newName]]);
        const existingNames =
            typeof fontModel._allKnownGlyphNames === 'function'
                ? [...fontModel._allKnownGlyphNames()]
                : fontModel.glyphs?.map(
                      (glyph: { name?: string }) => glyph.name || ''
                  ) || [];
        const errors = getGlyphRenamePreflightErrors(renames, existingNames, {
            requireSourcesExist: true
        });
        if (errors.size > 0) {
            const nameInput = this.propertyPanel?.querySelector(
                '.glyph-property-input[data-property-field="glyph-name"]'
            ) as HTMLInputElement | null;
            if (nameInput) {
                nameInput.classList.add('invalid');
            }
            console.warn(
                'Could not rename glyph',
                errors.get(oldName) || 'Rename failed'
            );
            return;
        }

        try {
            this.pendingSelectGlyphNames = [newName];
            fontModel.renameGlyphs(renames);
        } catch (error) {
            console.error('Could not rename glyph', error);
            this.pendingSelectGlyphNames = null;
            reportRefusedEdit(error);
            this.updatePropertyPanel();
        }
    }

    private commitOverviewGlyphCodepoints(rawValue: string): void {
        const singleGlyph = this.getSelectedGlyphModel();
        const fontModel = window.currentFontModel;
        if (
            !singleGlyph ||
            !fontModel ||
            !this.canEditSparseGlyphs([singleGlyph.name])
        ) {
            this.updatePropertyPanel();
            return;
        }

        const parsed = parseCodepointsHexList(rawValue);
        if (parsed === null) {
            const unicodeInput = this.propertyPanel?.querySelector(
                '.glyph-property-input[data-property-field="glyph-unicode"]'
            ) as HTMLInputElement | null;
            if (unicodeInput) {
                unicodeInput.classList.add('invalid');
            }
            return;
        }

        const glyph =
            typeof fontModel.findGlyph === 'function'
                ? fontModel.findGlyph(singleGlyph.name)
                : null;
        if (!glyph) {
            this.updatePropertyPanel();
            return;
        }

        const previous = Array.isArray(glyph.codepoints)
            ? glyph.codepoints.filter(
                  (value: unknown): value is number =>
                      typeof value === 'number' && Number.isFinite(value)
              )
            : [];
        const next = parsed;
        if (
            previous.length === next.length &&
            previous.every((value, index) => value === next[index])
        ) {
            this.updatePropertyPanel();
            return;
        }

        try {
            runBridgeTransaction(
                window.patchSyncEngine,
                'Set glyph Unicode',
                null,
                {
                    compileChangeSource: 'font-info',
                    compileEditType: null
                },
                () => {
                    glyph.codepoints = next.length > 0 ? next : undefined;
                }
            );
        } catch (error) {
            reportRefusedEdit(error);
        }

        this.updatePropertyPanel();
    }

    private updateOverviewKerningGroupMembership(
        pairSide: KerningPairSide,
        glyphNames: string[],
        groupName: string,
        include: boolean
    ): void {
        const changed = commitKerningGroupMembershipEdit(
            window.currentFontModel,
            pairSide,
            glyphNames,
            groupName,
            include,
            () => this.updatePropertyPanel()
        );
        if (!changed) return;
        this.updatePropertyPanel();
    }

    private promptAndAddOverviewKerningGroup(
        pairSide: KerningPairSide,
        glyphNames: string[],
        sideTitle: string,
        anchorEl?: HTMLElement,
        currentGroupName?: string | null
    ): void {
        if (glyphNames.length === 0) {
            return;
        }
        const fontModel = window.currentFontModel;
        if (anchorEl && fontModel) {
            openKerningGroupPopover({
                anchor: anchorEl,
                fontModel,
                pairSide,
                sideLabel: sideTitle,
                glyphNames,
                currentGroupName: currentGroupName ?? null,
                replaceExisting: Boolean(currentGroupName),
                onChanged: () => this.updatePropertyPanel()
            });
            return;
        }

        const groupName = window.prompt(
            glyphNames.length === 1
                ? `Add ${glyphNames[0]} to ${sideTitle}`
                : `Add ${sideTitle}`
        );
        if (groupName === null) {
            return;
        }

        this.updateOverviewKerningGroupMembership(
            pairSide,
            glyphNames,
            groupName,
            true
        );
    }

    // Drag selection handlers
    private onMouseDown(e: MouseEvent): void {
        if (this.dragSelection.kind === 'dragging') {
            this.dragSelection.selectionBox.remove();
        }
        const rect = this.container!.getBoundingClientRect();
        this.dragSelection = {
            kind: 'pressed',
            startX: e.clientX - rect.left + this.container!.scrollLeft,
            startY: e.clientY - rect.top + this.container!.scrollTop
        };

        // Clear selection if no modifier key (but only if we're dragging, not clicking a tile)
        // We'll handle this in onMouseMove when we know it's actually a drag
    }

    private onMouseMove(e: MouseEvent): void {
        if (
            (this.dragSelection.kind !== 'pressed' &&
                this.dragSelection.kind !== 'dragging') ||
            !this.container
        ) {
            return;
        }

        const rect = this.container.getBoundingClientRect();
        const currentX = e.clientX - rect.left + this.container.scrollLeft;
        const currentY = e.clientY - rect.top + this.container.scrollTop;

        if (this.dragSelection.kind === 'pressed') {
            // Check if we've moved enough to consider this a drag (not just a click)
            const deltaX = Math.abs(currentX - this.dragSelection.startX);
            const deltaY = Math.abs(currentY - this.dragSelection.startY);
            if (deltaX <= 3 && deltaY <= 3) {
                return;
            }

            // Clear selection if no modifier key (now that we know it's a drag)
            if (!e.shiftKey && !e.metaKey && !e.ctrlKey) {
                this.clearSelection(false);
            }
            const selectionBox = document.createElement('div');
            selectionBox.style.position = 'absolute';
            selectionBox.style.border = '1px solid var(--accent-primary)';
            selectionBox.style.backgroundColor =
                'rgba(var(--accent-primary-rgb), 0.1)';
            selectionBox.style.pointerEvents = 'none';
            this.container.appendChild(selectionBox);
            this.dragSelection = {
                kind: 'dragging',
                startX: this.dragSelection.startX,
                startY: this.dragSelection.startY,
                selectionBox,
                tileRects: null,
                propertyPanelDeferred: false
            };
            this.ensureDragTileRectCache();
        }

        const { startX, startY, selectionBox } = this.dragSelection;
        const left = Math.min(startX, currentX);
        const top = Math.min(startY, currentY);
        const width = Math.abs(currentX - startX);
        const height = Math.abs(currentY - startY);

        selectionBox.style.left = `${left}px`;
        selectionBox.style.top = `${top}px`;
        selectionBox.style.width = `${width}px`;
        selectionBox.style.height = `${height}px`;

        // Update selection based on intersection with tiles
        this.updateDragSelection(left, top, width, height);
    }

    private onMouseUp(_e: MouseEvent): void {
        if (this.dragSelection.kind === 'dragging') {
            const { selectionBox, propertyPanelDeferred } = this.dragSelection;
            selectionBox.remove();
            const suppressed: DragSelectionState = {
                kind: 'suppress-next-click'
            };
            this.dragSelection = suppressed;
            queueMicrotask(() => {
                if (this.dragSelection === suppressed) {
                    this.dragSelection = { kind: 'idle' };
                }
            });
            this.flushDeferredPropertyPanelUpdate(propertyPanelDeferred);
        } else if (this.dragSelection.kind === 'pressed') {
            this.dragSelection = { kind: 'idle' };
            if (this.selectionUiFlushPending) {
                this.flushSelectionUi();
            }
        }
    }

    private ensureDragTileRectCache(): void {
        if (
            this.dragSelection.kind !== 'dragging' ||
            this.dragSelection.tileRects ||
            !this.container
        ) {
            return;
        }

        const containerRect = this.container.getBoundingClientRect();
        const scrollLeft = this.container.scrollLeft;
        const scrollTop = this.container.scrollTop;
        const rects: DragTileRect[] = [];

        this.tiles.forEach((tile) => {
            if (!tile.element.isConnected) {
                return;
            }
            const rect = tile.element.getBoundingClientRect();
            const left = rect.left - containerRect.left + scrollLeft;
            const top = rect.top - containerRect.top + scrollTop;
            rects.push({
                glyphId: tile.glyphId,
                left,
                top,
                right: left + rect.width,
                bottom: top + rect.height
            });
        });

        this.dragSelection.tileRects = rects;
    }

    private updateDragSelection(
        boxLeft: number,
        boxTop: number,
        boxWidth: number,
        boxHeight: number
    ): void {
        this.ensureDragTileRectCache();
        if (
            this.dragSelection.kind !== 'dragging' ||
            !this.dragSelection.tileRects
        ) {
            return;
        }

        const boxRight = boxLeft + boxWidth;
        const boxBottom = boxTop + boxHeight;
        let changed = false;

        for (const tileRect of this.dragSelection.tileRects) {
            const intersects = !(
                boxRight < tileRect.left ||
                boxLeft > tileRect.right ||
                boxBottom < tileRect.top ||
                boxTop > tileRect.bottom
            );

            if (!intersects) {
                continue;
            }

            const tile = this.tiles.get(tileRect.glyphId);
            if (!tile || tile.selected) {
                continue;
            }

            this.selectTile(tileRect.glyphId, false);
            changed = true;
        }

        if (changed) {
            this.selectionUiFlushPending = true;
            this.dragSelection.propertyPanelDeferred = true;
        }
    }

    /**
     * Show a filter error overlay instead of glyphs
     * @param pluginName - Name of the plugin that errored
     * @param error - Error message or object
     */
    /**
     * Show a filter error overlay instead of glyphs
     * @param pluginName - Name of the plugin that errored
     * @param error - Error message or object
     * @param lineOffset - Number of wrapper lines to subtract from line numbers (for user code errors)
     * @param filePath - Optional file path for user filters (to enable "Fix with AI" button)
     * @param pythonCode - Optional Python code that caused the error
     */
    private showFilterOverlay(options: {
        overlayClass: string;
        iconName: string;
        title: string;
        messageTag: 'pre' | 'div';
        messageClass: string;
        messageText: string;
    }): void {
        this.clearFilterError();

        const overlay = document.createElement('div');
        overlay.className = options.overlayClass;
        overlay.innerHTML =
            '<div class="glyph-overview-error-content">' +
            `<span class="material-symbols-outlined glyph-overview-error-icon">${options.iconName}</span>` +
            '<div class="glyph-overview-error-title"></div>' +
            `<${options.messageTag} class="${options.messageClass}"></${options.messageTag}>` +
            '</div>';
        overlay.querySelector('.glyph-overview-error-title')!.textContent =
            options.title;
        overlay.querySelector('.glyph-overview-error-message')!.textContent =
            options.messageText;
        this.errorOverlay = overlay;

        if (this.container) {
            this.container.style.display = 'none';
            this.container.parentElement?.appendChild(overlay);
        }
    }

    public showFilterError(
        pluginName: string,
        error: any,
        lineOffset: number = 0,
        _filePath?: string,
        _pythonCode?: string
    ): void {
        let errorText = '';
        if (error instanceof Error) {
            errorText = error.message;
            if (error.stack && error.constructor.name !== 'PythonError') {
                errorText += '\n\n' + error.stack;
            }
            if (
                error.constructor.name === 'PythonError' &&
                typeof window !== 'undefined' &&
                typeof window.cleanPythonTraceback === 'function'
            ) {
                errorText = window.cleanPythonTraceback(errorText, {
                    lineOffset,
                    skipExecFrames: true
                });
            }
        } else if (typeof error === 'string') {
            errorText = error;
        } else if (error?.toString) {
            errorText = error.toString();
        } else {
            errorText = JSON.stringify(error, null, 2);
        }

        this.showFilterOverlay({
            overlayClass: 'glyph-overview-error-overlay',
            iconName: 'error',
            title: `Filter “${pluginName}” Error`,
            messageTag: 'pre',
            messageClass: 'glyph-overview-error-message',
            messageText: errorText
        });
    }

    /**
     * Show a filter notice overlay (info, not error)
     * @param pluginName - Name of the plugin
     * @param message - Notice message to display
     * @param type - 'info' or 'warning'
     */
    public showFilterNotice(
        pluginName: string,
        message: string,
        type: 'info' | 'warning' = 'info'
    ): void {
        this.showFilterOverlay({
            overlayClass: `glyph-overview-error-overlay glyph-overview-notice-${type}`,
            iconName: type === 'warning' ? 'warning' : 'info',
            title: `Filter “${pluginName}”`,
            messageTag: 'div',
            messageClass:
                'glyph-overview-error-message glyph-overview-notice-message',
            messageText: message
        });
    }

    /**
     * Clear the filter error overlay and show tiles again
     */
    public clearFilterError(): void {
        if (this.errorOverlay) {
            this.errorOverlay.remove();
            this.errorOverlay = null;
        }
        if (this.container) {
            this.container.style.display = '';
        }
    }

    public destroy(): void {
        this.cancelChangedGlyphRefresh();
        this.clearTypeaheadBuffer();
        this.cancelFontModelSyncSchedule();
        this.overviewVisibilityObserver?.disconnect();
        this.overviewVisibilityObserver = null;
        this.pendingHiddenFontModelSync = false;
        this.pendingHiddenPropertyPanelUpdate = false;
        this.pendingHiddenGlyphSync = false;
        if (this.propertyPanelUpdateRafId !== null) {
            cancelAnimationFrame(this.propertyPanelUpdateRafId);
            this.propertyPanelUpdateRafId = null;
        }
        this.cancelHighlightScrollSync();
        this.contextMenuRequest += 1;
        if (this.tileContextMenu) {
            this.tileContextMenu.destroy();
            this.tileContextMenu = null;
        }
        if (this.glyphDataPopup) {
            this.glyphDataPopup.destroy();
            this.glyphDataPopup = null;
        }
        if (this.dragSelection.kind === 'dragging') {
            this.dragSelection.selectionBox.remove();
        }
        this.dragSelection = { kind: 'idle' };
        this.listenerAbortController.abort();
        super.destroy();
    }
}

export {
    OVERVIEW_TILE_GAP_PX,
    OVERVIEW_TILE_PADDING_PX,
    computeLinesModeTileLayout,
    overviewTileCanvasBackingBytes,
    type FilterResult
} from './glyph-overview-view';

// Export for use in overview-view
(window as any).GlyphOverview = GlyphOverview;
