import {
    POINTER_BADGE_ICONS,
    type EditToolPointerBadge
} from './glyph-canvas/edit-tools';
import {
    applyClampedPointerPosition,
    subscribePointerPosition
} from './loading-cursor';
import { Logger } from './logger';

const console = new Logger('ToolCursorBadge');

const BADGE_OFFSET_PX = 18;
const canUseDom =
    typeof window !== 'undefined' && typeof document !== 'undefined';

let badgeElement: HTMLDivElement | null = null;
let badgeIconElement: HTMLSpanElement | null = null;
let activeBadge: EditToolPointerBadge | null = null;

function updateBadgePosition(): void {
    if (!badgeElement || !activeBadge) return;
    applyClampedPointerPosition(badgeElement, BADGE_OFFSET_PX);
}

function getOrCreateBadgeElement(): HTMLDivElement {
    if (!canUseDom) {
        throw new Error('Tool cursor badge requires browser DOM access.');
    }

    if (badgeElement) {
        return badgeElement;
    }

    const badge = document.createElement('div');
    badge.id = 'tool-cursor-badge';
    badge.setAttribute('aria-hidden', 'true');
    badge.className = 'tool-cursor-badge';
    badge.style.display = 'none';

    const icon = document.createElement('span');
    icon.className = 'material-symbols-outlined tool-cursor-badge-icon';
    badge.appendChild(icon);

    badgeIconElement = icon;
    badgeElement = badge;
    return badge;
}

function showBadge(kind: EditToolPointerBadge): void {
    if (!canUseDom) {
        return;
    }

    const body = document.body;
    if (!body) {
        return;
    }

    subscribePointerPosition(updateBadgePosition);
    const badge = getOrCreateBadgeElement();
    if (!badge.isConnected) {
        body.appendChild(badge);
    }

    if (badgeIconElement) {
        badgeIconElement.textContent = POINTER_BADGE_ICONS[kind];
    }

    activeBadge = kind;
    updateBadgePosition();
    badge.style.display = 'flex';
}

function hideBadge(): void {
    activeBadge = null;
    if (badgeElement) {
        badgeElement.style.display = 'none';
    }
}

export function setToolCursorBadge(kind: EditToolPointerBadge | null): void {
    if (!canUseDom) {
        return;
    }

    if (!kind) {
        hideBadge();
        return;
    }

    if (activeBadge === kind) {
        updateBadgePosition();
        return;
    }

    showBadge(kind);
    console.log('Tool cursor badge:', kind);
}

export function clearToolCursorBadge(): void {
    hideBadge();
}

if (canUseDom) {
    subscribePointerPosition(updateBadgePosition);
}
