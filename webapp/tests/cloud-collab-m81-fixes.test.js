/**
 * Cycle 81 cloud/collab audit regression tests (CL-1).
 */
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');

describe('Cycle 81 cloud/collab audit fixes (CL-1)', () => {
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

    test('CL-1: external openAsset during retry auth-probe (probe returns true) cancels retry and never fires a stray timer', async () => {
        jest.useFakeTimers();
        window.windowSync = {
            notifyCloudBootstrapPending: jest.fn(),
            notifyCloudBootstrapReady: jest.fn()
        };

        const plugin = new CloudPlugin();
        const probeDeferred = createDeferred();
        const externalOpenDeferred = createDeferred();
        let openCalls = 0;

        plugin._openAssetInternal = jest.fn(async () => {
            openCalls += 1;
            if (openCalls === 1) {
                throw new Error('Authentication required');
            }
            if (openCalls === 2) {
                await externalOpenDeferred.promise;
                return;
            }
            return;
        });
        plugin._authFailureIsUnreachableBackend = jest.fn(
            () => probeDeferred.promise
        );

        try {
            plugin._scheduleOpenRetry('asset-cl1-probe-true');
            expect(plugin.openAssetState.kind).toBe('retry-scheduled');

            // Fire the first scheduled retry (1000ms base delay). It rejects
            // with 'Authentication required' and pauses inside the async probe.
            await jest.advanceTimersByTimeAsync(1100);
            expect(openCalls).toBe(1);
            expect(
                plugin._authFailureIsUnreachableBackend
            ).toHaveBeenCalledTimes(1);

            // While the probe is still in flight, the user invokes openAsset.
            const externalOpen = plugin.openAsset('asset-cl1-probe-true');
            expect(openCalls).toBe(2);
            expect(plugin.openAssetState.kind).toBe('opening');

            // The old retry's probe now resolves true (unreachable). It must
            // NOT overwrite the active 'opening' state with 'retry-scheduled'.
            probeDeferred.resolve(true);
            await Promise.resolve();
            await Promise.resolve();

            expect(plugin.openAssetState.kind).toBe('opening');

            // The user's open now succeeds.
            externalOpenDeferred.resolve();
            await externalOpen;

            expect(plugin.openAssetState.kind).toBe('idle');

            // Advancing timers well past the retry backoff must NOT re-open.
            await jest.advanceTimersByTimeAsync(30_000);
            expect(openCalls).toBe(2);
            expect(plugin.openAssetState.kind).toBe('idle');
        } finally {
            plugin._cancelOpenRetry();
        }
    });

    test('CL-1: external openAsset during retry auth-probe (probe returns false) keeps opening state and deduplicates concurrent opens', async () => {
        jest.useFakeTimers();
        window.windowSync = {
            notifyCloudBootstrapPending: jest.fn(),
            notifyCloudBootstrapReady: jest.fn()
        };

        const plugin = new CloudPlugin();
        const probeDeferred = createDeferred();
        const externalOpenDeferred = createDeferred();
        let openCalls = 0;

        plugin._openAssetInternal = jest.fn(async () => {
            openCalls += 1;
            if (openCalls === 1) {
                throw new Error('Authentication required');
            }
            await externalOpenDeferred.promise;
        });
        plugin._authFailureIsUnreachableBackend = jest.fn(
            () => probeDeferred.promise
        );

        try {
            plugin._scheduleOpenRetry('asset-cl1-probe-false');
            await jest.advanceTimersByTimeAsync(1100);
            expect(openCalls).toBe(1);

            // External open arrives while the probe is in flight.
            const externalOpen = plugin.openAsset('asset-cl1-probe-false');
            expect(openCalls).toBe(2);
            expect(plugin.openAssetState.kind).toBe('opening');

            // Probe resolves false (backend reachable). It must NOT reset the
            // in-flight external open's state back to 'idle'.
            probeDeferred.resolve(false);
            await Promise.resolve();
            await Promise.resolve();

            expect(plugin.openAssetState.kind).toBe('opening');

            // A concurrent openAsset for the same asset must deduplicate onto
            // the in-flight external open rather than starting a 3rd call.
            const concurrentOpen = plugin.openAsset('asset-cl1-probe-false');
            expect(openCalls).toBe(2);

            externalOpenDeferred.resolve();
            await Promise.all([externalOpen, concurrentOpen]);
            expect(plugin.openAssetState.kind).toBe('idle');
        } finally {
            plugin._cancelOpenRetry();
        }
    });
});
