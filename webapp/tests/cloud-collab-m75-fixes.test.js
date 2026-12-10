/**
 * Cycle 75 cloud/collab audit regression tests (CL-1).
 */
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');

describe('Cycle 75 cloud/collab audit fixes (CL-1)', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.windowSync;
        delete window.__cloudOpenError;
    });

    test('CL-1: pre-attach _fetchRoomToken failure never enters bootstrap pending (CT-356) and releases WindowSync gate', async () => {
        const notifyCloudBootstrapPending = jest.fn();
        const notifyCloudBootstrapReady = jest.fn();
        window.windowSync = {
            notifyCloudBootstrapPending,
            notifyCloudBootstrapReady
        };

        const plugin = new CloudPlugin();
        plugin._ensureCloudUser = jest.fn().mockResolvedValue({ id: 'u1' });
        plugin._ensureCloudSizePolicy = jest.fn().mockResolvedValue(null);
        plugin._fetchAssetLimits = jest.fn().mockResolvedValue(null);
        plugin._fetchRoomToken = jest
            .fn()
            .mockRejectedValue(new Error('403 Forbidden'));
        const disconnectSpy = jest.spyOn(plugin, '_disconnectCurrent');

        await expect(plugin.openAsset('asset-cl1-token')).rejects.toThrow(
            '403 Forbidden'
        );

        expect(disconnectSpy).not.toHaveBeenCalled();
        expect(notifyCloudBootstrapPending).not.toHaveBeenCalled();
        expect(notifyCloudBootstrapReady).toHaveBeenCalledTimes(1);
    });

    test('CL-1: pre-attach hydration failure never enters bootstrap pending (CT-356) and releases WindowSync gate', async () => {
        const notifyCloudBootstrapPending = jest.fn();
        const notifyCloudBootstrapReady = jest.fn();
        window.windowSync = {
            notifyCloudBootstrapPending,
            notifyCloudBootstrapReady
        };

        const plugin = new CloudPlugin();
        plugin._ensureCloudUser = jest.fn().mockResolvedValue({ id: 'u1' });
        plugin._ensureCloudSizePolicy = jest.fn().mockResolvedValue(null);
        plugin._fetchAssetLimits = jest.fn().mockResolvedValue(null);
        plugin._fetchRoomToken = jest.fn().mockResolvedValue({
            token: 'tok-1',
            roomUrl: 'wss://rooms.example.test/r/asset-cl1-hydrate'
        });
        plugin._hydrateCoreDepsConsistent = jest
            .fn()
            .mockRejectedValue(new Error('Published glyph shards not found'));
        const disconnectSpy = jest.spyOn(plugin, '_disconnectCurrent');

        await expect(plugin.openAsset('asset-cl1-hydrate')).rejects.toThrow(
            'Published glyph shards not found'
        );

        expect(disconnectSpy).not.toHaveBeenCalled();
        expect(notifyCloudBootstrapPending).not.toHaveBeenCalled();
        expect(notifyCloudBootstrapReady).toHaveBeenCalledTimes(1);
    });

    test('CL-1: superseded openAsset failure does not prematurely release newer open bootstrap gate', async () => {
        const notifyCloudBootstrapPending = jest.fn();
        const notifyCloudBootstrapReady = jest.fn();
        window.windowSync = {
            notifyCloudBootstrapPending,
            notifyCloudBootstrapReady
        };

        let rejectFirstToken;
        let rejectSecondToken;
        const firstTokenPromise = new Promise((_, reject) => {
            rejectFirstToken = reject;
        });
        const secondTokenPromise = new Promise((_, reject) => {
            rejectSecondToken = reject;
        });

        const plugin = new CloudPlugin();
        plugin._ensureCloudUser = jest.fn().mockResolvedValue({ id: 'u1' });
        plugin._ensureCloudSizePolicy = jest.fn().mockResolvedValue(null);
        plugin._fetchAssetLimits = jest.fn().mockResolvedValue(null);
        plugin._fetchRoomToken = jest
            .fn()
            .mockImplementationOnce(() => firstTokenPromise)
            .mockImplementationOnce(() => secondTokenPromise);

        const firstOpen = plugin.openAsset('asset-old');
        // Wait a microtask so firstOpen passes _ensureCloudUser and reaches _fetchRoomToken.
        await Promise.resolve();
        await Promise.resolve();

        const secondOpen = plugin.openAsset('asset-new');
        await Promise.resolve();
        await Promise.resolve();

        expect(notifyCloudBootstrapPending).not.toHaveBeenCalled();
        expect(notifyCloudBootstrapReady).not.toHaveBeenCalled();

        // First open rejects after being superseded by secondOpen: must NOT release gate.
        rejectFirstToken(new Error('stale open failed'));
        await expect(firstOpen).rejects.toThrow('stale open failed');
        expect(notifyCloudBootstrapReady).not.toHaveBeenCalled();

        // Now secondOpen fails: IT owns the current generation and MUST release the gate.
        rejectSecondToken(new Error('current open failed'));
        await expect(secondOpen).rejects.toThrow('current open failed');
        expect(notifyCloudBootstrapReady).toHaveBeenCalledTimes(1);
    });
});
