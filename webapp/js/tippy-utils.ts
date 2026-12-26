/**
 * Tippy.js Utilities
 * Shared utilities for tippy menus across the application
 */

import tippy, {
    type Instance as TippyInstance,
    type Props as TippyProps
} from 'tippy.js';
import {
    keyboardShortcutHtml,
    MENU_SHIFT_SYMBOL
} from './keyboard-shortcut-display';

export { keyboardShortcutHtml, MENU_SHIFT_SYMBOL };

type EscapeHandler = () => void;

const visibleTippyStack: any[] = [];
const tippyEscapeHandlers = new WeakMap<any, EscapeHandler>();
const nativeContextMenuSuppressedElements = new WeakSet<HTMLElement>();
let escapePriorityListenerInstalled = false;

function suppressNativeContextMenu(element: HTMLElement | null): void {
    if (!element || nativeContextMenuSuppressedElements.has(element)) {
        return;
    }

    nativeContextMenuSuppressedElements.add(element);
    element.dataset.hasContextMenu = 'true';

    element.addEventListener(
        'contextmenu',
        (event: Event) => {
            event.preventDefault();
        },
        true
    );

    element.addEventListener(
        'pointerdown',
        (event: PointerEvent) => {
            if (event.button !== 2) {
                return;
            }

            event.preventDefault();
        },
        true
    );
}

function removeFromVisibleStack(instance: any): void {
    const idx = visibleTippyStack.lastIndexOf(instance);
    if (idx >= 0) {
        visibleTippyStack.splice(idx, 1);
    }
}

/**
 * Whether any tippy menu registered via addTippyBackdropSupport is visible.
 * Used by modal Escape handling so tippy menus always win.
 */
export function hasVisibleTippyMenus(): boolean {
    for (let i = visibleTippyStack.length - 1; i >= 0; i--) {
        const instance = visibleTippyStack[i];
        if (instance?.state?.isVisible) {
            return true;
        }
    }
    return false;
}

function hasOpenModalEscape(): boolean {
    // Lazy require: modal-escape imports this module for hasVisibleTippyMenus.
    return (
        require('./ui/modal-escape') as typeof import('./ui/modal-escape')
    ).hasBoundModalEscape();
}

/**
 * After the last registered tippy menu hides, return DOM focus to the
 * focused view (glyph canvas when Editing View is focused) so shortcuts
 * work again. Skip while another menu or a bindModalEscape overlay is open.
 */
function scheduleFocusedViewRestoreAfterMenus(): void {
    queueMicrotask(() => {
        if (hasVisibleTippyMenus() || hasOpenModalEscape()) {
            return;
        }
        window.restoreFocusedViewDomFocus?.();
    });
}

function installEscapePriorityListener(): void {
    if (escapePriorityListenerInstalled) {
        return;
    }

    document.addEventListener(
        'keydown',
        (e: KeyboardEvent) => {
            if (e.key !== 'Escape') {
                return;
            }

            if (visibleTippyStack.length === 0) {
                return;
            }

            const topInstance = visibleTippyStack[visibleTippyStack.length - 1];
            if (!topInstance || !topInstance.state?.isVisible) {
                removeFromVisibleStack(topInstance);
                return;
            }

            // Ensure open tippy menus consume Escape before any app-level handlers.
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();

            topInstance.hide();
            const onEscape = tippyEscapeHandlers.get(topInstance);
            if (onEscape) {
                onEscape();
            }
        },
        true
    );

    escapePriorityListenerInstalled = true;
}

/**
 * Create or get a backdrop element for modal-like menu behavior
 */
export function getOrCreateBackdrop(className: string): HTMLElement {
    let backdrop = document.querySelector(`.${className}`) as HTMLElement;
    if (!backdrop) {
        backdrop = document.createElement('div');
        backdrop.className = `plugin-menu-backdrop ${className}`;
        document.body.appendChild(backdrop);
    }
    return backdrop;
}

/**
 * Get current theme for tippy menus
 */
/**
 * Hover/focus outcome preview on a dialog info button. Shared by the Delete
 * Glyphs and Convert to Counterpunch dialogs; styled by `.delete-glyphs-preview*`.
 */
export function attachOutcomePreviewTippy(
    button: HTMLElement,
    content: string
): TippyInstance {
    return tippy(button, {
        content,
        allowHTML: true,
        interactive: true,
        trigger: 'mouseenter focus',
        delay: [80, 80],
        appendTo: () => document.body,
        maxWidth: 560,
        placement: 'right-start',
        theme: getTheme(),
        zIndex: 10003,
        onCreate(instance) {
            instance.popper.classList.add('delete-glyphs-preview-tippy');
        }
    });
}

export function getTheme(): string {
    const root = document.documentElement;
    const theme = root.getAttribute('data-theme');
    return theme === 'light' ? 'light' : 'dark';
}

/**
 * Flyout markup for a `.plugin-menu-item.has-submenu` parent.
 * `itemsHtml` must be `.plugin-menu-item` rows and separators only —
 * never wrap another `.plugin-menu`. Shared CSS overlaps the parent
 * row and keeps a hover bridge; do not add a left offset gap.
 */
export function pluginMenuSubmenuHtml(itemsHtml: string): string {
    return `<span class="material-symbols-outlined plugin-menu-chevron" aria-hidden="true">chevron_right</span><div class="plugin-menu-submenu">${itemsHtml}</div>`;
}

/**
 * Add backdrop and keyboard support to a Tippy instance
 */
export function addTippyBackdropSupport(
    tippyInstance: any,
    backdrop: HTMLElement,
    options?: {
        onEscape?: () => void;
        targetElement?: HTMLElement;
        activeClass?: string;
    }
): void {
    installEscapePriorityListener();

    suppressNativeContextMenu(options?.targetElement || null);
    suppressNativeContextMenu(tippyInstance.popper || null);
    suppressNativeContextMenu(backdrop);

    const originalOnShow = tippyInstance.props.onShow;
    const originalOnShown = tippyInstance.props.onShown;
    const originalOnHide = tippyInstance.props.onHide;
    const originalOnDestroy = tippyInstance.props.onDestroy;

    if (options?.onEscape) {
        tippyEscapeHandlers.set(tippyInstance, options.onEscape);
    }

    // Add backdrop click handler to close menu
    const handleBackdropClick = () => {
        if (tippyInstance.state.isVisible) {
            tippyInstance.hide();
        }
    };

    let backdropActive = false;
    const cleanupBackdrop = (instance: any): boolean => {
        const wasActive = backdropActive;
        backdropActive = false;
        backdrop.classList.remove('visible');
        if (options?.targetElement && options?.activeClass) {
            options.targetElement.classList.remove(options.activeClass);
        }

        removeFromVisibleStack(instance);

        // Remove backdrop click handler
        backdrop.removeEventListener('click', handleBackdropClick);
        return wasActive;
    };

    tippyInstance.setProps({
        onShow: (instance: any) => {
            backdropActive = true;
            backdrop.classList.add('visible');
            if (options?.targetElement && options?.activeClass) {
                options.targetElement.classList.add(options.activeClass);
            }

            removeFromVisibleStack(instance);
            visibleTippyStack.push(instance);

            // Add backdrop click handler
            backdrop.addEventListener('click', handleBackdropClick);

            if (originalOnShow) originalOnShow(instance);
        },
        onShown: (instance: any) => {
            if (originalOnShown) originalOnShown(instance);
        },
        onHide: (instance: any) => {
            cleanupBackdrop(instance);

            if (originalOnHide) originalOnHide(instance);

            scheduleFocusedViewRestoreAfterMenus();
        },
        onDestroy: (instance: any) => {
            const wasActive = cleanupBackdrop(instance);
            tippyEscapeHandlers.delete(instance);

            if (originalOnDestroy) originalOnDestroy(instance);

            if (wasActive) {
                scheduleFocusedViewRestoreAfterMenus();
            }
        }
    });
}

/**
 * Setup keyboard navigation for menu items
 * Call this after the menu is shown (in onShown callback)
 * @param menu - The menu container element (with .plugin-menu class)
 * @param itemSelector - CSS selector for menu items (default: '.plugin-menu-item')
 * @param autoFocusFirst - Whether to auto-focus the first item (default: false for context menus)
 */
const menuKeyboardNavCleanups = new WeakMap<Element, () => void>();

export function setupMenuKeyboardNav(
    menu: Element,
    itemSelector: string = '.plugin-menu-item',
    autoFocusFirst: boolean = false
): void {
    // Replace any prior binding on this node (menus often rebuild on show).
    menuKeyboardNavCleanups.get(menu)?.();

    const items = Array.from(menu.querySelectorAll(itemSelector));
    if (items.length === 0) return;

    let focusedIndex = -1; // -1 means no item focused initially

    const updateFocus = () => {
        items.forEach((el, i) => {
            el.classList.toggle('focused', i === focusedIndex);
        });
    };

    const handleKeydown = (e: Event) => {
        const keyEvent = e as KeyboardEvent;
        if (keyEvent.key === 'ArrowDown') {
            e.preventDefault();
            focusedIndex =
                focusedIndex < 0 ? 0 : (focusedIndex + 1) % items.length;
            updateFocus();
        } else if (keyEvent.key === 'ArrowUp') {
            e.preventDefault();
            focusedIndex =
                focusedIndex < 0
                    ? items.length - 1
                    : (focusedIndex - 1 + items.length) % items.length;
            updateFocus();
        } else if (keyEvent.key === 'Enter' && focusedIndex >= 0) {
            e.preventDefault();
            (items[focusedIndex] as HTMLElement).click();
        }
    };

    menu.addEventListener('keydown', handleKeydown);
    menuKeyboardNavCleanups.set(menu, () => {
        menu.removeEventListener('keydown', handleKeydown);
        menuKeyboardNavCleanups.delete(menu);
    });

    if (autoFocusFirst) {
        focusedIndex = 0;
        updateFocus();
    }
    (menu as HTMLElement).focus();
}

export interface BackdropTippyMenuOptions extends Partial<TippyProps> {
    backdropClass: string;
    activeClass?: string;
    backdropTargetElement?: HTMLElement | null;
}

/**
 * Create a Tippy menu with shared defaults and modal-like backdrop + keyboard
 * support.
 */
export function createBackdropTippyMenu(
    target: HTMLElement,
    options: BackdropTippyMenuOptions
): TippyInstance {
    const { backdropClass, activeClass, backdropTargetElement, ...tippyProps } =
        options;
    const backdrop = getOrCreateBackdrop(backdropClass);
    const result = tippy(target, {
        content: '',
        allowHTML: true,
        interactive: true,
        trigger: 'manual',
        theme: getTheme(),
        placement: 'right-start',
        arrow: false,
        offset: [0, 0],
        appendTo: document.body,
        hideOnClick: false,
        zIndex: 9999,
        ...tippyProps
    });
    const instance = Array.isArray(result) ? result[0] : result;
    if (instance) {
        addTippyBackdropSupport(
            instance,
            backdrop,
            backdropTargetElement !== undefined || activeClass !== undefined
                ? {
                      targetElement: backdropTargetElement ?? target,
                      ...(activeClass !== undefined ? { activeClass } : {})
                  }
                : undefined
        );
    }
    return instance;
}

export interface CursorContextMenuOptions {
    backdropClass: string;
    buildHtml: () => string;
    onAction: (
        action: string | null,
        item: HTMLElement
    ) => void | Promise<void>;
    onMenuShown?: (menu: HTMLElement) => void;
    deferActionToFrame?: boolean;
    offset?: [number, number];
    zIndex?: number;
}

/**
 * Attach a cursor-positioned Tippy context menu with shared backdrop and
 * keyboard navigation to a trigger element.
 */
export function attachCursorContextMenu(
    target: HTMLElement,
    options: CursorContextMenuOptions
): TippyInstance {
    const backdrop = getOrCreateBackdrop(options.backdropClass);
    const tippyInstance = tippy(target, {
        content: options.buildHtml(),
        allowHTML: true,
        trigger: 'manual',
        interactive: true,
        appendTo: () => document.body,
        placement: 'right-start',
        theme: getTheme(),
        arrow: false,
        offset: options.offset ?? [0, 4],
        hideOnClick: false,
        ...(options.zIndex !== undefined ? { zIndex: options.zIndex } : {}),
        getReferenceClientRect: () => target.getBoundingClientRect(),
        onShown: (instance) => {
            const menu = instance.popper.querySelector(
                '.plugin-menu'
            ) as HTMLElement | null;
            if (!menu) {
                return;
            }
            setupMenuKeyboardNav(menu);
            options.onMenuShown?.(menu);
            menu.querySelectorAll('.plugin-menu-item').forEach((menuItem) => {
                (menuItem as HTMLElement).onclick = async () => {
                    if (
                        menuItem.classList.contains('plugin-menu-item-disabled')
                    ) {
                        return;
                    }
                    const action = menuItem.getAttribute('data-action');
                    instance.hide();
                    if (options.deferActionToFrame) {
                        await new Promise((resolve) =>
                            requestAnimationFrame(resolve)
                        );
                    }
                    await options.onAction(action, menuItem as HTMLElement);
                };
            });
        }
    });

    addTippyBackdropSupport(tippyInstance, backdrop, {
        targetElement: target,
        activeClass: 'context-menu-active'
    });

    target.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const mouseX = event.clientX;
        const mouseY = event.clientY;
        tippyInstance.setProps({
            content: options.buildHtml(),
            getReferenceClientRect: () => ({
                width: 0,
                height: 0,
                top: mouseY,
                bottom: mouseY,
                left: mouseX,
                right: mouseX,
                x: mouseX,
                y: mouseY,
                toJSON: () => ({})
            }),
            theme: getTheme()
        });
        tippyInstance.show();
    });

    return tippyInstance;
}
