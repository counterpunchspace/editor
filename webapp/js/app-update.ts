// Moving every open Counterpunch window to a new version together.
//
// A new version installs in the background and waits. Once it takes over
// (Update in Preferences or in the launcher), every window learns about it
// here. Windows that hold no unsaved work reload into the new version; the
// others keep their work and offer a reload. Linked windows only link with
// windows of the same build (font-windows/window-registry.ts), so a window
// that is still on the old version never mixes with the new ones.

/** This window's build. Linked windows must share it. */
export const APP_BUILD = `${process.env.EDITOR_VERSION ?? ''}+${process.env.BUILD_HASH_FULL ?? ''}`;

export const AUTO_UPDATE_STORAGE_KEY = 'counterpunch_auto_update';
const SW_STATE_CACHE_NAME = 'counterpunch-sw-state';
const SW_PREFS_PATH = './__sw-prefs';
const MANUAL_INSTALL_WINDOW_MS = 2 * 60 * 1000;

let applying = false;

/**
 * Whether automatic updates are enabled. Defaults to `true` when unset so
 * existing users opt into automatic updates automatically.
 */
export function isAutoUpdateEnabled(): boolean {
    try {
        return localStorage.getItem(AUTO_UPDATE_STORAGE_KEY) !== 'false';
    } catch {
        return true;
    }
}

async function patchSwPrefs(patch: Record<string, unknown>): Promise<void> {
    if (typeof caches === 'undefined' || typeof window === 'undefined') {
        return;
    }
    try {
        const cache = await caches.open(SW_STATE_CACHE_NAME);
        const prefsUrl = new URL(SW_PREFS_PATH, window.location.href).href;
        const existing = await cache.match(prefsUrl);
        const current = existing
            ? ((await existing.json().catch(() => null)) as Record<
                  string,
                  unknown
              > | null) || {}
            : {};
        const next = { ...current, ...patch };
        await cache.put(
            prefsUrl,
            new Response(JSON.stringify(next), {
                headers: { 'Content-Type': 'application/json' }
            })
        );
    } catch {
        // Ignore Cache Storage errors (e.g. restricted contexts or jsdom).
    }
}

/** Mirror the automatic-updates preference into Service Worker storage. */
export async function syncAutoUpdatePreferenceToSw(
    enabled: boolean = isAutoUpdateEnabled()
): Promise<void> {
    await patchSwPrefs({ autoUpdate: enabled });
    try {
        const registration = await navigator.serviceWorker?.getRegistration();
        registration?.active?.postMessage({
            type: 'SET_AUTO_UPDATE',
            enabled
        });
    } catch {
        // Ignore if no service worker is registered.
    }
}

/** Persist the automatic-updates preference and notify the Service Worker. */
export async function setAutoUpdateEnabled(enabled: boolean): Promise<void> {
    try {
        localStorage.setItem(
            AUTO_UPDATE_STORAGE_KEY,
            enabled ? 'true' : 'false'
        );
    } catch {
        // Ignore storage quota / private-mode failures.
    }
    await syncAutoUpdatePreferenceToSw(enabled);
}

/**
 * Permit one explicit manual update install even when automatic updates are
 * turned off.
 */
export async function allowManualInstallOnce(): Promise<void> {
    await patchSwPrefs({
        manualInstallAllowedUntil: Date.now() + MANUAL_INSTALL_WINDOW_MS
    });
    try {
        const registration = await navigator.serviceWorker?.getRegistration();
        registration?.active?.postMessage({ type: 'ALLOW_MANUAL_INSTALL' });
    } catch {
        // Ignore if no service worker is registered.
    }
}

/** This window asked for the update and reloads by itself. */
export function markApplyingUpdate(): void {
    applying = true;
}

export const isApplyingUpdate = () => applying;

/**
 * Whether a window reloads once a new version has taken over.
 * - The window that asked for the update reloads by itself.
 * - A window with unsaved work keeps it and asks instead.
 * - A same-font view window follows its main window.
 */
export function shouldReloadForUpdate(state: {
    applying: boolean;
    hasUnsavedWork: boolean;
    isView?: boolean;
    mainHasUnsavedWork?: boolean;
}): boolean {
    if (state.applying) return false;
    if (state.isView) return !state.mainHasUnsavedWork;
    return !state.hasUnsavedWork;
}

/**
 * Call `handler` once when a newer version takes over this page. The very
 * first install of the service worker is not an update.
 */
export function onNewVersionActive(handler: () => void): void {
    const sw =
        typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
    if (!sw?.controller) return;
    let fired = false;
    const fire = () => {
        if (fired) return;
        fired = true;
        handler();
    };
    sw.addEventListener('message', (event: MessageEvent) => {
        if ((event.data as { type?: unknown } | null)?.type === 'SW_UPDATED')
            fire();
    });
    sw.addEventListener('controllerchange', fire);
}

/** A downloaded update that waits to take over, if any. */
export async function waitingUpdate(): Promise<ServiceWorker | null> {
    const sw = navigator.serviceWorker;
    if (!sw?.controller) return null;
    const registration = await sw.getRegistration();
    return registration?.waiting ?? null;
}

const RELEASES_URL = 'https://github.com/counterpunchspace/editor/releases/tag';
const WORKER_VERSION_TIMEOUT_MS = 2000;

/** The release page of a version, by its tag. */
export const releaseNotesUrl = (tag: string) => `${RELEASES_URL}/${tag}`;

export type WorkerVersion = { tag: string; displayVersion: string };

/** Ask a service worker which version it holds. */
export function workerVersion(
    worker: ServiceWorker
): Promise<WorkerVersion | null> {
    return new Promise((resolve) => {
        const channel = new MessageChannel();
        const timeoutId = setTimeout(
            () => resolve(null),
            WORKER_VERSION_TIMEOUT_MS
        );
        channel.port1.onmessage = (event: MessageEvent) => {
            clearTimeout(timeoutId);
            const data: unknown = event.data;
            if (
                data &&
                typeof data === 'object' &&
                'version' in data &&
                typeof data.version === 'string'
            ) {
                resolve({
                    tag: data.version,
                    displayVersion:
                        'displayVersion' in data &&
                        typeof data.displayVersion === 'string'
                            ? data.displayVersion
                            : data.version
                });
                return;
            }
            resolve(null);
        };
        worker.postMessage({ type: 'GET_VERSION' }, [channel.port2]);
    });
}

/** Let the waiting update take over; every window then follows. */
export function activateUpdate(worker: ServiceWorker): void {
    markApplyingUpdate();
    worker.postMessage({ type: 'SKIP_WAITING' });
}
