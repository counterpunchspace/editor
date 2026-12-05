/** CloudPlugin live connect / disconnect. */
import type { CloudConnectionStatus } from '../../cloud-adapter-support';
import type { PatchSyncEngine } from '../../patch-sync-engine';
import { Logger } from '../../logger';

const console = new Logger('CloudPlugin');

interface CloudPluginLiveHost {
    _activeAssetId: string | null;
    _readOnlyEngine: PatchSyncEngine | null;
    _disconnectCurrent(): void;
    _syncEngineReadOnly(): void;
    _fetchAssetLimits(assetId: string): Promise<unknown>;
    _updateConnectionStatus(
        assetId: string,
        status: CloudConnectionStatus,
        detail?: string
    ): void;
    _fetchRoomToken(
        assetId: string
    ): Promise<{ token: string; roomUrl: string }>;
    _attachLiveSession(options: {
        assetId: string;
        token: string;
        roomUrl: string;
        bridge: PatchSyncEngine;
        bootstrapMode: 'required' | 'if-present' | 'skip';
    }): Promise<void>;
}

async function attachBridgeToRoom(
    host: CloudPluginLiveHost,
    assetId: string,
    options: {
        syncReadOnlyAndLimits?: boolean;
        resolveCredentials: () => Promise<{ token: string; roomUrl: string }>;
        logMessage: string;
    }
): Promise<void> {
    const bridge = window.patchSyncEngine;
    host._disconnectCurrent();
    host._activeAssetId = assetId;
    if (options.syncReadOnlyAndLimits) {
        // Reconnecting the open font: it stays read-only through the token
        // fetch when this user was a viewer (the fetched role decides next).
        if (bridge) {
            host._readOnlyEngine = bridge;
            host._syncEngineReadOnly();
        }
        void host._fetchAssetLimits(assetId);
    }

    if (!bridge) {
        console.error('No patchSyncEngine available — load a font first');
        host._updateConnectionStatus(
            assetId,
            'error',
            'Cloud bridge not ready'
        );
        return;
    }

    const { token, roomUrl } = await options.resolveCredentials();
    if (host._activeAssetId !== assetId || window.patchSyncEngine !== bridge) {
        return;
    }
    console.log(options.logMessage);
    await host._attachLiveSession({
        assetId,
        token,
        roomUrl,
        bridge,
        bootstrapMode: 'required'
    });
}

export const cloudPluginLiveMethods = {
    async connectToRoom(
        this: CloudPluginLiveHost,
        assetId: string
    ): Promise<void> {
        await attachBridgeToRoom(this, assetId, {
            syncReadOnlyAndLimits: true,
            resolveCredentials: () => this._fetchRoomToken(assetId),
            logMessage: `Connecting to room: ${assetId}`
        });
    },

    /**
     * Dev-only: Connect directly with a pre-built token and room URL,
     * bypassing the website auth endpoint.
     */
    async connectToRoomWithToken(
        this: CloudPluginLiveHost,
        assetId: string,
        token: string,
        roomUrl: string
    ): Promise<void> {
        const hostname =
            typeof location !== 'undefined' ? location.hostname : '';
        if (hostname !== 'localhost' && hostname !== '127.0.0.1') {
            throw new Error('Direct room-token connections are disabled');
        }
        await attachBridgeToRoom(this, assetId, {
            resolveCredentials: async () => ({ token, roomUrl }),
            logMessage: `Connecting directly to room: ${assetId}`
        });
    },

    disconnectFromRoom(this: CloudPluginLiveHost): void {
        this._disconnectCurrent();
    }
};
