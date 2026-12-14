/**
 * Escape text for safe interpolation into HTML text nodes and attribute values.
 */
export function escapeHtml(value: unknown): string {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function syncTruncatedTitle(element: HTMLElement): void {
    const text = element.textContent || '';
    if (text && element.scrollWidth > element.clientWidth + 1)
        element.title = text;
    else element.removeAttribute('title');
}
