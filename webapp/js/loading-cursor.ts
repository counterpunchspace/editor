export function getWindowSingleton<T>(key: string, create: () => T): T {
    const holder = window as unknown as Record<string, unknown>;
    if (!holder[key]) holder[key] = create();
    return holder[key] as T;
}

export function createRefCountedDomToggle(
    canUseDom: boolean,
    onApply: () => void,
    onClear: () => void
): { begin: () => void; end: () => void; isActive: () => boolean } {
    let count = 0;
    return {
        begin() {
            if (!canUseDom) return;
            count += 1;
            if (count === 1) onApply();
        },
        end() {
            if (!canUseDom) return;
            if (count > 0) count -= 1;
            if (count === 0) onClear();
        },
        isActive: () => count > 0
    };
}
let loadingCursorSpinner: HTMLDivElement | null = null;
let spinnerAnimation: Animation | null = null;
let pointerTrackingInitialized = false;
let lastPointerX: number | null = null;
let lastPointerY: number | null = null;
const pointerMoveListeners = new Set<() => void>();

const SPINNER_OFFSET_PX = 18;
const BUSY_CLASS = 'loading-cursor';
const POINTER_STORAGE_KEY = 'loadingCursorLastPointer';
const canUseLoadingCursorDom =
    typeof window !== 'undefined' && typeof document !== 'undefined';

function restoreStoredPointerPosition(): void {
    if (!canUseLoadingCursorDom || typeof sessionStorage === 'undefined') {
        return;
    }

    try {
        const raw = sessionStorage.getItem(POINTER_STORAGE_KEY);
        if (!raw) {
            return;
        }

        const parsed = JSON.parse(raw) as { x?: number; y?: number };
        if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
            lastPointerX = parsed.x;
            lastPointerY = parsed.y;
        }
    } catch {
        // Ignore storage parsing/access errors
    }
}

function persistPointerPosition(): void {
    if (!canUseLoadingCursorDom || typeof sessionStorage === 'undefined') {
        return;
    }

    if (lastPointerX === null || lastPointerY === null) {
        return;
    }

    try {
        sessionStorage.setItem(
            POINTER_STORAGE_KEY,
            JSON.stringify({ x: lastPointerX, y: lastPointerY })
        );
    } catch {
        // Ignore storage write/access errors
    }
}

export function getClampedPointerPosition(
    pointerX: number | null,
    pointerY: number | null,
    offsetPx: number
): { x: number; y: number } {
    if (!canUseLoadingCursorDom) {
        return { x: 0, y: 0 };
    }

    const fallbackX = Math.round(window.innerWidth / 2);
    const fallbackY = Math.round(window.innerHeight / 2);
    const x = pointerX ?? fallbackX;
    const y = pointerY ?? fallbackY;

    return {
        x: Math.max(0, Math.min(window.innerWidth - 1, x + offsetPx)),
        y: Math.max(0, Math.min(window.innerHeight - 1, y + offsetPx))
    };
}

export function applyClampedPointerPosition(
    element: HTMLElement,
    offsetPx: number
): void {
    const { x, y } = getClampedPointerPosition(
        lastPointerX,
        lastPointerY,
        offsetPx
    );
    element.style.left = `${x}px`;
    element.style.top = `${y}px`;
}

export function subscribePointerPosition(listener: () => void): void {
    initializePointerTracking();
    pointerMoveListeners.add(listener);
}

function updateSpinnerPosition(): void {
    if (!loadingCursorSpinner || !loadingCursorToggle.isActive()) {
        return;
    }
    applyClampedPointerPosition(loadingCursorSpinner, SPINNER_OFFSET_PX);
}

function initializePointerTracking(): void {
    if (!canUseLoadingCursorDom || pointerTrackingInitialized) {
        return;
    }

    pointerTrackingInitialized = true;
    restoreStoredPointerPosition();

    window.addEventListener('mousemove', (event: MouseEvent) => {
        lastPointerX = event.clientX;
        lastPointerY = event.clientY;
        persistPointerPosition();
        updateSpinnerPosition();
        for (const listener of pointerMoveListeners) listener();
    });
}

function getOrCreateLoadingCursorSpinner(): HTMLDivElement {
    if (!canUseLoadingCursorDom) {
        throw new Error('Loading cursor spinner requires browser DOM access.');
    }

    if (loadingCursorSpinner) {
        return loadingCursorSpinner;
    }

    const spinner = document.createElement('div');
    spinner.id = 'loading-cursor-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    Object.assign(spinner.style, {
        position: 'fixed',
        width: '12px',
        height: '12px',
        border: '2px solid var(--text-primary)',
        borderTopColor: 'transparent',
        borderRadius: '50%',
        background: 'transparent',
        pointerEvents: 'none',
        zIndex: '2147483647',
        display: 'none'
    });

    loadingCursorSpinner = spinner;
    return spinner;
}

function showCursorSpinner(body: HTMLElement): void {
    const spinner = getOrCreateLoadingCursorSpinner();
    if (!spinner.isConnected) {
        body.appendChild(spinner);
    }

    updateSpinnerPosition();
    spinner.style.display = 'block';

    if (typeof spinner.animate !== 'function') {
        return;
    }

    if (!spinnerAnimation) {
        spinnerAnimation = spinner.animate(
            [
                { transform: 'translate(-50%, -50%) rotate(0deg)' },
                { transform: 'translate(-50%, -50%) rotate(360deg)' }
            ],
            {
                duration: 700,
                iterations: Infinity,
                easing: 'linear'
            }
        );
    } else {
        spinnerAnimation.play();
    }
}

function applyLoadingCursor(): void {
    if (!canUseLoadingCursorDom) return;
    document.documentElement.classList.add(BUSY_CLASS);
    if (document.body) showCursorSpinner(document.body);
}

function clearLoadingCursor(): void {
    if (!canUseLoadingCursorDom) return;
    document.documentElement.classList.remove(BUSY_CLASS);
    if (loadingCursorSpinner) loadingCursorSpinner.style.display = 'none';
    spinnerAnimation?.pause();
}

/** Show the busy cursor while `work` runs, however it ends. */
export async function withLoadingCursor<T>(work: () => Promise<T>): Promise<T> {
    beginLoadingCursor();
    try {
        return await work();
    } finally {
        endLoadingCursor();
    }
}

const loadingCursorToggle = createRefCountedDomToggle(
    canUseLoadingCursorDom,
    applyLoadingCursor,
    clearLoadingCursor
);

export const beginLoadingCursor = (): void => loadingCursorToggle.begin();
export const endLoadingCursor = (): void => loadingCursorToggle.end();

if (canUseLoadingCursorDom) {
    initializePointerTracking();
}
