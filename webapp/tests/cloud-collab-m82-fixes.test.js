/**
 * Cycle 82 cloud/collab audit regression tests (CL-1).
 */
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');

describe('Cycle 82 cloud/collab audit fixes (CL-1)', () => {
    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
        delete window.windowSync;
        delete window.patchSyncEngine;
        delete window.__cloudOpenError;
    });

    function createDeferred() {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => {
            resolve = res;
            reject = rej;
        });
        return { promise, resolve, reject };
    }

    test('CL-1: retry openAsset during initial auth-probe starts a fresh open and supersedes the stale probe', async () => {
        jest.useFakeTimers();
        window.windowSync = {
            notifyCloudBootstrapPending: jest.fn(),
            notifyCloudBootstrapReady: jest.fn()
        };

        const plugin = new CloudPlugin();
        const probeDeferred = createDeferred();
        const secondOpenDeferred = createDeferred();
        let openCalls = 0;

        plugin._openAssetInternal = jest.fn(async () => {
            openCalls += 1;
            if (openCalls === 1) {
                throw new Error('Authentication required');
            }
            await secondOpenDeferred.promise;
        });
        plugin._authFailureIsUnreachableBackend = jest.fn(
            () => probeDeferred.promise
        );

        try {
            // First open fails with 'Authentication required' and pauses inside
            // _authFailureIsUnreachableBackend.
            const firstOpen = plugin.openAsset('asset-cl1-opening-probe');
            const firstOpenResult = firstOpen.catch((err) => err);

            // Flush microtasks so _openAssetInternal rejects and catch enters probe.
            await Promise.resolve();
            await Promise.resolve();
            expect(openCalls).toBe(1);
            expect(
                plugin._authFailureIsUnreachableBackend
            ).toHaveBeenCalledTimes(1);

            // While the probe is in flight, the user retries openAsset for the
            // same asset. It must start a fresh open rather than returning the
            // already-rejected first openPromise.
            const secondOpen = plugin.openAsset('asset-cl1-opening-probe');
            expect(openCalls).toBe(2);
            expect(plugin.openAssetState.kind).toBe('opening');

            // The stale probe now resolves true (unreachable). Because the
            // second open bumped generation, it must NOT overwrite 'opening'
            // with 'retry-scheduled' or schedule a stray retry timer.
            probeDeferred.resolve(true);
            const firstError = await firstOpenResult;
            expect(firstError).toBeInstanceOf(Error);
            expect(firstError.message).toBe('Authentication required');
            expect(plugin.openAssetState.kind).toBe('opening');

            // The second open succeeds cleanly.
            secondOpenDeferred.resolve();
            await secondOpen;
            expect(plugin.openAssetState.kind).toBe('idle');

            // Advancing timers must NOT trigger any stray retry open.
            await jest.advanceTimersByTimeAsync(30_000);
            expect(openCalls).toBe(2);
            expect(plugin.openAssetState.kind).toBe('idle');
        } finally {
            plugin._cancelOpenRetry();
        }
    });

    test('CL-1: initial auth-probe still schedules retry when no concurrent openAsset arrives', async () => {
        jest.useFakeTimers();
        window.windowSync = {
            notifyCloudBootstrapPending: jest.fn(),
            notifyCloudBootstrapReady: jest.fn()
        };

        const plugin = new CloudPlugin();
        const probeDeferred = createDeferred();

        plugin._openAssetInternal = jest.fn(async () => {
            throw new Error('Authentication required');
        });
        plugin._authFailureIsUnreachableBackend = jest.fn(
            () => probeDeferred.promise
        );

        try {
            const firstOpen = plugin.openAsset('asset-cl1-no-race');
            const firstOpenResult = firstOpen.catch((err) => err);

            await Promise.resolve();
            await Promise.resolve();
            expect(
                plugin._authFailureIsUnreachableBackend
            ).toHaveBeenCalledTimes(1);
            expect(plugin.openAssetState.kind).toBe('idle');

            probeDeferred.resolve(true);
            const firstError = await firstOpenResult;
            expect(firstError).toBeInstanceOf(Error);
            expect(firstError.message).toBe('Authentication required');
            expect(plugin.openAssetState.kind).toBe('retry-scheduled');
        } finally {
            plugin._cancelOpenRetry();
        }
    });
});
