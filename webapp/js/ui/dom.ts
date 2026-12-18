/**
 * Shared DOM element factory helper for dialogs and UI widgets.
 */
export function createEl<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
    textOrChild?: string | Node,
    ...rest: Array<Node | string | Record<string, string>>
): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (typeof textOrChild === 'string') {
        node.textContent = textOrChild;
    } else if (textOrChild !== undefined) {
        node.append(textOrChild);
    }
    for (const item of rest) {
        if (typeof item === 'string' || item instanceof Node) {
            node.append(item);
        } else if (item && typeof item === 'object') {
            for (const [k, v] of Object.entries(item)) {
                node.setAttribute(k, v);
            }
        }
    }
    return node;
}

export function createButton(
    className: string,
    text: string,
    onClick?: () => void,
    ariaLabel?: string
): HTMLButtonElement {
    const btn = createEl('button', className, text);
    btn.type = 'button';
    if (ariaLabel) btn.setAttribute('aria-label', ariaLabel);
    if (onClick) btn.addEventListener('click', onClick);
    return btn;
}
