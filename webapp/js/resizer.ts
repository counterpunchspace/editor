import { getClosestExpandedTopRowViewId } from './view-focus';
import {
    applyWindowUi,
    applyDefaultWindowUi,
    getDirectRowViews,
    isViewWidthCollapsed,
    saveWindowUiFromDom
} from './window-ui-state';

console.log('[Resizer]', 'resizer.js loaded');

class ResizableViews {
    // Minimum sizes for different view types
    static TITLE_BAR_HEIGHT = 24;
    static PRIMARY_MIN_WIDTH = 200;
    static PRIMARY_MIN_HEIGHT = 200;
    static SECONDARY_MIN_WIDTH = 100;
    static SECONDARY_MIN_HEIGHT = 24; // Title bar only
    static FONTINFO_MIN_WIDTH = 24; // Title bar width when rotated
    static FONTINFO_MIN_HEIGHT = 100;
    static DOCS_MIN_WIDTH = 200;
    static WORKSPACE_MIN_WIDTH = 400;

    isResizing: boolean;
    currentDivider: HTMLElement | null;
    direction: 'vertical' | 'horizontal' = 'vertical';
    startX: number;
    startY: number;
    startWidths: Record<number, number>;
    startHeights: { top: number; bottom: number };

    constructor() {
        console.log('[Resizer]', 'ResizableViews constructor called');
        this.isResizing = false;
        this.currentDivider = null;
        this.startX = 0;
        this.startY = 0;
        this.startWidths = {};
        this.startHeights = { top: 0, bottom: 0 };

        this.init();
    }

    /**
     * Get the minimum width for a view based on its type
     */
    getMinWidth(view: Element): number {
        if ((view as HTMLElement).id === 'view-docs') {
            return ResizableViews.DOCS_MIN_WIDTH;
        }
        if ((view as HTMLElement).closest('.top-row')) {
            return ResizableViews.FONTINFO_MIN_WIDTH;
        }
        if (view.classList.contains('view-editor')) {
            return ResizableViews.PRIMARY_MIN_WIDTH;
        }
        return ResizableViews.SECONDARY_MIN_WIDTH;
    }

    getTopRowReplacementFocusViewId(collapsedView: HTMLElement): string | null {
        return getClosestExpandedTopRowViewId(collapsedView.id);
    }

    private getLayoutRows(): {
        topRow: HTMLElement | null;
        bottomRow: HTMLElement | null;
    } {
        return {
            topRow: document.querySelector('.top-row') as HTMLElement | null,
            bottomRow: document.querySelector(
                '.bottom-row'
            ) as HTMLElement | null
        };
    }

    private isCollapsedWidth(width: number, minWidth: number): boolean {
        return width <= minWidth + 5;
    }

    /**
     * Update collapsed state classes based on current view dimensions
     * @param options.allowFocusShift - when false, skip focus reassignment (safe for startup)
     */
    updateCollapsedStates(options?: { allowFocusShift?: boolean }) {
        const allowFocusShift = options?.allowFocusShift !== false;
        let replacementFocusViewId: string | null = null;
        const currentFocusedView = window.getCurrentFocusedView?.() ?? null;
        const collapseThreshold = ResizableViews.TITLE_BAR_HEIGHT + 5;

        document.querySelectorAll('.view').forEach((view: Element) => {
            const viewEl = view as HTMLElement;
            if (viewEl.id === 'view-docs') return;

            const bottomRow = viewEl.closest(
                '.bottom-row'
            ) as HTMLElement | null;
            const inTopRow = !bottomRow && Boolean(viewEl.closest('.top-row'));
            const activeClass = inTopRow ? 'collapsed-width' : 'collapsed';
            const inactiveClass = inTopRow ? 'collapsed' : 'collapsed-width';
            const wasCollapsed = viewEl.classList.contains(activeClass);
            const isCollapsed = bottomRow
                ? bottomRow.offsetHeight > 0 &&
                  bottomRow.offsetHeight <= collapseThreshold
                : inTopRow
                  ? isViewWidthCollapsed(viewEl)
                  : viewEl.getBoundingClientRect().height <= collapseThreshold;

            viewEl.classList.toggle(activeClass, isCollapsed);
            viewEl.classList.remove(inactiveClass);

            if (
                allowFocusShift &&
                isCollapsed &&
                (bottomRow || !wasCollapsed) &&
                viewEl.id === currentFocusedView
            ) {
                replacementFocusViewId ||= inTopRow
                    ? this.getTopRowReplacementFocusViewId(viewEl)
                    : 'view-editor';
            }
        });

        // Focus a still-expanded replacement if the currently focused view collapsed
        if (allowFocusShift && replacementFocusViewId && window.focusView) {
            window.focusView(replacementFocusViewId);
        }
    }

    /**
     * Pure layout helper: normalize top-row flex widths to current viewport.
     * Does NOT update collapsed-state classes or reassign focus.
     * Safe to call at startup without side effects on editor state.
     */
    normalizeTopRowWidths(): void {
        const { topRow } = this.getLayoutRows();
        if (topRow) {
            this.normalizeRowWidths(topRow);
        }
    }

    normalizeRowWidths(row: HTMLElement): void {
        if (row.classList.contains('bottom-row')) {
            return;
        }
        const views = getDirectRowViews(row);
        if (views.length === 0) {
            return;
        }

        const collapsedViews: HTMLElement[] = [];
        const openViews: Array<{ view: HTMLElement; width: number }> = [];

        for (const view of views) {
            if (isViewWidthCollapsed(view)) {
                collapsedViews.push(view);
                continue;
            }
            const width = view.getBoundingClientRect().width;
            if (width <= 0) {
                return;
            }
            openViews.push({ view, width });
        }

        if (openViews.length === 0) {
            return;
        }

        const rail = ResizableViews.FONTINFO_MIN_WIDTH;
        collapsedViews.forEach((view) => {
            view.style.flex = `0 0 ${rail}px`;
        });

        const availableWidth = row.offsetWidth - rail * collapsedViews.length;
        const totalOpenWidth = openViews.reduce(
            (sum, entry) => sum + entry.width,
            0
        );
        if (totalOpenWidth <= 0 || availableWidth <= 0) {
            return;
        }

        openViews.forEach(({ view, width }) => {
            const percent = Math.max(
                1,
                Math.round((width / totalOpenWidth) * 100)
            );
            view.style.flex = `${percent} 1 0%`;
        });
    }

    syncCollapsedStatesAfterLayoutRestore(): void {
        requestAnimationFrame(() => {
            this.updateCollapsedStates({ allowFocusShift: false });
        });
    }

    /**
     * Handle window resize: normalize top-row widths and update collapsed states.
     */
    handleWindowResize() {
        this.normalizeTopRowWidths();
        this.updateCollapsedStates();
    }

    init() {
        // Add event listeners for all dividers
        const verticalDividers = document.querySelectorAll('.vertical-divider');
        const horizontalDivider = document.querySelector(
            '.horizontal-divider'
        ) as HTMLElement | null;

        verticalDividers.forEach((divider: Element) => {
            const dividerEl = divider as HTMLElement;
            dividerEl.addEventListener('mousedown', (e: Event) =>
                this.startResize(e as MouseEvent, 'vertical')
            );
        });

        if (horizontalDivider) {
            horizontalDivider.addEventListener('mousedown', (e: Event) =>
                this.startResize(e as MouseEvent, 'horizontal')
            );
        }

        // Global mouse events
        document.addEventListener('mousemove', (e: MouseEvent) =>
            this.resize(e)
        );
        document.addEventListener('mouseup', () => this.stopResize());

        // Prevent text selection during resize
        document.addEventListener('selectstart', (e: Event) => {
            if (this.isResizing) {
                e.preventDefault();
            }
        });

        // Load saved layout after a short delay to ensure DOM is ready
        setTimeout(() => this.loadLayout(), 100);
    }

    loadLayout() {
        applyWindowUi();
    }

    applyDefaultLayout() {
        applyDefaultWindowUi();
    }

    saveLayout() {
        saveWindowUiFromDom();
    }

    startResize(e: MouseEvent, direction: 'vertical' | 'horizontal') {
        e.preventDefault();
        this.isResizing = true;
        this.currentDivider = e.target as HTMLElement;
        this.direction = direction;
        this.startX = e.clientX;
        this.startY = e.clientY;

        // Add active class for visual feedback
        this.currentDivider.classList.add('active');

        // Store initial dimensions
        if (direction === 'vertical') {
            this.storeVerticalDimensions();
        } else {
            this.storeHorizontalDimensions();
        }

        // Change cursor for the entire document
        document.body.style.cursor =
            direction === 'vertical' ? 'col-resize' : 'row-resize';
        document.body.style.userSelect = 'none';
    }

    storeVerticalDimensions() {
        if (this.currentDivider?.id === 'docs-divider') {
            const docsView = document.getElementById('view-docs');
            this.startWidths[0] = docsView?.offsetWidth || 0;
            return;
        }
        if (!this.currentDivider?.parentElement) {
            return;
        }
        const container = this.currentDivider.parentElement;
        const views = container.querySelectorAll(':scope > .view');

        views.forEach((view: Element, index: number) => {
            const viewEl = view as HTMLElement;
            const actualWidth = viewEl.offsetWidth;
            const minWidth = this.getMinWidth(viewEl);
            // If view is collapsed, lock to exact minimum width to prevent drift
            this.startWidths[index] = this.isCollapsedWidth(
                actualWidth,
                minWidth
            )
                ? minWidth
                : actualWidth;
        });
    }

    storeHorizontalDimensions() {
        const { topRow, bottomRow } = this.getLayoutRows();
        if (!topRow || !bottomRow) {
            return;
        }

        this.startHeights = {
            top: topRow.offsetHeight,
            bottom: bottomRow.offsetHeight
        };
    }

    resize(e: MouseEvent) {
        if (!this.isResizing) return;

        e.preventDefault();

        if (this.direction === 'vertical') {
            this.resizeVertical(e);
        } else {
            this.resizeHorizontal(e);
        }
    }

    resizeVertical(e: MouseEvent) {
        if (this.currentDivider?.id === 'docs-divider') {
            this.resizeDocsColumn(e);
            return;
        }
        const deltaX = e.clientX - this.startX;
        const container = this.currentDivider?.parentElement;
        if (!container || !this.currentDivider) return;

        const views = Array.from(
            container.querySelectorAll(':scope > .view')
        ) as HTMLElement[];
        const dividers = Array.from(
            container.querySelectorAll('.vertical-divider')
        );
        const dividerIndex = dividers.indexOf(this.currentDivider);
        const leftView = views[dividerIndex];
        if (dividerIndex === -1 || !leftView) return;

        const minWidths = views.map((view) => this.getMinWidth(view));
        const rightIndices: number[] = [];
        const nonCollapsedRightIndices: number[] = [];
        let rightSlack = 0;
        for (let i = dividerIndex + 1; i < views.length; i++) {
            rightIndices.push(i);
            if (!this.isCollapsedWidth(this.startWidths[i], minWidths[i])) {
                nonCollapsedRightIndices.push(i);
                rightSlack += this.startWidths[i] - minWidths[i];
            }
        }
        if (rightIndices.length === 0) return;

        const leftStartWidth = this.startWidths[dividerIndex];
        const leftMinWidth = minWidths[dividerIndex];
        let newLeftWidth = leftStartWidth + deltaX;
        if (Math.abs(newLeftWidth - leftMinWidth) < 10) {
            newLeftWidth = leftMinWidth;
        }

        if (
            newLeftWidth >= leftStartWidth &&
            nonCollapsedRightIndices.length === 0
        ) {
            return;
        }

        newLeftWidth = Math.min(
            leftStartWidth + rightSlack,
            Math.max(leftMinWidth, newLeftWidth)
        );

        const newWidths: Record<number, number> = {
            [dividerIndex]: newLeftWidth
        };
        const widthChange = newLeftWidth - leftStartWidth;
        const rightIndicesToAdjust =
            widthChange >= 0 ? nonCollapsedRightIndices : rightIndices;

        if (rightIndicesToAdjust.length > 0) {
            if (widthChange >= 0) {
                for (const i of nonCollapsedRightIndices) {
                    const viewSlack = this.startWidths[i] - minWidths[i];
                    const reduction =
                        rightSlack > 0
                            ? (viewSlack / rightSlack) * widthChange
                            : 0;
                    newWidths[i] = this.startWidths[i] - reduction;
                }
            } else {
                const expansion = Math.abs(widthChange);
                const totalStartWidth = rightIndicesToAdjust.reduce(
                    (sum, i) => sum + this.startWidths[i],
                    0
                );
                for (const i of rightIndicesToAdjust) {
                    const proportion =
                        totalStartWidth > 0
                            ? this.startWidths[i] / totalStartWidth
                            : 1 / rightIndicesToAdjust.length;
                    newWidths[i] = this.startWidths[i] + expansion * proportion;
                }
            }

            for (const i of rightIndicesToAdjust) {
                if (newWidths[i] < minWidths[i]) {
                    newWidths[i] = minWidths[i];
                }
            }
        }

        let totalWidth = 0;
        views.forEach((_view, i) => {
            if (!(i in newWidths)) {
                newWidths[i] = this.isCollapsedWidth(
                    this.startWidths[i],
                    minWidths[i]
                )
                    ? minWidths[i]
                    : this.startWidths[i];
            }
            totalWidth += newWidths[i];
        });

        const adjustedWidths = { ...newWidths };
        if (container.classList.contains('bottom-row')) {
            // Enforce 1/6 minimum ratio constraint per view in bottom row only
            const minRequiredWidth = totalWidth / 6;
            for (let viewIndex = 0; viewIndex < views.length; viewIndex++) {
                const viewWidth = adjustedWidths[viewIndex];
                if (viewWidth >= minRequiredWidth) continue;

                adjustedWidths[viewIndex] = minRequiredWidth;
                const shortfall = minRequiredWidth - viewWidth;
                const otherIndices: number[] = [];
                let otherTotal = 0;

                for (let j = 0; j < views.length; j++) {
                    if (
                        j !== viewIndex &&
                        adjustedWidths[j] > minRequiredWidth + 1
                    ) {
                        otherIndices.push(j);
                        otherTotal += adjustedWidths[j] - minRequiredWidth;
                    }
                }

                if (otherTotal >= shortfall) {
                    for (const j of otherIndices) {
                        const available = adjustedWidths[j] - minRequiredWidth;
                        adjustedWidths[j] -=
                            (available / otherTotal) * shortfall;
                    }
                }
            }
        }

        let shouldRestoreCollapsedEditorViewport = false;
        views.forEach((view, index) => {
            const minWidth = minWidths[index];
            const wasCollapsed = this.isCollapsedWidth(
                this.startWidths[index],
                minWidth
            );
            if (this.isCollapsedWidth(adjustedWidths[index], minWidth)) {
                if (!wasCollapsed && view.id === 'view-editor') {
                    window.glyphCanvas?.freezeViewportForCollapse?.();
                }
                view.style.flex = `0 0 ${minWidth}px`;
            } else {
                if (wasCollapsed && view.id === 'view-editor') {
                    shouldRestoreCollapsedEditorViewport = true;
                }
                // Non-collapsed view - keep pixel-proportional flex weights so the row fully fills.
                view.style.flex = `${adjustedWidths[index]}`;
            }
        });

        this.updateCollapsedStates();

        if (shouldRestoreCollapsedEditorViewport) {
            requestAnimationFrame(() => {
                requestAnimationFrame(() => {
                    window.glyphCanvas?.restoreViewportAfterCollapse?.();
                });
            });
        }
    }

    resizeHorizontal(e: MouseEvent) {
        const deltaY = e.clientY - this.startY;
        const { topRow, bottomRow } = this.getLayoutRows();
        if (!topRow || !bottomRow) return;

        const containerHeight = (
            document.querySelector('.container') as HTMLElement
        ).offsetHeight;
        const availableHeight = containerHeight - 4;
        const topMinHeight = ResizableViews.PRIMARY_MIN_HEIGHT;
        const bottomMinHeight = ResizableViews.SECONDARY_MIN_HEIGHT;

        let newTopHeight = this.startHeights.top + deltaY;
        let newBottomHeight = this.startHeights.bottom - deltaY;

        if (Math.abs(newBottomHeight - bottomMinHeight) < 10) {
            newBottomHeight = bottomMinHeight;
            newTopHeight = availableHeight - bottomMinHeight;
        }

        if (
            newTopHeight >= topMinHeight &&
            newBottomHeight >= bottomMinHeight
        ) {
            if (Math.abs(newBottomHeight - bottomMinHeight) < 5) {
                topRow.style.flex = `1`;
                bottomRow.style.flex = `0 0 ${bottomMinHeight}px`;
            } else {
                const totalHeight = newTopHeight + newBottomHeight;
                topRow.style.flex = `${newTopHeight / totalHeight}`;
                bottomRow.style.flex = `${newBottomHeight / totalHeight}`;
            }
            this.updateCollapsedStates();
        }
    }

    resizeDocsColumn(e: MouseEvent) {
        const docsView = document.getElementById('view-docs');
        const shell = document.getElementById('app-shell');
        if (!docsView || !shell || !this.currentDivider) return;

        const minDocs = ResizableViews.DOCS_MIN_WIDTH;
        const maxDocs = Math.max(
            minDocs,
            shell.clientWidth -
                this.currentDivider.offsetWidth -
                ResizableViews.WORKSPACE_MIN_WIDTH
        );
        let newWidth = this.startWidths[0] + (e.clientX - this.startX);
        if (Math.abs(newWidth - minDocs) < 10) newWidth = minDocs;
        docsView.style.flex = `0 0 ${Math.min(maxDocs, Math.max(minDocs, newWidth))}px`;
    }

    stopResize() {
        if (!this.isResizing) return;

        this.isResizing = false;

        if (this.currentDivider) {
            this.currentDivider.classList.remove('active');
            this.currentDivider = null;
        }

        // Reset cursor and selection
        document.body.style.cursor = 'default';
        document.body.style.userSelect = 'auto';

        // Final update of collapsed states
        this.updateCollapsedStates();
        this.saveLayout();

        window.restoreFocusedViewDomFocus?.();
    }
}

// Initialize the resizable views when the DOM is loaded
function initResizableViews() {
    console.log('[Resizer]', 'Initializing ResizableViews...');
    window.resizableViews = new ResizableViews();
    // collapsed states are updated after layout settles via applyDefaultLayout's own timer
    console.log('[Resizer]', 'ResizableViews initialized');
}

// Check if DOM is already loaded (in case script loads late)
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initResizableViews);
} else {
    // DOM already loaded, run immediately
    initResizableViews();
}

// Handle window resize to maintain proportions and collapsed states
window.addEventListener('resize', () => {
    if (window.resizableViews) {
        window.resizableViews.handleWindowResize();
    }
});
