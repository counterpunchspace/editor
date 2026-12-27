/**
 * Editor titlebar Tabs dropdown menu, positioned directly left of the line
 * height field. Shows the beginning of the active tab’s text and opens a
 * Tippy menu listing all tabs plus New, Duplicate, and Close actions.
 */

import tippy, { type Instance as TippyInstance } from 'tippy.js';
import 'tippy.js/dist/tippy.css';
import {
    addTippyBackdropSupport,
    getOrCreateBackdrop,
    getTheme,
    setupMenuKeyboardNav
} from '../tippy-utils';
import {
    formatTabPreviewLabel,
    type EditorTabsController,
    type SavedEditorTab
} from './editor-tabs';
import { escapeHtml } from '../ui/escape-html';

function getTabsController(): EditorTabsController | null {
    return window.glyphCanvas?.editorTabs ?? null;
}

export function createEditorTabsMenuHtml(
    tabs: readonly SavedEditorTab[],
    activeTabId: string
): string {
    const canClose = tabs.length > 1;
    const tabItems = tabs
        .map((tab) => {
            const isActive = tab.id === activeTabId;
            const preview = formatTabPreviewLabel(tab.text, 38);
            const isEmpty = !tab.text.trim();
            const closeBtn = canClose
                ? `<button type="button" class="editor-tabs-menu-close-btn" data-close-tab-id="${escapeHtml(tab.id)}" aria-label="Close tab" title="Close tab"><span class="material-symbols-outlined" aria-hidden="true">close</span></button>`
                : '';
            return `
                <div class="plugin-menu-item editor-tabs-menu-item${isActive ? ' active' : ''}" data-tab-id="${escapeHtml(tab.id)}" role="menuitemradio" aria-checked="${isActive}" tabindex="-1">
                    <span class="plugin-menu-check material-symbols-outlined${isActive ? '' : ' empty'}">${isActive ? 'check' : ''}</span>
                    <span class="editor-tabs-menu-label${isEmpty ? ' is-empty' : ''}">${escapeHtml(preview)}</span>
                    ${closeBtn}
                </div>
            `;
        })
        .join('');

    const closeDisabledClass = canClose
        ? ''
        : ' disabled plugin-menu-item-disabled';
    const closeDisabledAttr = canClose ? '' : ' aria-disabled="true"';

    return `
        <div class="plugin-menu editor-tabs-menu" tabindex="0" role="menu" aria-label="Tabs">
            <div class="editor-tabs-menu-list">
                ${tabItems}
            </div>
            <div class="plugin-menu-separator"></div>
            <div class="plugin-menu-item" data-tab-action="new" role="menuitem" tabindex="-1">
                <span class="plugin-menu-check material-symbols-outlined">add</span>
                <span>New Tab</span>
            </div>
            <div class="plugin-menu-item" data-tab-action="duplicate" role="menuitem" tabindex="-1">
                <span class="plugin-menu-check material-symbols-outlined">content_copy</span>
                <span>Duplicate Tab</span>
            </div>
            <div class="plugin-menu-item${closeDisabledClass}" data-tab-action="close" role="menuitem"${closeDisabledAttr} tabindex="-1">
                <span class="plugin-menu-check material-symbols-outlined">close</span>
                <span>Close Tab</span>
            </div>
        </div>
    `;
}

export class EditorTabsMenuControl {
    private button: HTMLButtonElement | null = null;
    private tippyInstance: TippyInstance | null = null;
    private listenersBound = false;

    constructor() {
        this.bindGlobalListeners();
    }

    private bindGlobalListeners(): void {
        if (this.listenersBound) return;
        this.listenersBound = true;
        window.addEventListener('editorTabsChanged', () => {
            this.syncTriggerButton();
            this.refreshOpenMenu();
        });
    }

    /** Create or reuse the trigger button element for the editor titlebar. */
    createTriggerButton(): HTMLButtonElement {
        if (this.tippyInstance) {
            this.tippyInstance.destroy();
            this.tippyInstance = null;
        }
        const button = document.createElement('button');
        button.type = 'button';
        button.id = 'editor-tabs-dropdown-btn';
        button.className = 'view-title-button editor-tabs-dropdown-btn';
        button.setAttribute('aria-haspopup', 'menu');
        button.setAttribute('aria-expanded', 'false');
        button.setAttribute('aria-label', 'Tabs');
        button.innerHTML =
            '<span class="editor-tabs-dropdown-label"></span>' +
            '<span class="editor-tabs-dropdown-count" hidden></span>' +
            '<span class="material-symbols-outlined editor-tabs-dropdown-chevron" aria-hidden="true">expand_more</span>';
        this.button = button;
        this.syncTriggerButton();
        this.attachTippy(button);
        return button;
    }

    syncTriggerButton(): void {
        const button = this.button;
        if (!button) return;
        const controller = getTabsController();
        const activeTab = controller?.getActiveTab();
        const tabs = controller?.getTabs() ?? [];
        const text =
            activeTab?.text ??
            window.glyphCanvas?.textRunEditor?.textBuffer ??
            '';
        const preview = formatTabPreviewLabel(text, 22);
        const isEmpty = !text.trim();

        const labelEl = button.querySelector(
            '.editor-tabs-dropdown-label'
        ) as HTMLElement | null;
        if (labelEl) {
            labelEl.textContent = preview;
            labelEl.classList.toggle('is-empty', isEmpty);
        }

        const countEl = button.querySelector(
            '.editor-tabs-dropdown-count'
        ) as HTMLElement | null;
        if (countEl) {
            if (controller?.hasTemporaryTab) {
                countEl.textContent = 'Example';
                countEl.hidden = false;
            } else if (tabs.length > 1) {
                const activeIdx = (controller?.getActiveTabIndex() ?? 0) + 1;
                countEl.textContent = `${activeIdx}/${tabs.length}`;
                countEl.hidden = false;
            } else {
                countEl.textContent = '';
                countEl.hidden = true;
            }
        }

        const titleSuffix =
            tabs.length > 1
                ? ` (${(controller?.getActiveTabIndex() ?? 0) + 1}/${tabs.length})`
                : '';
        button.title = `Tabs${titleSuffix}: ${formatTabPreviewLabel(text, 60)}`;
    }

    private buildMenuHtml(): string {
        const controller = getTabsController();
        if (!controller) {
            const fallbackText =
                window.glyphCanvas?.textRunEditor?.textBuffer ?? '';
            return createEditorTabsMenuHtml(
                [
                    {
                        id: 'tab-1',
                        text: fallbackText,
                        layout: {
                            lineHeightPercent: 100,
                            textAlign: 'left'
                        }
                    }
                ],
                'tab-1'
            );
        }
        return createEditorTabsMenuHtml(
            controller.getTabs(),
            controller.getActiveTab().id
        );
    }

    private focusMenuKeyboardNav(popper: HTMLElement): void {
        const menuEl = popper.querySelector(
            '.plugin-menu'
        ) as HTMLElement | null;
        if (menuEl) {
            setupMenuKeyboardNav(
                menuEl,
                '.plugin-menu-item:not(.plugin-menu-item-disabled)'
            );
            menuEl.focus({ preventScroll: true });
        }
    }

    private refreshOpenMenu(): void {
        if (!this.tippyInstance?.state.isVisible) return;
        this.tippyInstance.setContent(this.buildMenuHtml());
        this.focusMenuKeyboardNav(this.tippyInstance.popper);
    }

    private attachTippy(button: HTMLButtonElement): void {
        const backdrop = getOrCreateBackdrop('editor-tabs-menu-backdrop');
        const instance = tippy(button, {
            content: () => this.buildMenuHtml(),
            allowHTML: true,
            interactive: true,
            trigger: 'click',
            placement: 'bottom-start',
            theme: getTheme(),
            arrow: false,
            offset: [0, 4],
            appendTo: () => document.body,
            onShow: (tip) => {
                tip.setProps({ theme: getTheme() });
                tip.setContent(this.buildMenuHtml());
                button.setAttribute('aria-expanded', 'true');
            },
            onShown: (tip) => {
                this.focusMenuKeyboardNav(tip.popper);
            },
            onHide: () => {
                button.setAttribute('aria-expanded', 'false');
                window.glyphCanvas?.restoreCanvasKeyboardFocus?.();
            }
        });

        addTippyBackdropSupport(instance, backdrop, {
            targetElement: button,
            activeClass: 'editor-tabs-dropdown-active'
        });

        // Delegate clicks inside the Tippy popper
        instance.popper.addEventListener('click', (event) => {
            const target = event.target as HTMLElement | null;
            if (!target) return;
            const controller = getTabsController();
            if (!controller) return;

            const closeBtn = target.closest(
                '.editor-tabs-menu-close-btn'
            ) as HTMLElement | null;
            if (closeBtn) {
                event.preventDefault();
                event.stopPropagation();
                const closeId = closeBtn.dataset.closeTabId;
                if (closeId) {
                    controller.closeTab(closeId, { focusCanvas: false });
                }
                return;
            }

            const actionItem = target.closest(
                '[data-tab-action]'
            ) as HTMLElement | null;
            if (actionItem) {
                if (
                    actionItem.classList.contains('disabled') ||
                    actionItem.getAttribute('aria-disabled') === 'true'
                ) {
                    return;
                }
                const action = actionItem.dataset.tabAction;
                if (action === 'new') {
                    controller.createTab('');
                    instance.hide();
                } else if (action === 'duplicate') {
                    controller.duplicateActiveTab();
                    instance.hide();
                } else if (action === 'close') {
                    controller.closeTab(controller.getActiveTab().id);
                    instance.hide();
                }
                return;
            }

            const tabItem = target.closest(
                '[data-tab-id]'
            ) as HTMLElement | null;
            if (tabItem) {
                const tabId = tabItem.dataset.tabId;
                if (tabId) {
                    controller.switchTab(tabId);
                    instance.hide();
                }
            }
        });

        this.tippyInstance = instance;
    }
}

export const editorTabsMenuControl = new EditorTabsMenuControl();
