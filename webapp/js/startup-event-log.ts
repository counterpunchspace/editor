/** Longest string the startup log keeps; a font’s JSON is a string too. */
const MAX_LOGGED_STRING_LENGTH = 1000;

function isLoggablePrimitive(value: unknown): boolean {
    if (typeof value === 'string')
        return value.length <= MAX_LOGGED_STRING_LENGTH;
    return (
        value === null ||
        (typeof value !== 'object' && typeof value !== 'function')
    );
}

/**
 * Primitives only: the browser console keeps every logged object alive, so
 * logging a font, its proxy or its session keeps that font in memory for good.
 */
function summarizeStartupEvent(
    eventName: string,
    event: Event
): Record<string, unknown> {
    const detail = (event as CustomEvent<Record<string, unknown> | undefined>)
        .detail;

    if (!detail || typeof detail !== 'object') {
        return {};
    }

    if (eventName === 'fontLoaded') {
        return {
            path: detail.path ?? null,
            sourcePluginId:
                (
                    detail.sourcePlugin as { getId?: () => string } | undefined
                )?.getId?.() ??
                (detail.sourcePlugin as { id?: string } | undefined)?.id ??
                null
        };
    }

    if (eventName === 'fontModelReady') {
        return { path: detail.path ?? null };
    }

    if (eventName === 'fontOpenLifecycle') {
        return {
            openSessionId: detail.openSessionId ?? null,
            phase: detail.phase ?? null,
            reason: detail.reason ?? null,
            path: detail.path ?? null,
            sourcePluginId: detail.sourcePluginId ?? null,
            canvasReady: detail.canvasReady ?? null,
            startupFinalizeStarted: detail.startupFinalizeStarted ?? null
        };
    }

    if (eventName === 'editingFontCompiled') {
        return {
            changeVersion: detail.changeVersion ?? null,
            duration: detail.duration ?? null,
            error: detail.error ?? null
        };
    }

    return Object.fromEntries(
        Object.entries(detail).filter(([, value]) => isLoggablePrimitive(value))
    );
}

export function registerStartupEventLogging(): void {
    const startupEvents = [
        'unsupportedBrowserContinue',
        'fontLoaded',
        'fontOpenLifecycle',
        'fontModelReady',
        'canvasInitialReady',
        'editingFontCompiled',
        'fontReady'
    ];

    for (const eventName of startupEvents) {
        window.addEventListener(eventName, (event: Event) => {
            console.log(
                `[StartupEvent] ${eventName}`,
                summarizeStartupEvent(eventName, event)
            );
        });
    }
}
