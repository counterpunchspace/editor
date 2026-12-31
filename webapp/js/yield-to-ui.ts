/**
 * Let the browser paint and handle input between chunks of CPU/network work.
 * Seed/hydrate loops must await this so Cancel stays clickable.
 */

export function yieldToUi(): Promise<void> {
    const schedulerWithYield = (
        globalThis as typeof globalThis & {
            scheduler?: { yield?: () => Promise<void> };
        }
    ).scheduler;
    if (typeof schedulerWithYield?.yield === 'function') {
        return schedulerWithYield.yield();
    }
    return new Promise((resolve) => {
        setTimeout(resolve, 0);
    });
}

export function throwIfAborted(signal?: AbortSignal | null): void {
    if (!signal?.aborted) {
        return;
    }
    if (signal.reason instanceof Error) {
        throw signal.reason;
    }
    throw new DOMException('The operation was aborted.', 'AbortError');
}

export function waitForNextAnimationFrame(): Promise<void> {
    return new Promise((resolve) => {
        const nextFrame =
            (typeof window !== 'undefined' && window.requestAnimationFrame) ||
            globalThis.requestAnimationFrame ||
            ((callback: FrameRequestCallback) =>
                setTimeout(() => callback(performance.now()), 0));

        nextFrame(() => resolve());
    });
}

/**
 * Lets every task that already waits run first, such as a worker’s reply or
 * a message of another window. A hidden window throttles setTimeout to one
 * call per second (per minute after a while); message events it does not.
 */
export function yieldToEventLoop(): Promise<void> {
    if (typeof MessageChannel === 'undefined')
        return new Promise((resolve) => setTimeout(resolve, 0));
    return new Promise((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
            channel.port1.close();
            channel.port2.close?.();
            resolve();
        };
        channel.port2.postMessage(null);
    });
}
