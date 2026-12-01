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

export const cloudPluginLiveMethods = {
    async connectToRoom(this: object, assetId: string): Promise<void> {
        const host = this as CloudPluginLiveHost;
        const bridge = window.patchSyncEngine;
        host._disconnectCurrent();
        host._activeAssetId = assetId;
        // Reconnecting the open font: it stays read-only through the token
        // fetch when this user was a viewer (the fetched role decides next).
        if (bridge) {
            host._readOnlyEngine = bridge;
            host._syncEngineReadOnly();
        }
        void host._fetchAssetLimits(assetId);

        if (!bridge) {
            console.error('No patchSyncEngine available — load a font first');
            host._updateConnectionStatus(
                assetId,
                'error',
                'Cloud bridge not ready'
            );
            return;
        }

        const { token, roomUrl } = await host._fetchRoomToken(assetId);
        if (
            host._activeAssetId !== assetId ||
            window.patchSyncEngine !== bridge
        ) {
            return;
        }
        console.log(`Connecting to room: ${assetId}`);
        await host._attachLiveSession({
            assetId,
            token,
            roomUrl,
            bridge,
            bootstrapMode: 'required'
        });
    },

    /**
     * Dev-only: Connect directly with a pre-built token and room URL,
     * bypassing the website auth endpoint.
     */
    async connectToRoomWithToken(
        this: object,
        assetId: string,
        token: string,
        roomUrl: string
    ): Promise<void> {
        const host = this as CloudPluginLiveHost;
        const hostname =
            typeof location !== 'undefined' ? location.hostname : '';
        if (hostname !== 'localhost' && hostname !== '127.0.0.1') {
            throw new Error('Direct room-token connections are disabled');
        }
        const bridge = window.patchSyncEngine;
        host._disconnectCurrent();
        host._activeAssetId = assetId;

        if (!bridge) {
            console.error('No patchSyncEngine available — load a font first');
            host._updateConnectionStatus(
                assetId,
                'error',
                'Cloud bridge not ready'
            );
            return;
        }

        console.log(`Connecting directly to room: ${assetId}`);
        await host._attachLiveSession({
            assetId,
            token,
            roomUrl,
            bridge,
            bootstrapMode: 'required'
        });
    },

    disconnectFromRoom(this: object): void {
        (this as CloudPluginLiveHost)._disconnectCurrent();
    }
};
