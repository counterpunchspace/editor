// Overview View
// Handles overview view initialization with sidebar and glyph overview
// Note: glyphOverviewFilterManager is loaded via glyph-overview.ts bundle
// and available on window.glyphOverviewFilterManager

import { attachTopRowSidebarInterpolation } from './top-row-sidebar-interpolation';
import { listOverviewGlyphRecords } from './filesystem-plugins/cloud-glyph-catalog';
import { waitForNextAnimationFrame } from './yield-to-ui';

function timelineSpanStartSafe(
    stage: string,
    detail?: Record<string, unknown>
) {
    if (window.timelineSpanStart) {
        return window.timelineSpanStart(stage, detail);
    }

    const startMark = `cp:${stage}:${Date.now()}:start`;
    performance.mark(startMark);
    return startMark;
}

function timelineSpanEndSafe(spanId: string) {
    if (window.timelineSpanEnd) {
        window.timelineSpanEnd(spanId);
        return;
    }

    const endMark = `${spanId.replace(':start', ':end')}`;
    performance.mark(endMark);
    performance.measure('cp:overview.fallback', spanId, endMark);
}

console.log('[OverviewView]', 'overview-view.js loaded');

let glyphOverviewInstance: any = null;
let overviewMainContainer: HTMLElement | null = null;
let pendingInitialOpenSession: string | null = null;
let pendingInitialOpenStartedAt: number | null = null;
let pendingHiddenOverviewTilesDirty = false;
let pendingHiddenOverviewRenderDirty = false;
let pendingHiddenIdleHandle: number | null = null;
let pendingHiddenIdleKind: 'idle' | 'timeout' | null = null;
let pendingHiddenOverviewTileBuildPromise: Promise<unknown> | null = null;
let pendingVisibleRefreshHandle: number | null = null;
let pendingVisibleRefreshKind: 'raf' | 'timeout' | null = null;
let pendingVisibleRefreshSpanId: string | null = null;
let overviewFontEpoch = 0;
let initialRenderInProgress = false;
let queuedRenderRequest: {
    reason: string;
    openSessionId: string | null;
} | null = null;
let pendingFallbackAttempts = 0;
const maxFallbackAttempts = 4;

function isOverviewPaneHidden(): boolean {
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
    return overviewMainContainer?.style.display === 'none';
}

function cancelPendingHiddenOverviewIdleBuild(): void {
    if (pendingHiddenIdleHandle === null) return;
    const handle = pendingHiddenIdleHandle;
    const kind = pendingHiddenIdleKind;
    pendingHiddenIdleHandle = null;
    pendingHiddenIdleKind = null;
    if (kind === 'idle' && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(handle);
    } else {
        clearTimeout(handle);
    }
}

function cancelPendingVisibleOverviewRefresh(): void {
    if (pendingVisibleRefreshHandle !== null) {
        const handle = pendingVisibleRefreshHandle;
        const kind = pendingVisibleRefreshKind;
        pendingVisibleRefreshHandle = null;
        pendingVisibleRefreshKind = null;
        if (
            kind === 'raf' &&
            typeof window.cancelAnimationFrame === 'function'
        ) {
            window.cancelAnimationFrame(handle);
        } else {
            clearTimeout(handle);
        }
    }
    if (pendingVisibleRefreshSpanId !== null) {
        const staleSpanId = pendingVisibleRefreshSpanId;
        pendingVisibleRefreshSpanId = null;
        timelineSpanEndSafe(staleSpanId);
    }
}

function scheduleHiddenOverviewTileBuild(): void {
    cancelPendingHiddenOverviewIdleBuild();
    const scheduledEpoch = overviewFontEpoch;
    const runIdleBuild = () => {
        pendingHiddenIdleHandle = null;
        pendingHiddenIdleKind = null;
        if (scheduledEpoch !== overviewFontEpoch) return;
        if (!pendingHiddenOverviewTilesDirty) return;
        if (!glyphOverviewInstance || !window.currentFontModel?.glyphs) return;
        pendingHiddenOverviewTilesDirty = false;
        let buildPromise: Promise<unknown> | null = null;
        buildPromise = (async () => {
            try {
                if (scheduledEpoch !== overviewFontEpoch) return;
                await updateOverviewTiles();
            } finally {
                if (pendingHiddenOverviewTileBuildPromise === buildPromise) {
                    pendingHiddenOverviewTileBuildPromise = null;
                }
            }
        })();
        pendingHiddenOverviewTileBuildPromise = buildPromise;
    };
    if (typeof window.requestIdleCallback === 'function') {
        pendingHiddenIdleKind = 'idle';
        pendingHiddenIdleHandle = window.requestIdleCallback(runIdleBuild, {
            timeout: 2000
        });
    } else {
        pendingHiddenIdleKind = 'timeout';
        pendingHiddenIdleHandle = window.setTimeout(runIdleBuild, 1000);
    }
}

async function flushHiddenOverviewBeforeShow(reason: string): Promise<void> {
    cancelPendingHiddenOverviewIdleBuild();
    const epochAtStart = overviewFontEpoch;
    if (pendingHiddenOverviewTileBuildPromise) {
        await pendingHiddenOverviewTileBuildPromise;
    }
    if (epochAtStart !== overviewFontEpoch) {
        return;
    }
    const needsTiles = pendingHiddenOverviewTilesDirty;
    const needsRender = pendingHiddenOverviewRenderDirty;
    pendingHiddenOverviewTilesDirty = false;
    pendingHiddenOverviewRenderDirty = false;
    if (!glyphOverviewInstance || !window.currentFontModel?.glyphs) {
        return;
    }
    if (needsTiles) {
        glyphOverviewInstance.setOutlinePaintAllowed?.(false);
        await updateOverviewTiles();
        if (epochAtStart !== overviewFontEpoch) {
            return;
        }
    }
    if (needsTiles || needsRender || reason === 'view-opened') {
        await renderOverviewAndEmit(reason);
    }
}

function emitInitialRenderComplete(
    openSessionId: string,
    reason: string,
    glyphCount: number,
    renderDurationMs: number,
    totalElapsedMs: number | null,
    success: boolean
): void {
    window.dispatchEvent(
        new CustomEvent('overviewInitialRenderComplete', {
            detail: {
                openSessionId,
                reason,
                glyphCount,
                renderDurationMs,
                totalElapsedMs,
                success
            }
        })
    );
}

function resolveCurrentOverviewLocation(): Record<string, number> {
    // Prefer StateManager (URL restore source of truth) over live axes. Axes can
    // still hold the font default when a concurrent setFont stomps them after
    // restore; empty/default location would paint the font default implicitly.
    const stateLocation = window.stateManager?.editor_variation_location;
    const axesLocation = window.glyphCanvas?.axesManager?.variationSettings;
    const source =
        stateLocation && Object.keys(stateLocation).length > 0
            ? stateLocation
            : axesLocation && Object.keys(axesLocation).length > 0
              ? axesLocation
              : null;
    if (!source) return {};
    const resolvedLocation: Record<string, number> = {};
    for (const [tag, value] of Object.entries(source)) {
        resolvedLocation[tag] = Number(value);
    }
    return resolvedLocation;
}

function buildGlyphData() {
    return listOverviewGlyphRecords({
        fontJson: window.fontManager?.currentFont?.babelfontData,
        hydratedGlyphs: window.currentFontModel?.glyphs || []
    }).map((glyph) => ({
        id: glyph.id,
        name: glyph.name,
        codepoints: glyph.codepoints
    }));
}

async function updateOverviewTiles() {
    if (!glyphOverviewInstance) {
        return [];
    }

    const updateTilesSpanId = timelineSpanStartSafe('overview.updateTiles', {
        glyphCount: window.currentFontModel?.glyphs?.length || 0
    });
    const glyphData = buildGlyphData();
    try {
        if (typeof glyphOverviewInstance.syncGlyphs === 'function') {
            await glyphOverviewInstance.syncGlyphs(glyphData);
        } else {
            await glyphOverviewInstance.updateGlyphs(glyphData);
        }
    } finally {
        timelineSpanEndSafe(updateTilesSpanId);
    }
    return glyphData;
}

async function refreshFilterPlugins() {
    if (window.glyphOverviewFilterManager?.isLoaded()) {
        const refreshFiltersSpanId = timelineSpanStartSafe(
            'overview.refreshFilterPlugins'
        );
        try {
            await window.glyphOverviewFilterManager.refreshPlugins({
                deferCounts: true
            });
        } finally {
            timelineSpanEndSafe(refreshFiltersSpanId);
        }
    }
}

async function refreshOverviewSidebarForSettingsFolderAccessChange() {
    if (!window.glyphOverviewFilterManager) {
        return;
    }

    await window.glyphOverviewFilterManager.discoverUserFilters();
}

function scheduleFallbackRender(sessionId: string | null, delayMs = 1200) {
    if (!sessionId) {
        return;
    }

    setTimeout(async () => {
        if (
            pendingInitialOpenSession !== sessionId ||
            !glyphOverviewInstance ||
            initialRenderInProgress
        ) {
            return;
        }

        if (pendingFallbackAttempts >= maxFallbackAttempts) {
            glyphOverviewInstance?.setOutlinePaintAllowed?.(true);
            emitInitialRenderComplete(
                sessionId,
                'fontReady-fallback-exhausted',
                window.currentFontModel?.glyphs?.length || 0,
                0,
                pendingInitialOpenStartedAt !== null
                    ? performance.now() - pendingInitialOpenStartedAt
                    : null,
                false
            );
            pendingInitialOpenSession = null;
            pendingInitialOpenStartedAt = null;
            return;
        }

        pendingFallbackAttempts += 1;
        const success = await renderOverviewAndEmit(
            `fontReady-fallback-${pendingFallbackAttempts}`,
            sessionId
        );

        if (success && pendingInitialOpenSession === sessionId) {
            pendingInitialOpenSession = null;
            pendingInitialOpenStartedAt = null;
            return;
        }

        if (pendingInitialOpenSession === sessionId) {
            scheduleFallbackRender(sessionId, 1500);
        }
    }, delayMs);
}

async function renderOverviewAndEmit(
    reason: string,
    openSessionId: string | null = null
) {
    if (!glyphOverviewInstance) {
        return false;
    }

    if (initialRenderInProgress) {
        queuedRenderRequest = { reason, openSessionId };
        return false;
    }

    initialRenderInProgress = true;
    const renderOverviewSpanId = timelineSpanStartSafe(
        'overview.renderAndEmit',
        {
            reason,
            openSessionId,
            glyphCount: window.currentFontModel?.glyphs?.length || 0
        }
    );
    const renderStart = performance.now();
    let success = false;

    try {
        // Force the single open paint while the gate is still closed, then open
        // the gate for subsequent location-driven updates.
        await glyphOverviewInstance.renderGlyphOutlines(
            resolveCurrentOverviewLocation(),
            { force: true, invalidateSharedOutlines: true }
        );
        success = true;

        const renderDurationMs = performance.now() - renderStart;
        const totalElapsedMs =
            pendingInitialOpenStartedAt !== null
                ? performance.now() - pendingInitialOpenStartedAt
                : null;
        const glyphCount = window.currentFontModel?.glyphs?.length || 0;

        console.log(
            '[OverviewView]',
            `Overview rendered (${glyphCount} glyphs, reason: ${reason}, render: ${renderDurationMs.toFixed(2)}ms)`
        );

        // Apply the active filter before scrolling so visibility matches the
        // current glyph filter (URL edit-mode restore often marks the glyph
        // before overview tiles exist).
        await refreshFilterPlugins();

        // Capture deferred style/layout/paint work that lands after JS handlers
        // (common with very large tile counts).
        const settleSpanId = timelineSpanStartSafe(
            'overview.postMutationSettle',
            {
                reason,
                glyphCount
            }
        );
        await waitForNextAnimationFrame();
        await waitForNextAnimationFrame();
        timelineSpanEndSafe(settleSpanId);

        glyphOverviewInstance.syncActiveGlyphFocus?.({ forceScroll: true });
        glyphOverviewInstance.setOutlinePaintAllowed?.(true);

        if (openSessionId) {
            emitInitialRenderComplete(
                openSessionId,
                reason,
                glyphCount,
                renderDurationMs,
                totalElapsedMs,
                true
            );
        }
    } catch (error) {
        console.error('[OverviewView]', 'Failed to render glyphs:', error);
    } finally {
        if (!queuedRenderRequest) {
            glyphOverviewInstance?.setOutlinePaintAllowed?.(true);
        }
        timelineSpanEndSafe(renderOverviewSpanId);
        initialRenderInProgress = false;

        if (queuedRenderRequest) {
            const request = queuedRenderRequest;
            queuedRenderRequest = null;
            setTimeout(() => {
                void renderOverviewAndEmit(
                    request.reason,
                    request.openSessionId
                );
            }, 0);
        }
    }

    return success;
}

async function initOverviewView() {
    const overviewContent = document.querySelector(
        '#view-overview .view-content'
    ) as HTMLElement | null;
    if (overviewContent) {
        const mainContainer = document.createElement('div');
        overviewMainContainer = mainContainer;
        mainContainer.style.cssText =
            'display:flex;width:100%;height:100%;overflow:hidden';
        mainContainer.innerHTML =
            '<div id="overview-sidebar" class="view-sidebar view-sidebar-left"><div id="overview-filters"></div></div>' +
            '<div id="overview-main" style="flex:1;height:100%;position:relative;overflow:hidden;display:flex;flex-direction:column">' +
            '<div id="overview-group-legend" class="glyph-filter-legend" style="display:none"></div>' +
            '<div id="overview-glyph-container" style="flex:1;overflow:hidden;position:relative;min-height:0"></div>' +
            '<div id="overview-property-panel" class="glyph-property-panel"></div>' +
            '</div>';

        const filterSidebarContainer = mainContainer.querySelector(
            '#overview-filters'
        ) as HTMLElement;
        const groupLegendContainer = mainContainer.querySelector(
            '#overview-group-legend'
        ) as HTMLElement;
        const glyphContainer = mainContainer.querySelector(
            '#overview-glyph-container'
        ) as HTMLElement;
        const propertyPanel = mainContainer.querySelector(
            '#overview-property-panel'
        ) as HTMLElement;

        // Initialize glyph overview in the glyph container
        if (window.GlyphOverview) {
            glyphOverviewInstance = new window.GlyphOverview(glyphContainer);
            window.glyphOverviewInstance = glyphOverviewInstance;
            if (
                typeof glyphOverviewInstance.attachPropertyPanel === 'function'
            ) {
                glyphOverviewInstance.attachPropertyPanel(propertyPanel);
            }

            // Populate with current font glyphs if available and visible.
            // Outline paint waits for fontReady so startup location/state settle first.
            if (window.currentFontModel?.glyphs) {
                if (isOverviewPaneHidden()) {
                    pendingHiddenOverviewTilesDirty = true;
                    pendingHiddenOverviewRenderDirty = true;
                } else {
                    await updateOverviewTiles();
                }
            }
        } else {
            console.warn(
                '[OverviewView]',
                'GlyphOverview class not available yet'
            );
        }

        // Initialize filter manager with sidebar and glyph overview
        if (glyphOverviewInstance && window.glyphOverviewFilterManager) {
            window.glyphOverviewFilterManager.initialize(
                filterSidebarContainer,
                glyphOverviewInstance,
                groupLegendContainer
            );
        }

        overviewContent.appendChild(mainContainer);

        const overviewView = document.getElementById('view-overview');
        if (overviewView) {
            attachTopRowSidebarInterpolation(overviewView);

            let wasHidden: boolean | null = null;
            const updateVisibilityState = () => {
                const isCollapsed =
                    overviewView.classList.contains('collapsed-width');
                mainContainer.style.display = isCollapsed ? 'none' : 'flex';
                const isHidden = isOverviewPaneHidden();
                if (
                    wasHidden === true &&
                    !isHidden &&
                    glyphOverviewInstance &&
                    window.currentFontModel?.glyphs
                ) {
                    void flushHiddenOverviewBeforeShow('view-opened');
                }
                wasHidden = isHidden;
            };

            const observer = new MutationObserver((mutations) => {
                if (
                    mutations.some(
                        (m) =>
                            m.type === 'attributes' &&
                            (m.attributeName === 'class' ||
                                m.attributeName === 'style')
                    )
                ) {
                    updateVisibilityState();
                }
            });
            observer.observe(overviewView, {
                attributes: true,
                attributeFilter: ['class', 'style']
            });
            updateVisibilityState();
        }

        console.log('[OverviewView]', 'Overview view initialized with sidebar');
    } else {
        setTimeout(initOverviewView, 100);
    }
}

// Update glyph overview when font is ready (one tile rebuild + paint per open)
const queueOverviewRefresh = (
    spanId: string,
    reason: string,
    openSessionId: string | null,
    openedAt: number | null
) => {
    overviewFontEpoch += 1;
    const scheduledEpoch = overviewFontEpoch;
    cancelPendingVisibleOverviewRefresh();
    pendingInitialOpenSession = openSessionId;
    pendingInitialOpenStartedAt = openedAt;
    pendingFallbackAttempts = 0;

    // When the overview pane is hidden (for example opening directly in
    // Editing View), avoid blocking startup / bridgeMs with a full-font tile
    // rebuild + outline paint on the fontReady microtask. Mark it dirty, let
    // idle time warm the tile list, and always rebuild/render fresh on show.
    if (isOverviewPaneHidden()) {
        pendingHiddenOverviewTilesDirty = true;
        pendingHiddenOverviewRenderDirty = true;
        scheduleHiddenOverviewTileBuild();
        if (openSessionId) {
            emitInitialRenderComplete(
                openSessionId,
                `${reason}-deferred-hidden`,
                window.currentFontModel?.glyphs?.length || 0,
                0,
                openedAt !== null ? performance.now() - openedAt : null,
                true
            );
            pendingInitialOpenSession = null;
            pendingInitialOpenStartedAt = null;
        }
        glyphOverviewInstance?.setOutlinePaintAllowed?.(true);
        timelineSpanEndSafe(spanId);
        return;
    }

    cancelPendingHiddenOverviewIdleBuild();
    pendingHiddenOverviewTilesDirty = false;
    pendingHiddenOverviewRenderDirty = false;

    // Yield one frame / macrotask after `startupReleased` instead of running
    // synchronously on the `fontReady` microtask so the browser can paint and
    // service pending tasks before the overview builds tiles and outlines.
    pendingVisibleRefreshSpanId = spanId;
    const runVisibleRefresh = () => {
        pendingVisibleRefreshHandle = null;
        pendingVisibleRefreshKind = null;
        if (pendingVisibleRefreshSpanId === spanId) {
            pendingVisibleRefreshSpanId = null;
        }
        if (scheduledEpoch !== overviewFontEpoch) {
            timelineSpanEndSafe(spanId);
            return;
        }
        void (async () => {
            try {
                if (pendingHiddenOverviewTileBuildPromise) {
                    await pendingHiddenOverviewTileBuildPromise;
                }
                if (scheduledEpoch !== overviewFontEpoch) {
                    return;
                }
                if (glyphOverviewInstance && window.currentFontModel?.glyphs) {
                    glyphOverviewInstance.setOutlinePaintAllowed?.(false);

                    const glyphData = await updateOverviewTiles();
                    if (scheduledEpoch !== overviewFontEpoch) {
                        return;
                    }
                    const renderReason =
                        openSessionId !== null
                            ? `${reason}-open-session`
                            : `${reason}-no-session`;
                    const renderSuccess = await renderOverviewAndEmit(
                        renderReason,
                        openSessionId
                    );

                    if (
                        renderSuccess &&
                        openSessionId &&
                        pendingInitialOpenSession === openSessionId
                    ) {
                        pendingInitialOpenSession = null;
                        pendingInitialOpenStartedAt = null;
                    } else if (
                        !renderSuccess &&
                        pendingInitialOpenSession &&
                        !initialRenderInProgress
                    ) {
                        scheduleFallbackRender(pendingInitialOpenSession, 1200);
                    }

                    console.log(
                        '[OverviewView]',
                        `Updated glyph overview tiles (${glyphData.length})`
                    );
                }
            } finally {
                if (!initialRenderInProgress && !queuedRenderRequest) {
                    glyphOverviewInstance?.setOutlinePaintAllowed?.(true);
                }
                timelineSpanEndSafe(spanId);
            }
        })();
    };
    if (typeof window.requestAnimationFrame === 'function') {
        pendingVisibleRefreshKind = 'raf';
        pendingVisibleRefreshHandle =
            window.requestAnimationFrame(runVisibleRefresh);
    } else {
        pendingVisibleRefreshKind = 'timeout';
        pendingVisibleRefreshHandle = window.setTimeout(runVisibleRefresh, 0);
    }
};

window.addEventListener('fontReady', (event: Event) => {
    const detail =
        (event as CustomEvent<{ openSessionId?: string; openedAt?: number }>)
            .detail || {};

    console.log('[OverviewView]', 'Font ready, updating overview');
    const spanId = timelineSpanStartSafe('overview.fontReadyHandler');
    queueOverviewRefresh(
        spanId,
        'fontReady',
        detail.openSessionId || null,
        typeof detail.openedAt === 'number' ? detail.openedAt : null
    );
});

for (const eventName of [
    'settingsFolderAccessChanged',
    'folderSetupStatusChanged'
]) {
    window.addEventListener(eventName, () => {
        void refreshOverviewSidebarForSettingsFolderAccessChange();
    });
}

// Initialize when DOM is ready
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initOverviewView);
} else {
    initOverviewView();
}
