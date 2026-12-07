import { getClosestExpandedTopRowViewId } from './view-focus';
import { setFocusViewId } from './window-ui-state';
import {
    isTourBlockingViewShortcuts,
    isTourCmdEscapeAllowed,
    isTourKeyEventAllowed,
    isViewShortcutAllowedDuringTour,
    consumeAllowedTourViewShortcut
} from './tour-spotlight';

// Keyboard Navigation System
(function () {
    let currentFocusedView: string | null = null;
    let isFocusing = false; // Prevent recursive focus calls
    // Latest focus requested while isFocusing is held (including the short
    // post-focus lock). Dropping these caused Docs to open without .focused
    // when openDocs raced closeDocs → focusView(editor).
    let pendingFocus: {
        viewId: string;
        viaKeyboard: boolean;
        options?: { skipExpand?: boolean };
    } | null = null;

    type ResizeConfig = { width: number; height: number };
    type ViewRowKey = 'top' | 'bottom';
    type RowVisitOrder = Record<ViewRowKey, string[]>;

    let rowVisitOrder: RowVisitOrder = { top: [], bottom: [] };

    // Get view settings from the global VIEW_SETTINGS object
    function getViewSettings() {
        if (!window.VIEW_SETTINGS) {
            console.error(
                '[KeyboardNav]',
                'VIEW_SETTINGS not loaded! Make sure view-settings.js is loaded before keyboard-navigation.js'
            );
            return null;
        }
        return window.VIEW_SETTINGS;
    }

    function getEditorView(): HTMLElement | null {
        return document.getElementById('view-editor');
    }

    function getEditorViewportFreezeWidth(): number {
        const freezeWidth = (
            window.glyphCanvas as
                | {
                      constructor?: {
                          COLLAPSED_EDITOR_VIEWPORT_FREEZE_WIDTH?: number;
                      };
                  }
                | null
                | undefined
        )?.constructor?.COLLAPSED_EDITOR_VIEWPORT_FREEZE_WIDTH;
        return typeof freezeWidth === 'number' ? freezeWidth : 96;
    }

    function isEditorViewportCollapsed(
        editor: HTMLElement | null = getEditorView()
    ): boolean {
        if (!editor) {
            return false;
        }
        return editor.offsetWidth <= getEditorViewportFreezeWidth();
    }

    function beginKeyboardEditorViewportPreservation(): void {
        window.glyphCanvas?.beginKeyboardViewportResizePreservation?.();
    }

    function endKeyboardEditorViewportPreservation(): void {
        window.glyphCanvas?.endKeyboardViewportResizePreservation?.();
    }

    /**
     * Match mouse-drag expand: after keyboard layout settles, restore any
     * frozen editor viewport and clamp the caret/bbox into view so the first
     * reopen stage cannot leave content invisible.
     */
    function finishKeyboardEditorViewportSession(
        editorWasCollapsed: boolean
    ): void {
        const editor = getEditorView();
        const shouldRestore =
            editorWasCollapsed &&
            editor &&
            !isEditorViewportCollapsed(editor) &&
            !!window.glyphCanvas?.collapsedViewportSnapshot;

        const endPreservation = () => {
            window.glyphCanvas?.ensureKeyboardResizeContentAnchorVisible?.();
            endKeyboardEditorViewportPreservation();
        };

        if (shouldRestore) {
            requestAnimationFrame(() => {
                requestAnimationFrame(() => {
                    window.glyphCanvas?.restoreViewportAfterCollapse?.();
                    endPreservation();
                });
            });
            return;
        }

        endPreservation();
    }

    function scheduleKeyboardLayoutFinish(
        finish: () => void,
        editorWasCollapsed: boolean
    ): void {
        const settings = getViewSettings();
        const runFinish = () => {
            finish();
            finishKeyboardEditorViewportSession(editorWasCollapsed);
        };

        if (settings?.animation?.enabled) {
            setTimeout(runFinish, settings.animation.duration);
        } else {
            runFinish();
        }
    }

    const HORIZONTAL_DIVIDER_HEIGHT = 4;

    function getRowElement(rowKey: ViewRowKey): HTMLElement | null {
        return document.querySelector(
            rowKey === 'top' ? '.top-row' : '.bottom-row'
        ) as HTMLElement | null;
    }

    function getRowKeyForView(view: HTMLElement): ViewRowKey | null {
        if (view.closest('.top-row')) {
            return 'top';
        }
        if (view.closest('.bottom-row')) {
            return 'bottom';
        }
        return null;
    }

    function getRowViews(rowKey: ViewRowKey): HTMLElement[] {
        const row = getRowElement(rowKey);
        if (!row) {
            return [];
        }

        return Array.from(row.querySelectorAll('.view')) as HTMLElement[];
    }

    function isViewCollapsed(view: HTMLElement | null): boolean {
        return (
            !!view &&
            (view.classList.contains('collapsed') ||
                view.classList.contains('collapsed-width'))
        );
    }

    function consumeEvent(event: Event): void {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
    }

    function createDefaultRowVisitOrder(): RowVisitOrder {
        return {
            top: getRowViews('top')
                .map((view) => view.id)
                .filter(Boolean),
            bottom: getRowViews('bottom')
                .map((view) => view.id)
                .filter(Boolean)
        };
    }

    function normalizeRowVisitOrder(
        order: Partial<RowVisitOrder> | null | undefined
    ): RowVisitOrder {
        const defaults = createDefaultRowVisitOrder();

        return {
            top: normalizeRowVisitOrderForKey(order?.top, defaults.top),
            bottom: normalizeRowVisitOrderForKey(order?.bottom, defaults.bottom)
        };
    }

    function normalizeRowVisitOrderForKey(
        visitIds: string[] | undefined,
        defaultIds: string[]
    ): string[] {
        const filteredIds = (visitIds || []).filter((id) =>
            defaultIds.includes(id)
        );
        const missingIds = defaultIds.filter((id) => !filteredIds.includes(id));

        return [...missingIds, ...filteredIds];
    }

    function getViewVisitOrder(): RowVisitOrder {
        return {
            top: [...rowVisitOrder.top],
            bottom: [...rowVisitOrder.bottom]
        };
    }

    function setViewVisitOrder(order: Partial<RowVisitOrder>) {
        rowVisitOrder = normalizeRowVisitOrder(order);
    }

    function recordViewVisit(viewId: string) {
        const view = document.getElementById(viewId) as HTMLElement | null;
        if (!view) {
            return;
        }

        const rowKey = getRowKeyForView(view);
        if (!rowKey) {
            return;
        }

        rowVisitOrder[rowKey] = rowVisitOrder[rowKey].filter(
            (id) => id !== viewId
        );
        rowVisitOrder[rowKey].push(viewId);
    }

    function getPreviousVisitedViewId(viewId: string): string | null {
        const view = document.getElementById(viewId) as HTMLElement | null;
        if (!view) {
            return null;
        }

        const rowKey = getRowKeyForView(view);
        if (!rowKey) {
            return null;
        }

        const previousVisits = rowVisitOrder[rowKey].filter(
            (id) => id !== viewId
        );
        return previousVisits.length > 0
            ? previousVisits[previousVisits.length - 1]
            : null;
    }

    function getViewMinimumWidth(view: HTMLElement): number {
        if (view.closest('.top-row')) {
            return 24;
        }
        return 100;
    }

    function getActivationMinimumWidth(rowKey: ViewRowKey): number {
        const settings = getViewSettings();
        const configuredMinimums = settings?.activation?.minimumWidths;

        if (!configuredMinimums) {
            return 0;
        }

        return rowKey === 'top'
            ? configuredMinimums.topRow
            : configuredMinimums.bottomRow;
    }

    function applyRowViewWidths(
        rowViews: HTMLElement[],
        widthsByViewId: Record<string, number>
    ) {
        const threshold = 5;
        const freezeWidth = getEditorViewportFreezeWidth();
        const editorView = rowViews.find(
            (rowView) => rowView.id === 'view-editor'
        );
        const editorWidthBefore = editorView?.offsetWidth ?? 0;
        const editorTargetWidth = editorView
            ? widthsByViewId['view-editor']
            : undefined;

        if (
            editorView &&
            typeof editorTargetWidth === 'number' &&
            editorWidthBefore > freezeWidth &&
            editorTargetWidth <= freezeWidth
        ) {
            window.glyphCanvas?.freezeViewportForCollapse?.();
        }

        rowViews.forEach((rowView) => {
            const nextWidth = widthsByViewId[rowView.id];
            if (nextWidth === undefined) {
                return;
            }

            const minWidth = getViewMinimumWidth(rowView);
            const collapseToTab =
                nextWidth <= minWidth + threshold &&
                !!rowView.closest('.top-row');
            if (collapseToTab) {
                rowView.style.flex = `0 0 ${minWidth}px`;
                rowView.classList.add('collapsed-width');
                rowView.classList.remove('collapsed');
                return;
            }

            // Open flex must drop leftover collapsed-width immediately.
            // Waiting for the activation animation timeout leaves
            // `.view-content { display:none }`, so the canvas hole is 0×0
            // and the full-window bitmap paints over Overview.
            rowView.style.flex = `${nextWidth} 1 0%`;
            rowView.classList.remove('collapsed-width', 'collapsed');
        });
    }

    function getTopRowReplacementFocusViewId(viewId: string): string | null {
        return getClosestExpandedTopRowViewId(viewId);
    }

    function getProtectedDonorWidth(
        donor: HTMLElement,
        rowKey: ViewRowKey
    ): number {
        const collapsedMin = getViewMinimumWidth(donor);
        const isExpanded = donor.offsetWidth > collapsedMin + 5;
        if (isExpanded && rowKey === 'top') {
            return Math.max(collapsedMin, getActivationMinimumWidth(rowKey));
        }
        return collapsedMin;
    }

    function ensureActivationMinimumWidth(viewId: string): boolean {
        const activeView = document.getElementById(
            viewId
        ) as HTMLElement | null;
        if (!activeView) {
            return false;
        }

        const rowKey = getRowKeyForView(activeView);
        if (!rowKey) {
            return false;
        }

        const rowViews = getRowViews(rowKey);
        const activeWidth = activeView.offsetWidth;
        const targetWidth = getActivationMinimumWidth(rowKey);
        let neededWidth = targetWidth - activeWidth;
        if (neededWidth <= 0) {
            return false;
        }

        const widthsByViewId = rowViews.reduce<Record<string, number>>(
            (widths, rowView) => {
                widths[rowView.id] = rowView.offsetWidth;
                return widths;
            },
            {}
        );

        const previousDonorId = getPreviousVisitedViewId(viewId);
        const donorIds = [
            previousDonorId,
            'view-editor',
            ...rowViews.map((rowView) => rowView.id)
        ].filter((donorId, index, ids): donorId is string => {
            return (
                !!donorId &&
                donorId !== viewId &&
                ids.indexOf(donorId) === index &&
                rowViews.some((rowView) => rowView.id === donorId)
            );
        });

        for (const donorId of donorIds) {
            if (neededWidth <= 0) {
                break;
            }

            const donorView = document.getElementById(donorId) as HTMLElement;
            const spareWidth = Math.max(
                0,
                widthsByViewId[donorId] -
                    getProtectedDonorWidth(donorView, rowKey)
            );
            const takenWidth = Math.min(neededWidth, spareWidth);
            if (takenWidth <= 0) {
                continue;
            }

            widthsByViewId[viewId] += takenWidth;
            widthsByViewId[donorId] -= takenWidth;
            neededWidth -= takenWidth;
        }

        if (widthsByViewId[viewId] <= activeWidth) {
            return false;
        }

        applyRowViewWidths(rowViews, widthsByViewId);
        return true;
    }

    /**
     * Update collapsed states on views after resize
     */
    function updateCollapsedStates() {
        if (
            window.resizableViews &&
            window.resizableViews.updateCollapsedStates
        ) {
            window.resizableViews.updateCollapsedStates();
        }
    }

    /**
     * Expand view on activation if it's below threshold
     * Returns true if expansion was performed
     */
    function expandViewOnActivation(viewId: string) {
        if (viewId === 'view-docs') {
            return false;
        }

        const settings = getViewSettings();
        if (!settings || !settings.activation) return false;

        const view = document.getElementById(viewId);
        if (!view) return false;

        const container = document.querySelector('.container') as HTMLElement;
        const availableHeight =
            container.offsetHeight - HORIZONTAL_DIVIDER_HEIGHT;

        const rowKey = getRowKeyForView(view);
        const editorWasCollapsed = isEditorViewportCollapsed();
        let preservationArmed = false;

        const armPreservation = () => {
            if (preservationArmed) {
                return;
            }
            beginKeyboardEditorViewportPreservation();
            preservationArmed = true;
        };

        enableConfiguredTransitions(settings);

        let expanded = false;

        if (rowKey && ensureActivationMinimumWidth(viewId)) {
            armPreservation();
            expanded = true;
        }

        const topRow = getRowElement('top') as HTMLElement;
        const bottomRow = getRowElement('bottom') as HTMLElement;

        if (rowKey === 'top') {
            const config = settings.activation.editor;
            const heightRatio = topRow.offsetHeight / availableHeight;

            if (heightRatio < config.heightThreshold) {
                const targetHeight = availableHeight * config.heightTarget;
                if (availableHeight - targetHeight >= 24) {
                    armPreservation();
                    applyRowVerticalFlex(
                        topRow,
                        bottomRow,
                        targetHeight,
                        availableHeight
                    );
                    expanded = true;
                }
            }
        } else if (rowKey === 'bottom') {
            // Secondary views in bottom row - expand by height if below threshold
            const config = settings.activation.secondary;
            const heightRatio = bottomRow.offsetHeight / availableHeight;

            if (heightRatio < config.heightThreshold) {
                const targetHeight = availableHeight * config.heightTarget;
                if (
                    applyBottomRowHeightIfValid(
                        topRow,
                        bottomRow,
                        targetHeight,
                        availableHeight
                    )
                ) {
                    armPreservation();
                    expanded = true;
                }
            }
        }

        // Disable transitions and update collapsed states after animation
        if (preservationArmed) {
            finishLayoutMutation(editorWasCollapsed);
        } else if (settings.animation?.enabled) {
            setTimeout(disableTransitions, settings.animation.duration);
        } else {
            updateCollapsedStates();
            window.resizableViews?.saveLayout();
        }

        return expanded;
    }

    /**
     * Resize a view based on secondary shortcut behavior
     * - Top row: small (activation min) → larger (~50%) → max
     * - Bottom row 'expandToTarget': expand to resize target if smaller
     */
    function resizeView(viewId: string) {
        const settings = getViewSettings();
        if (!settings) return;

        const shortcutConfig = settings.shortcuts[viewId];
        if (!shortcutConfig) return;

        const secondaryBehavior = shortcutConfig.secondaryBehavior;
        if (!secondaryBehavior) {
            console.log(
                '[KeyboardNav]',
                'No secondary behavior for view:',
                viewId
            );
            return;
        }

        const view = document.getElementById(viewId);
        if (!view) return;

        const container = document.querySelector('.container') as HTMLElement;
        const containerWidth = container.offsetWidth;
        const containerHeight = container.offsetHeight;
        const availableHeight = containerHeight - HORIZONTAL_DIVIDER_HEIGHT;
        const editorWasCollapsed = isEditorViewportCollapsed();
        let didLayoutChange = false;

        beginKeyboardEditorViewportPreservation();
        enableConfiguredTransitions(settings);

        const rowKey = getRowKeyForView(view);
        // Title bar size constant (matches resizer.js)
        const TITLE_BAR_SIZE = 24;

        if (rowKey === 'top') {
            const largerWidthRatio =
                settings.activation.fontinfo.widthTargetSecondary;
            const largerHeightRatio = settings.activation.editor.heightTarget;
            const currentWidth = view.offsetWidth;
            const isAtOrPastLarger =
                currentWidth >=
                containerWidth * largerWidthRatio - containerWidth * 0.05;

            const topRow = getRowElement('top') as HTMLElement;
            const otherTopRowViews = getRowViews('top').filter(
                (v) => v !== view
            );
            const fullMaxWidthRatio =
                (containerWidth - TITLE_BAR_SIZE * otherTopRowViews.length) /
                containerWidth;
            const fontInfoMaxWidth = settings.activation.fontinfo.maxWidth;
            const maxWidthRatio =
                viewId === 'view-fontinfo' &&
                typeof fontInfoMaxWidth === 'number'
                    ? Math.min(fullMaxWidthRatio, fontInfoMaxWidth)
                    : fullMaxWidthRatio;
            const maxHeightRatio =
                (availableHeight - TITLE_BAR_SIZE) / availableHeight;
            const isMaximized =
                currentWidth / containerWidth >= maxWidthRatio - 0.05 &&
                topRow.offsetHeight / availableHeight >= maxHeightRatio - 0.05;

            if (!isAtOrPastLarger || !isMaximized) {
                const toLarger = !isAtOrPastLarger;
                resizeTopRowView(
                    viewId,
                    view,
                    {
                        width: toLarger ? largerWidthRatio : maxWidthRatio,
                        height: toLarger ? largerHeightRatio : maxHeightRatio
                    },
                    containerWidth,
                    containerHeight,
                    !toLarger && viewId !== 'view-fontinfo'
                );
                didLayoutChange = true;
            }
        } else if (
            rowKey === 'bottom' &&
            secondaryBehavior === 'expandToTarget'
        ) {
            // Bottom row secondary views - expand height and width to resize target
            const resizeConfig = settings.resize[viewId];
            if (resizeConfig) {
                const topRow = getRowElement('top') as HTMLElement;
                const bottomRow = getRowElement('bottom') as HTMLElement;
                const views = getRowViews('bottom');
                const targetHeight = availableHeight * resizeConfig.height;

                if (
                    bottomRow.offsetHeight < targetHeight &&
                    applyBottomRowHeightIfValid(
                        topRow,
                        bottomRow,
                        targetHeight,
                        availableHeight
                    )
                ) {
                    didLayoutChange = true;
                }

                // Expand width if smaller than resize target
                const targetWidth = containerWidth * resizeConfig.width;
                if (view.offsetWidth < targetWidth && views.length > 1) {
                    const remainingWidthPerView =
                        (containerWidth - targetWidth) / (views.length - 1);
                    if (remainingWidthPerView >= 100) {
                        views.forEach((v) => {
                            const width =
                                v === view
                                    ? targetWidth
                                    : remainingWidthPerView;
                            v.style.flex = `${width / containerWidth}`;
                        });
                        didLayoutChange = true;
                    }
                }
            }
        }

        if (!didLayoutChange) {
            endKeyboardEditorViewportPreservation();
            if (settings.animation?.enabled) {
                disableTransitions();
            }
            return;
        }

        finishLayoutMutation(editorWasCollapsed, () => {
            dispatchViewResized(viewId);
            if (viewId === 'view-editor') {
                transferViewDomFocus('view-editor', true, false);
            }
        });
    }

    function dispatchViewResized(viewId: string) {
        window.dispatchEvent(
            new CustomEvent('viewResized', { detail: { viewId } })
        );
    }

    function setLayoutTransitions(transition: string) {
        document
            .querySelectorAll('.view, .top-row, .bottom-row')
            .forEach((element: Element) => {
                (element as HTMLElement).style.transition = transition;
            });
    }

    function enableConfiguredTransitions(
        settings: ReturnType<typeof getViewSettings>
    ) {
        if (settings?.animation?.enabled) {
            setLayoutTransitions(
                `flex ${settings.animation.duration}ms ${settings.animation.easing}`
            );
        }
    }

    function disableTransitions() {
        setLayoutTransitions('');
    }

    function applyRowVerticalFlex(
        topRow: HTMLElement,
        bottomRow: HTMLElement,
        topHeight: number,
        availableHeight: number
    ) {
        const bottomHeight = availableHeight - topHeight;
        if (Math.abs(bottomHeight - 24) < 5) {
            topRow.style.flex = '1';
            bottomRow.style.flex = '0 0 24px';
        } else {
            topRow.style.flex = `${topHeight / availableHeight}`;
            bottomRow.style.flex = `${bottomHeight / availableHeight}`;
        }
    }

    function applyBottomRowHeightIfValid(
        topRow: HTMLElement,
        bottomRow: HTMLElement,
        targetHeight: number,
        availableHeight: number
    ): boolean {
        const topHeight = availableHeight - targetHeight;
        if (topHeight < 200) {
            return false;
        }
        // Ensure top row keeps editor min size
        topRow.style.flex = `${topHeight / availableHeight}`;
        bottomRow.style.flex = `${targetHeight / availableHeight}`;
        return true;
    }

    function finishLayoutMutation(
        editorWasCollapsed: boolean,
        afterFinish?: () => void
    ) {
        scheduleKeyboardLayoutFinish(() => {
            disableTransitions();
            updateCollapsedStates();
            window.resizableViews?.saveLayout();
            afterFinish?.();
        }, editorWasCollapsed);
    }

    /**
     * Collapse the active view completely
     */
    function collapseActiveView(viewId: string) {
        console.log('[KeyboardNav]', 'collapseActiveView called for:', viewId);
        if (viewId === 'view-docs') {
            window.closeDocs();
            return;
        }
        const view = document.getElementById(viewId);
        if (!view) {
            console.log('[KeyboardNav]', 'Aborting - view not found');
            return;
        }

        const rowKey = getRowKeyForView(view);
        const editorWasCollapsed = isEditorViewportCollapsed();

        beginKeyboardEditorViewportPreservation();
        enableConfiguredTransitions(getViewSettings());

        if (rowKey === 'top') {
            // Collapse width to minimum (24px for top-row views)
            const views = getRowViews('top');
            const minWidth = getViewMinimumWidth(view);
            const replacementFocusViewId =
                getTopRowReplacementFocusViewId(viewId);
            const freedSpace = view.offsetWidth - minWidth;

            const nonCollapsedOtherViews = views.filter(
                (v) => v !== view && v.offsetWidth > getViewMinimumWidth(v) + 5
            );

            if (nonCollapsedOtherViews.length === 0) {
                endKeyboardEditorViewportPreservation();
                return;
            }

            if (viewId === 'view-editor') {
                window.glyphCanvas?.freezeViewportForCollapse?.();
            }

            // Distribute freed space proportionally among non-collapsed other views
            const totalOtherWidth = nonCollapsedOtherViews.reduce(
                (sum, v) => sum + v.offsetWidth,
                0
            );

            views.forEach((v) => {
                const vMin = getViewMinimumWidth(v);
                if (v === view || v.offsetWidth <= vMin + 5) {
                    v.style.flex = `0 0 ${vMin}px`;
                } else {
                    const proportion = v.offsetWidth / totalOtherWidth;
                    v.style.flex = `${v.offsetWidth + freedSpace * proportion}`;
                }
            });

            if (viewId === currentFocusedView && replacementFocusViewId) {
                focusView(replacementFocusViewId);
            }
        } else if (rowKey === 'bottom') {
            // Collapse bottom row to minimum height (title bar height)
            const topRow = getRowElement('top') as HTMLElement;
            const bottomRow = getRowElement('bottom') as HTMLElement;
            topRow.style.flex = '1';
            bottomRow.style.flex = '0 0 24px';
        }

        finishLayoutMutation(editorWasCollapsed, () => {
            // Focus editor only if we collapsed a currently active bottom-row view
            if (
                viewId === currentFocusedView &&
                rowKey === 'bottom' &&
                viewId !== 'view-editor'
            ) {
                focusView('view-editor');
            }
            dispatchViewResized(viewId);
        });
    }

    /**
     * Resize a view in the top row
     * @param {boolean} forceResize - If true, resize even if target is smaller than current
     */
    function resizeTopRowView(
        viewId: string,
        view: HTMLElement,
        resizeConfig: ResizeConfig,
        containerWidth: number,
        containerHeight: number,
        forceResize = false
    ) {
        const topRow = getRowElement('top') as HTMLElement;
        const views = getRowViews('top');
        if (!views.includes(view)) return;

        // Calculate target dimensions
        const availableHeight = containerHeight - HORIZONTAL_DIVIDER_HEIGHT;
        const targetViewWidth = containerWidth * resizeConfig.width;
        const targetViewHeight = availableHeight * resizeConfig.height;

        // Resize if target is larger than current, or if forceResize is true
        const shouldResizeWidth =
            forceResize || targetViewWidth > view.offsetWidth;
        const shouldResizeHeight =
            forceResize || targetViewHeight > topRow.offsetHeight;

        // Handle width resizing
        if (shouldResizeWidth && views.length > 1) {
            const otherViews = views.filter((v) => v !== view);
            const totalOtherWidth = containerWidth - targetViewWidth;
            const fontinfoMinWidth =
                window.resizableViews?.constructor?.FONTINFO_MIN_WIDTH || 24;

            if (totalOtherWidth >= fontinfoMinWidth * otherViews.length) {
                // When forceResize is true (maximizing), collapse all other views;
                // otherwise separate based on current collapsed state (5px tolerance).
                const collapsedViews = forceResize
                    ? otherViews
                    : otherViews.filter(
                          (v) => v.offsetWidth <= fontinfoMinWidth + 5
                      );
                const nonCollapsedViews = forceResize
                    ? []
                    : otherViews.filter(
                          (v) => v.offsetWidth > fontinfoMinWidth + 5
                      );

                const availableForDistribution =
                    totalOtherWidth - collapsedViews.length * fontinfoMinWidth;

                view.style.flex = `${targetViewWidth}`;
                collapsedViews.forEach((v) => {
                    v.style.flex = `0 0 ${fontinfoMinWidth}px`;
                });
                if (nonCollapsedViews.length > 0) {
                    const widthEach =
                        availableForDistribution / nonCollapsedViews.length;
                    nonCollapsedViews.forEach((v) => {
                        v.style.flex = `${widthEach}`;
                    });
                }
            }
        }

        // Handle height resizing
        if (shouldResizeHeight && availableHeight - targetViewHeight >= 24) {
            const bottomRow = getRowElement('bottom') as HTMLElement;
            applyRowVerticalFlex(
                topRow,
                bottomRow,
                targetViewHeight,
                availableHeight
            );
        }
    }

    /**
     * Blur the console terminal cursor
     */
    function blurConsole() {
        // Preserve scroll position when blurring (jQuery Terminal may auto-scroll on blur)
        const terminalScroller = document.querySelector(
            '#console-container .terminal-scroller'
        );
        const scrollBefore = terminalScroller ? terminalScroller.scrollTop : 0;

        // jQuery Terminal focuses a hidden .cmd-clipboard textarea (not only
        // .cmd textarea/input). Blur every known console focus target.
        document
            .querySelectorAll(
                '#console-container .cmd-clipboard, #console-container .cmd textarea, #console-container .cmd input, #console-container .terminal, .cmd-clipboard, .cmd textarea, .cmd input'
            )
            .forEach((el) => (el as HTMLElement).blur());

        // Also blur whatever is currently focused inside the console container.
        const consoleContainer = document.getElementById('console-container');
        if (
            consoleContainer &&
            consoleContainer.contains(document.activeElement)
        ) {
            (document.activeElement as HTMLElement | null)?.blur();
        }

        // Restore scroll position after blur (in case jQuery Terminal scrolled)
        if (terminalScroller) {
            setTimeout(() => {
                terminalScroller.scrollTop = scrollBefore;
            }, 0);
        }
    }

    const pendingFocusTimers: Partial<
        Record<'editor' | 'scripts', ReturnType<typeof setTimeout>>
    > = {};

    function clearPendingFocusTimer(key: 'editor' | 'scripts') {
        const timer = pendingFocusTimers[key];
        if (timer !== undefined) {
            clearTimeout(timer);
            delete pendingFocusTimers[key];
        }
    }

    function scheduleFocusedViewAction(
        key: 'editor' | 'scripts',
        viewId: string,
        action: () => void
    ) {
        clearPendingFocusTimer(key);
        pendingFocusTimers[key] = setTimeout(() => {
            delete pendingFocusTimers[key];
            if (
                document.getElementById(viewId)?.classList.contains('focused')
            ) {
                action();
            }
        }, 100);
    }

    /**
     * Blur the editing-view glyph canvas so keystrokes stop reaching text mode.
     */
    function blurEditorCanvas() {
        clearPendingFocusTimer('editor');
        const canvas = window.glyphCanvas?.canvas as HTMLElement | null;
        if (canvas && document.activeElement === canvas) {
            canvas.blur();
        }
        // If focus somehow remained inside the editor view, clear it too.
        const editorView = document.getElementById('view-editor');
        const active = document.activeElement as HTMLElement | null;
        if (
            editorView &&
            active &&
            editorView.contains(active) &&
            active !== editorView
        ) {
            active.blur();
        }
    }

    /**
     * Blur the scripts Ace editor (and its textarea).
     */
    function blurScriptEditor() {
        clearPendingFocusTimer('scripts');
        const scriptEditorElement = document.getElementById('script-editor');
        if (scriptEditorElement && window.ace) {
            try {
                const aceEditor = window.ace.edit('script-editor');
                if (aceEditor && aceEditor.blur) {
                    aceEditor.blur();
                }
                const aceTextarea =
                    scriptEditorElement.querySelector('textarea');
                if (aceTextarea) {
                    aceTextarea.blur();
                }
            } catch (e) {
                console.warn('[KeyboardNav]', 'Could not blur Ace editor:', e);
            }
        }
    }

    function blurAssistantPrompt() {
        const assistantPrompt = document.getElementById('assistant-prompt');
        if (assistantPrompt) {
            assistantPrompt.blur();
        }
    }

    /**
     * Give a view shell DOM focus so keystrokes leave the previous control.
     * Used for views without a single primary text field (overview, font info).
     */
    function focusViewShell(viewId: string) {
        const view = document.getElementById(viewId);
        if (!view) {
            return;
        }
        if (!view.hasAttribute('tabindex')) {
            view.setAttribute('tabindex', '-1');
        }
        view.focus({ preventScroll: true });
    }

    /**
     * Move real DOM focus with the logical focused view.
     * Keyboard activation previously only toggled `.focused` and left the
     * previous control (e.g. glyph canvas) as document.activeElement, so
     * typing still fell through there while overview typeahead also ran.
     */
    function transferViewDomFocus(
        viewId: string,
        viaKeyboard: boolean,
        wasExpanded: boolean
    ) {
        if (viewId !== 'view-editor') {
            blurEditorCanvas();
        }
        if (viewId !== 'view-console') {
            blurConsole();
        }
        if (viewId !== 'view-scripts') {
            blurScriptEditor();
        }
        if (viewId !== 'view-assistant') {
            blurAssistantPrompt();
        }

        if (viewId === 'view-scripts') {
            scheduleFocusedViewAction('scripts', 'view-scripts', () => {
                const scriptEditor = document.getElementById('script-editor');
                if (!scriptEditor) {
                    return;
                }
                scriptEditor.focus();
                if (window.ace) {
                    try {
                        window.ace.edit('script-editor')?.focus();
                    } catch (e) {
                        console.warn(
                            '[KeyboardNav]',
                            'Could not focus Ace editor:',
                            e
                        );
                    }
                }
            });
            return;
        }

        if (viewId === 'view-console') {
            // Console focus/scroll behavior stays in focusView (needs scroll capture).
            return;
        }

        if (viewId === 'view-assistant') {
            const settings = getViewSettings();
            const delay = settings?.animation?.enabled
                ? settings.animation.duration + 50
                : 100;

            setTimeout(() => {
                if (viaKeyboard || wasExpanded) {
                    document.getElementById('assistant-prompt')?.focus();
                }
            }, delay);
            return;
        }

        if (viewId === 'view-editor') {
            clearPendingFocusTimer('editor');
            // Clicks on property-panel fields bubble to the view and call
            // restoreFocusedViewDomFocus; keep the field focused for typing.
            if (shouldPreserveActiveEditableInView(viewId)) {
                return;
            }
            scheduleFocusedViewAction('editor', 'view-editor', () => {
                if (!shouldPreserveActiveEditableInView('view-editor')) {
                    window.glyphCanvas?.canvas?.focus();
                }
            });
            return;
        }

        if (viewId === 'view-docs') {
            focusViewShell(viewId);
            return;
        }

        if (viewId === 'view-overview' || viewId === 'view-fontinfo') {
            // Always take DOM focus when activating these views so keyboard
            // shortcuts and typeahead do not keep hitting the previous control,
            // unless a field inside the view already holds focus (property panel).
            if (shouldPreserveActiveEditableInView(viewId)) {
                return;
            }
            focusViewShell(viewId);
        }
    }

    /**
     * Add CSS to hide cursors in unfocused bottom views
     */
    function addCursorHidingStyles() {
        const styleId = 'cursor-hiding-styles';
        if (!document.getElementById(styleId)) {
            const style = document.createElement('style');
            style.id = styleId;
            style.textContent = `
                /* Make Ace editor cursor visible but non-blinking when view is not focused */
                #view-scripts:not(.focused) .ace_cursor {
                    opacity: 0.3 !important;
                    animation: none !important;
                }
                
                /* Hide terminal cursor when view is not focused */
                #view-console:not(.focused) .cmd .cursor,
                #view-console:not(.focused) .cmd-cursor,
                #view-console:not(.focused) .terminal-output .cursor {
                    display: none !important;
                    opacity: 0 !important;
                }
                
                /* Hide blinking animation on terminal cursor */
                #view-console:not(.focused) .cmd span[data-text],
                #view-console:not(.focused) span.terminal-inverted {
                    animation: none !important;
                    background: transparent !important;
                }
            `;
            document.head.appendChild(style);
        }
    }

    function restoreFocusedViewDomFocus() {
        if (!currentFocusedView) {
            return;
        }
        transferViewDomFocus(currentFocusedView, false, false);
    }

    /**
     * Focus a view by ID
     * @param {string} viewId - The ID of the view to focus
     * @param {boolean} viaKeyboard - Whether the focus was triggered by keyboard shortcut
     * @param {{ skipExpand?: boolean }} [options] - skipExpand avoids activation sizing
     */
    function focusView(
        viewId: string,
        viaKeyboard = false,
        options?: { skipExpand?: boolean }
    ) {
        // Capture console scroll position IMMEDIATELY if activating console
        // (before anything else that might trigger scroll)
        let consoleScrollBefore = 0;
        let terminalScroller: HTMLElement | null = null;
        if (viewId === 'view-console') {
            terminalScroller = document.querySelector(
                '#console-container .terminal-scroller'
            );
            // Use scroll position from click handler if available (most accurate)
            if (consoleScrollFromClick !== null) {
                consoleScrollBefore = consoleScrollFromClick;
                consoleScrollFromClick = null; // Reset for next time
            } else {
                consoleScrollBefore = terminalScroller?.scrollTop ?? 0;
            }
        }

        // Prevent recursive calls — keep the latest request and apply it when
        // the current focus finishes (including the post-focus lock below).
        if (isFocusing) {
            pendingFocus = { viewId, viaKeyboard, options };
            console.warn(
                '[KeyboardNav]',
                'focusView already in progress, queuing:',
                viewId
            );
            return;
        }
        if (
            viewId === 'view-docs' &&
            !document
                .getElementById('app-shell')
                ?.classList.contains('docs-open')
        ) {
            return;
        }
        isFocusing = true;

        console.log('[KeyboardNav]', 'focusView called with:', viewId);

        // Remove focus from all views
        document.querySelectorAll('.view').forEach((view: Element) => {
            (view as HTMLElement).classList.remove('focused');
        });

        // Add focus to the target view
        const view = document.getElementById(viewId);
        if (view) {
            view.classList.add('focused');
            currentFocusedView = viewId;

            // Track focused view in central state manager (root-level UI state)
            if (window.stateManager) {
                window.stateManager.focused_view = viewId;
                if (window.stateManager.recordEvent) {
                    window.stateManager.recordEvent(
                        'view_focused',
                        'KeyboardNavigation',
                        {
                            viewId,
                            viaKeyboard
                        }
                    );
                }
            }

            // Save the last active view on this window slot
            if (viewId !== 'view-docs') {
                setFocusViewId(viewId);
            }

            // Expand view if below threshold (auto-expand on activation)
            const wasExpanded = options?.skipExpand
                ? false
                : expandViewOnActivation(viewId);
            recordViewVisit(viewId);

            // Move real DOM focus with the logical focused view so keystrokes
            // do not keep reaching the previous view's control (canvas, Ace,
            // terminal, assistant prompt, etc.).
            transferViewDomFocus(viewId, viaKeyboard, wasExpanded);

            // Console needs special scroll preservation around terminal focus.
            if (viewId === 'view-console') {
                // Use the scroll position captured at the start of focusView
                const scrollBefore = consoleScrollBefore;

                if (viaKeyboard) {
                    // Keyboard activation - allow auto-scroll to bottom
                    setTimeout(() => {
                        // Try to get terminal instance from window.term or directly from jQuery
                        let term = window.term;

                        // If window.term doesn't exist, try to get it from the jQuery terminal plugin
                        if (!term) {
                            const consoleElement = (window as any).$(
                                '#console-container'
                            );
                            if (
                                consoleElement.length &&
                                consoleElement.terminal
                            ) {
                                term = consoleElement.terminal();
                            }
                        }

                        if (term && term.focus) {
                            // Call terminal focus method (this scrolls to bottom)
                            term.focus();
                        }
                    }, 50);
                } else {
                    // Mouse activation - prevent all scrolling on the terminal-scroller element
                    let scrollBlocked = false;

                    // Block any scroll events temporarily
                    const blockScroll = (e: Event) => {
                        e.preventDefault();
                        e.stopPropagation();
                        if (terminalScroller) {
                            terminalScroller.scrollTop = scrollBefore;
                        }
                    };

                    if (terminalScroller) {
                        terminalScroller.addEventListener(
                            'scroll',
                            blockScroll,
                            true
                        );
                        scrollBlocked = true;
                    }

                    setTimeout(() => {
                        // Focus input without scrolling (unless user is selecting text)
                        const selection = window.getSelection();
                        const hasSelection =
                            selection && selection.toString().length > 0;

                        const cmdInput = document.querySelector(
                            '#console-container .cmd textarea'
                        ) as HTMLTextAreaElement | null;
                        if (cmdInput && !hasSelection) {
                            cmdInput.focus({ preventScroll: true });
                        }

                        // Keep scroll blocker active longer to catch delayed scrolls
                        setTimeout(() => {
                            if (scrollBlocked && terminalScroller) {
                                terminalScroller.removeEventListener(
                                    'scroll',
                                    blockScroll,
                                    true
                                );
                                // Final restore
                                terminalScroller.scrollTop = scrollBefore;
                            }
                        }, 500);
                    }, 50);
                }
            }

            // Trigger any view-specific focus handlers
            const event = new CustomEvent('viewFocused', {
                detail: { viewId }
            });
            window.dispatchEvent(event);
        }

        // Reset the flag after a short delay, then apply any focus that arrived
        // while the lock was held (e.g. openDocs right after closeDocs).
        setTimeout(() => {
            isFocusing = false;
            if (!pendingFocus) {
                return;
            }
            const next = pendingFocus;
            pendingFocus = null;
            focusView(next.viewId, next.viaKeyboard, next.options);
        }, 200);
    }

    const TEXT_INPUT_TYPES = new Set([
        'text',
        'password',
        'email',
        'search',
        'tel',
        'url',
        'number'
    ]);

    /**
     * Check if element is a text input where Cmd+A should be allowed
     */
    function isTextInputElement(element: HTMLElement | null) {
        if (!element) return false;
        const tagName = element.tagName?.toLowerCase();
        if (tagName === 'input') {
            const type = (element as HTMLInputElement).type?.toLowerCase();
            return !type || TEXT_INPUT_TYPES.has(type);
        }
        return (
            tagName === 'textarea' ||
            element.isContentEditable ||
            element.contentEditable === 'true' ||
            Boolean(element.closest('.ace_editor'))
        );
    }

    /**
     * Property-panel fields and other view-local edits must keep DOM focus.
     * Clicks bubble to the view and would otherwise re-focus the canvas/shell.
     */
    function isEditableFieldElement(element: HTMLElement | null) {
        if (!element) {
            return false;
        }
        if (isTextInputElement(element)) {
            return true;
        }
        return element.tagName?.toLowerCase() === 'select';
    }

    function shouldPreserveActiveEditableInView(viewId: string) {
        const active = document.activeElement as HTMLElement | null;
        if (!isEditableFieldElement(active)) {
            return false;
        }
        const view = document.getElementById(viewId);
        return !!view?.contains(active);
    }

    function isAxisMapInputElement(element: HTMLElement | null) {
        return !!element?.classList?.contains('fontinfo-axis-map-input');
    }

    function isAceEditorElement(element: HTMLElement | null): boolean {
        return !!element?.closest?.('.ace_editor');
    }

    function getFocusedAceEditor(): {
        undo: () => void;
        redo: () => void;
    } | null {
        const activeElement = document.activeElement as HTMLElement | null;
        const aceRoot = activeElement?.closest?.(
            '.ace_editor'
        ) as HTMLElement | null;
        if (!aceRoot || !window.ace) {
            return null;
        }
        try {
            const editor = window.ace.edit(aceRoot);
            if (!editor || typeof editor.undo !== 'function') {
                return null;
            }
            return editor;
        } catch {
            return null;
        }
    }

    function isAutomationUndoViewFocused(): boolean {
        return (
            document
                .querySelector('#view-scripts')
                ?.classList.contains('focused') ||
            document
                .querySelector('#view-console')
                ?.classList.contains('focused') ||
            document
                .querySelector('#view-assistant')
                ?.classList.contains('focused') ||
            false
        );
    }

    function blockTourShortcutIfNeeded(
        event: KeyboardEvent,
        isAllowed: () => boolean,
        consumeIfAllowed = true
    ): boolean {
        if (!isTourBlockingViewShortcuts()) {
            return false;
        }
        if (!isAllowed()) {
            consumeEvent(event);
            return true;
        }
        if (consumeIfAllowed) {
            consumeAllowedTourViewShortcut();
        }
        return false;
    }

    /**
     * Handle keyboard shortcuts
     */
    function handleKeyDown(event: KeyboardEvent) {
        if (isTourBlockingViewShortcuts() && !isTourKeyEventAllowed(event)) {
            consumeEvent(event);
            return;
        }

        const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
        const cmdKey = isMac ? event.metaKey : event.ctrlKey;
        const shiftKey = event.shiftKey;
        const key =
            typeof event.key === 'string' ? event.key.toLowerCase() : '';

        // Cmd/Ctrl+Shift+D opens Docs, or activates it when already open
        // (same as other view shortcuts). Closing is Cmd/Ctrl+Escape only.
        if (cmdKey && shiftKey && !event.altKey && key === 'd') {
            if (
                blockTourShortcutIfNeeded(
                    event,
                    () => isViewShortcutAllowedDuringTour('d'),
                    false
                )
            ) {
                return;
            }
            consumeEvent(event);
            if (window.docsViewer?.isOpen()) {
                if (currentFocusedView === 'view-docs') {
                    resizeView('view-docs');
                } else {
                    focusView('view-docs', true);
                }
            } else {
                window.openDocs();
            }
            return;
        }

        // Cmd/Ctrl+Escape closes the focused panel (including Docs).
        if (cmdKey && event.code === 'Escape' && !shiftKey && !event.altKey) {
            if (blockTourShortcutIfNeeded(event, isTourCmdEscapeAllowed)) {
                return;
            }
            const focusedViewId =
                currentFocusedView ||
                (document.querySelector('.view.focused') as HTMLElement | null)
                    ?.id ||
                null;
            const focusedView = focusedViewId
                ? document.getElementById(focusedViewId)
                : null;
            const closeBtn = focusedView?.querySelector(
                '.view-title-collapse-btn'
            ) as HTMLElement | null;
            const closeBtnShown =
                !!closeBtn &&
                closeBtn.style.display !== 'none' &&
                window.getComputedStyle(closeBtn).display !== 'none';

            consumeEvent(event);
            if (closeBtnShown) {
                closeBtn.click();
            }
            return;
        }

        if (!key) {
            return;
        }

        // Prevent browser back/reload shortcuts to avoid accidentally leaving the app
        const activeElement = document.activeElement as HTMLElement | null;
        const isInTextInput = isTextInputElement(activeElement);
        const isInAce = isAceEditorElement(activeElement);
        const automationViewFocused = isAutomationUndoViewFocused();

        // Backspace, Alt+Left (outside text inputs), macOS Cmd+[ / Cmd+] / Cmd+Left,
        // and F5 in production.
        const isBlockedBrowserNav =
            (!isInTextInput &&
                (key === 'backspace' ||
                    (event.altKey && key === 'arrowleft'))) ||
            (isMac &&
                cmdKey &&
                !shiftKey &&
                !event.altKey &&
                (key === '[' || key === ']' || key === 'arrowleft')) ||
            (!window.isDevelopment?.() && key === 'f5');
        if (isBlockedBrowserNav) {
            event.preventDefault();
            return;
        }

        // Prevent browser reload and route script-runner shortcuts:
        // Cmd/Ctrl+R opens Run Python Script; Cmd/Ctrl+Alt+R re-runs the last script.
        // Use event.code — with Alt held, macOS remaps event.key (e.g. R → ®).
        if ((cmdKey || event.ctrlKey) && event.code === 'KeyR' && !shiftKey) {
            event.preventDefault();
            event.stopPropagation();
            if (event.altKey) {
                void window.runPythonScriptDialog?.reRunLast();
            } else {
                void window.runPythonScriptDialog?.open();
            }
            return;
        }

        // Handle Cmd+A (select all) blocking
        if (cmdKey && key === 'a' && !shiftKey && !event.altKey) {
            const tagName = activeElement?.tagName?.toLowerCase();

            // Outline editing keeps Cmd/Ctrl+A when the editor view is focused,
            // even if focus sits on a sidebar or property-panel control.
            const editorView = document.getElementById('view-editor');
            if (
                editorView?.classList.contains('focused') &&
                window.glyphCanvas?.outlineEditor?.active &&
                !isInTextInput
            ) {
                return;
            }

            // Special case: Handle glyph canvas in text mode
            if (
                tagName === 'canvas' &&
                window.glyphCanvas?.canvas === activeElement
            ) {
                const glyphCanvas = window.glyphCanvas;
                if (glyphCanvas?.outlineEditor?.active) {
                    return;
                }
                if (glyphCanvas) {
                    consumeEvent(event);
                    glyphCanvas.textRunEditor?.selectAll();
                    glyphCanvas.render();
                    return;
                }
            }

            // Allow Cmd+A in text input elements. Modal search fields select
            // their own text instead of the list behind the dialog.
            if (isInTextInput) {
                if (
                    activeElement instanceof HTMLInputElement &&
                    (activeElement.classList.contains(
                        'find-glyph-search-input'
                    ) ||
                        (activeElement.type === 'search' &&
                            activeElement.closest('.info-popup')))
                ) {
                    consumeEvent(event);
                    activeElement.select();
                }
                return;
            }

            // Block Cmd+A everywhere else
            consumeEvent(event);
            return;
        }

        // Cmd+Alt+Z — Ace text undo/redo (script editor + features editor).
        // Font history uses plain Cmd+Z / Cmd+Shift+Z even while Ace is focused.
        if (cmdKey && event.altKey && key === 'z') {
            const aceEditor = getFocusedAceEditor();
            if (aceEditor) {
                consumeEvent(event);
                if (shiftKey) {
                    aceEditor.redo();
                } else {
                    aceEditor.undo();
                }
                return;
            }
        }

        // Cmd+Z — Undo, Cmd+Shift+Z — Redo (font history)
        if (cmdKey && key === 'z' && !event.altKey) {
            // Ordinary text fields keep native undo. Ace editors and the
            // Scripts / Konsole / Assistant views route to font history instead;
            // Ace text undo is Cmd+Alt+Z.
            if (
                isInTextInput &&
                !isAxisMapInputElement(activeElement) &&
                !isInAce &&
                !automationViewFocused
            ) {
                return;
            }

            if (activeElement && isAxisMapInputElement(activeElement)) {
                activeElement.blur();
            }

            consumeEvent(event);

            const bridge = window.patchSyncEngine;
            if (!bridge) return;

            const oe = window.glyphCanvas?.outlineEditor;
            const {
                rootGlyphName: effectiveRootGlyphName,
                undoGlyphName,
                undoDrawingId,
                historyTargetKey,
                surface
            } = window.getUndoRedoContext
                ? window.getUndoRedoContext()
                : {
                      rootGlyphName: undefined,
                      undoGlyphName: undefined,
                      undoDrawingId: null,
                      historyTargetKey: null,
                      surface: 'font' as const
                  };

            const incompleteGlyphStack =
                oe?.active && (!effectiveRootGlyphName || !undoGlyphName);
            if (incompleteGlyphStack && (undoGlyphName || undoDrawingId)) {
                console.warn(
                    '[KeyboardNav]',
                    'Skipping undo/redo: active outline editor has incomplete glyph stack'
                );
                return;
            }

            window.runBridgeUndoRedo?.(
                shiftKey ? 'redo' : 'undo',
                incompleteGlyphStack ? undefined : undoGlyphName,
                effectiveRootGlyphName,
                incompleteGlyphStack ? null : undoDrawingId,
                historyTargetKey,
                surface
            );
            return;
        }

        const settings = getViewSettings();
        if (!settings) return;

        // Check each view's shortcut
        for (const [viewId, config] of Object.entries(
            settings.shortcuts as Record<
                string,
                {
                    key: string;
                    modifiers: { cmd: boolean; shift: boolean };
                    secondaryBehavior?: string;
                }
            >
        )) {
            if (config.modifiers.cmd && !cmdKey) continue;
            if (config.modifiers.shift && !shiftKey) continue;
            if (key === config.key) {
                if (
                    blockTourShortcutIfNeeded(event, () =>
                        isViewShortcutAllowedDuringTour(key)
                    )
                ) {
                    return;
                }
                consumeEvent(event);

                // Check if this view is already focused
                if (currentFocusedView === viewId) {
                    const view = document.getElementById(viewId);
                    if (isViewCollapsed(view)) {
                        // Collapsed-but-focused: expand to activation minimum
                        focusView(viewId, true);
                    } else {
                        // View is already focused, trigger resize
                        resizeView(viewId);
                    }
                } else {
                    // View is not focused, just focus it
                    focusView(viewId, true);
                }
                return;
            }
        }

        // Cmd+Alt+N - Start new chat (only when assistant view is focused)
        if (cmdKey && event.altKey && key === 'n') {
            if (currentFocusedView === 'view-assistant') {
                event.preventDefault();
                document.getElementById('assistant-new-chat-btn')?.click();
            }
            return;
        }
    }

    // Store console scroll position from click handler (before any other events fire)
    let consoleScrollFromClick: number | null = null;

    /**
     * Handle view clicks for focus
     */
    function handleViewClick(event: Event) {
        // Find the closest parent view element
        const view = event.currentTarget as HTMLElement | null;
        if (view && view.id) {
            // Focus when not already focused. Also re-activate collapsed
            // views so title-bar clicks expand them to the activation minimum.
            if (!view.classList.contains('focused') || isViewCollapsed(view)) {
                focusView(view.id);
            } else {
                restoreFocusedViewDomFocus();
            }
        }
    }

    /**
     * Initialize keyboard navigation
     */
    function init() {
        // Add cursor hiding styles
        addCursorHidingStyles();
        rowVisitOrder = normalizeRowVisitOrder(null);

        // Add keyboard event listener in CAPTURE phase to intercept before Ace Editor
        document.addEventListener('keydown', handleKeyDown, true);

        // Add click listeners to all views
        document.querySelectorAll('.view').forEach((view: Element) => {
            (view as HTMLElement).addEventListener('click', handleViewClick);
        });

        // Add special early capture for console clicks to grab scroll position
        // BEFORE jQuery Terminal can react to the click
        const consoleView = document.getElementById('view-console');
        if (consoleView) {
            consoleView.addEventListener(
                'mousedown',
                (_event: MouseEvent) => {
                    const terminalScroller = document.querySelector(
                        '#console-container .terminal-scroller'
                    );
                    consoleScrollFromClick = terminalScroller
                        ? terminalScroller.scrollTop
                        : 0;
                },
                true
            ); // Use capture phase to run before jQuery Terminal
        }

        console.log('[KeyboardNav]', 'Keyboard navigation initialized');
    }

    // Initialize when DOM is ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    // Expose focusView and getCurrentFocusedView globally for other scripts
    window.focusView = focusView;
    window.getCurrentFocusedView = () => currentFocusedView;
    window.restoreFocusedViewDomFocus = restoreFocusedViewDomFocus;
    window.resizeView = resizeView;
    window.collapseActiveView = collapseActiveView;
    window.getViewVisitOrder = getViewVisitOrder;
    window.setViewVisitOrder = setViewVisitOrder;
})();
