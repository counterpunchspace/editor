/**
 * Cycle 80 cloud/collab audit regression tests (CL-1).
 */
const { webcrypto } = require('crypto');
const { hydratedShards } = require('./helpers/hydrated-shards');
const Y = require('yjs');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');

function makeCoreBytes() {
    const coreDoc = new Y.Doc();
    const fontMap = coreDoc.getMap('font');
    fontMap.set('upm', 1000);
    fontMap.set('axes', []);
    fontMap.set('masters', []);
    fontMap.set('instances', []);
    fontMap.set('glyphOrder', []);
    const bytes = Y.encodeStateAsUpdate(coreDoc);
    coreDoc.destroy();
    return bytes;
}

function makeJwt(payload) {
    const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.sig`;
}

// An open hashes what it got in another thread, which fake timers don’t move.
const { setTimeout: realTimeout } = globalThis;
async function settled(isDone) {
    for (let i = 0; i < 500 && !isDone(); i += 1) {
        await new Promise((resolve) => realTimeout(resolve, 10));
    }
}

describe('Cycle 80 cloud/collab audit fixes (CL-1)', () => {
    let origCrypto;

    beforeEach(() => {
        origCrypto = globalThis.crypto;
        Object.defineProperty(globalThis, 'crypto', {
            value: webcrypto,
            configurable: true
        });
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
        Object.defineProperty(globalThis, 'crypto', {
            value: origCrypto,
            configurable: true
        });
        delete window.windowSync;
        delete window.patchSyncEngine;
        delete window.__cloudOpenError;
        delete window.__pendingCloudBridgeBootstrapDocuments;
        delete window.__skipCloudBridgeRebindMerge;
        delete window.__pendingSparseSession;
        delete window.__pendingSparseWorkingGlyphIds;
    });

    function createHydratingPlugin(assetId, onAttach) {
        const plugin = new CloudPlugin();
        plugin._ensureCloudUser = jest.fn().mockResolvedValue({ id: 'u1' });
        plugin._ensureCloudSizePolicy = jest.fn().mockResolvedValue(null);
        plugin._fetchAssetLimits = jest.fn().mockResolvedValue(null);
        plugin._fetchRoomToken = jest.fn().mockResolvedValue({
            token: makeJwt({
                role: 'owner',
                exp: Math.floor(Date.now() / 1000) + 600
            }),
            roomUrl: `wss://rooms.example.test/r/${assetId}`
        });
        plugin._hydrateCoreDepsConsistent = jest
            .fn()
            .mockResolvedValue(
                hydratedShards([['font-core', makeCoreBytes()]])
            );
        plugin._attachLiveSession = jest.fn(onAttach);
        return plugin;
    }

    test('CL-1: post-hydration onFontModelReady network failure schedules open retry and releases WindowSync bootstrap gate', async () => {
        const notifyCloudBootstrapPending = jest.fn();
        const notifyCloudBootstrapReady = jest.fn();
        window.windowSync = {
            notifyCloudBootstrapPending,
            notifyCloudBootstrapReady
        };
        window.patchSyncEngine = {
            setReadOnly: jest.fn()
        };

        const plugin = createHydratingPlugin('asset-cl1-retry', async () => {
            throw new TypeError('Failed to fetch');
        });
        const onFontLoaded = () => {
            queueMicrotask(() => {
                window.dispatchEvent(new CustomEvent('fontModelReady'));
            });
        };
        window.addEventListener('fontLoaded', onFontLoaded);

        try {
            await expect(plugin.openAsset('asset-cl1-retry')).rejects.toThrow(
                'Failed to fetch'
            );
            expect(notifyCloudBootstrapReady).toHaveBeenCalledTimes(1);
            expect(plugin.openAssetState.kind).toBe('retry-scheduled');
            expect(plugin.openAssetState.assetId).toBe('asset-cl1-retry');
            expect(plugin._activeAssetId).toBeNull();
        } finally {
            window.removeEventListener('fontLoaded', onFontLoaded);
            plugin._cancelOpenRetry();
        }
    });

    test('CL-1: post-hydration network failure during an active open retry keeps the retry loop alive', async () => {
        jest.useFakeTimers();
        window.windowSync = {
            notifyCloudBootstrapPending: jest.fn(),
            notifyCloudBootstrapReady: jest.fn()
        };
        window.patchSyncEngine = {
            setReadOnly: jest.fn()
        };

        const plugin = createHydratingPlugin('asset-cl1-retrying', async () => {
            throw new TypeError('Failed to fetch');
        });
        const onFontLoaded = () => {
            queueMicrotask(() => {
                window.dispatchEvent(new CustomEvent('fontModelReady'));
            });
        };
        window.addEventListener('fontLoaded', onFontLoaded);

        try {
            plugin._scheduleOpenRetry('asset-cl1-retrying');
            expect(plugin.openAssetState.kind).toBe('retry-scheduled');
            expect(plugin.openAssetState.attempt).toBe(1);

            // Trigger the first scheduled retry (1000ms base delay).
            await jest.advanceTimersByTimeAsync(1100);
            await settled(() => plugin.openAssetState.attempt === 2);

            expect(plugin._attachLiveSession).toHaveBeenCalledTimes(1);
            expect(plugin.openAssetState.kind).toBe('retry-scheduled');
            expect(plugin.openAssetState.attempt).toBe(2);
            expect(
                window.windowSync.notifyCloudBootstrapReady
            ).toHaveBeenCalledTimes(1);
        } finally {
            window.removeEventListener('fontLoaded', onFontLoaded);
            plugin._cancelOpenRetry();
        }
    });

    test('CL-1: awaitLiveBridge: false still disconnects and releases WindowSync bootstrap gate on post-hydration failure', async () => {
        const notifyCloudBootstrapPending = jest.fn();
        const notifyCloudBootstrapReady = jest.fn();
        window.windowSync = {
            notifyCloudBootstrapPending,
            notifyCloudBootstrapReady
        };
        window.patchSyncEngine = {
            setReadOnly: jest.fn()
        };

        const plugin = createHydratingPlugin('asset-cl1-bg', async () => {
            throw new TypeError('Failed to fetch');
        });
        plugin._handleBackgroundBridgeBootstrapFailure = jest.fn();
        const onFontLoaded = () => {
            queueMicrotask(() => {
                window.dispatchEvent(new CustomEvent('fontModelReady'));
            });
        };
        window.addEventListener('fontLoaded', onFontLoaded);

        try {
            await plugin._openAssetInternal('asset-cl1-bg', {
                awaitLiveBridge: false
            });
            await settled(
                () =>
                    plugin._handleBackgroundBridgeBootstrapFailure.mock.calls
                        .length > 0
            );
            expect(
                plugin._handleBackgroundBridgeBootstrapFailure
            ).toHaveBeenCalledTimes(1);
            expect(notifyCloudBootstrapReady).toHaveBeenCalledTimes(1);
            expect(plugin._activeAssetId).toBeNull();
        } finally {
            window.removeEventListener('fontLoaded', onFontLoaded);
        }
    });

    test('83002: canMutateCurrentAsset checks outlineEditor.currentGlyphName over drifted text-run getCurrentGlyphName', () => {
        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-sparse-83002';
        plugin._liveSession = {
            walHealth: 'ready',
            accessRevoked: false,
            reconnectForbidden: false
        };
        plugin._assetRoles = new Map([['asset-sparse-83002', 'owner']]);

        window.fontManager = {
            currentFont: {
                isCloudBacked: () => true
            }
        };
        window.windowRole = { isLinkedWindow: () => false };
        window.patchSyncEngine = {
            hasSparseWorkingSet: () => true,
            isSparseWorkingGlyphName: (name) => name === 'alef-ar',
            listSparseWriteBlockers: () => []
        };
        // Text-run cursor drifted onto an unloaded glyph ('beh-ar') after a
        // sparse recompile, while outlineEditor is still actively editing
        // 'alef-ar' (which is in the sparse working set).
        window.glyphCanvas = {
            outlineEditor: {
                active: true,
                currentGlyphName: 'alef-ar'
            },
            getCurrentGlyphName: () => 'beh-ar'
        };

        expect(plugin.canMutateCurrentAsset()).toBe(true);
    });
});
