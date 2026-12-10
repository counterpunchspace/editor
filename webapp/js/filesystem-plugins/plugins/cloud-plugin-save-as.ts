/** CloudPlugin saveAs pipeline. */
import {
    CloudAdapter,
    type CloudSeededShardAttestation
} from '../../cloud-adapter';
import {
    canReuseRoomToken,
    rememberLoadedDocumentLogCursors,
    ROOM_TOKEN_REUSE_MIN_TTL_MS,
    type CloudAssetRole
} from '../../cloud-adapter-support';
import type { PatchSyncEngine } from '../../patch-sync-engine';
import type { EncodedShard } from '../cloud-document-set';
import { seedDocumentSetWithProgress } from '../cancellable-shard-transfer';
import {
    estimateCloudTransferTimeoutMs,
    formatCloudByteCount,
    prepareAndCreatePendingCloudAsset,
    recaptureCloudSaveSeedAfterDisconnect,
    recaptureCloudSaveSeedIfBridgeChanged,
    type CloudPendingAssetHost,
    type CloudSaveSeedCapture
} from './cloud-plugin-support';
import { Logger } from '../../logger';

const console = new Logger('CloudPlugin');

interface CloudPluginSaveAsHost extends CloudPendingAssetHost {
    _activeAssetId: string | null;
    _ensureCloudSizePolicy(): Promise<{ maxCloudAssetBytes: number } | null>;
    _warnBeforeNearLimitCloudSave(seed: CloudSaveSeedCapture): void;
    _fetchRoomToken(
        assetId: string
    ): Promise<{ token: string; roomUrl: string }>;
    _disconnectCurrent(): void;
    _abortPendingAsset(assetId: string): Promise<void>;
    _attachLiveSession(options: {
        assetId: string;
        token: string;
        roomUrl: string;
        bridge: PatchSyncEngine;
        bootstrapMode: 'required' | 'if-present' | 'skip';
        checkpointLogId?: number;
        connectedTimeoutMs?: number;
    }): Promise<void>;
    _finalizePendingAsset(
        assetId: string,
        options: {
            shards: EncodedShard[];
            receipts: CloudSeededShardAttestation[];
            glyphCount: number;
        }
    ): Promise<void>;
    _cacheAssetRole(assetId: string, role?: CloudAssetRole | null): void;
    _fetchAssetLimits(assetId: string): Promise<unknown>;
    _finalizeCurrentFontAsSavedCloudAsset(assetId: string): void;
}

export const cloudPluginSaveAsMethods = {
    async saveAs(this: CloudPluginSaveAsHost, name: string): Promise<string> {
        const prepared = await prepareAndCreatePendingCloudAsset(
            this,
            name,
            async (captured) => {
                const sizePolicy = await this._ensureCloudSizePolicy();
                if (
                    sizePolicy &&
                    captured.byteLength > sizePolicy.maxCloudAssetBytes
                ) {
                    throw new Error(
                        `Cloud save blocked: font is ${formatCloudByteCount(captured.byteLength)} but the current cloud tier only supports up to ${formatCloudByteCount(sizePolicy.maxCloudAssetBytes)}.`
                    );
                }
                this._warnBeforeNearLimitCloudSave(captured);
            }
        );
        const { asset } = prepared;
        let { seed } = prepared;
        const assetId = asset.id;

        let token: string;
        let roomUrl: string;
        let seeder: CloudAdapter | null = null;
        let seededCheckpointLogId: number | null = null;
        let seedReceipts: CloudSeededShardAttestation[] = [];
        try {
            ({ token, roomUrl } = await this._fetchRoomToken(assetId));
            seed = await recaptureCloudSaveSeedIfBridgeChanged(seed);
            seeder = new CloudAdapter({
                assetId,
                websiteBaseUrl: this._websiteBaseUrl
            });
            const seeded = await seedDocumentSetWithProgress({
                seeder,
                token,
                roomUrl,
                shards: seed.shards,
                glyphCount: seed.glyphCount
            });
            seededCheckpointLogId =
                seeded && typeof seeded === 'object'
                    ? seeded.coreCheckpointLogId
                    : typeof seeded === 'number'
                      ? seeded
                      : null;
            if (
                seeded &&
                typeof seeded === 'object' &&
                Array.isArray(seeded.attestations)
            ) {
                seedReceipts = seeded.attestations;
            }
        } catch (error) {
            seeder?.disconnect();
            seeder = null;
            await this._abortPendingAsset(assetId).catch((abortError) => {
                console.warn(
                    '[CloudPlugin]',
                    'Failed to abort pending cloud asset after seed failure:',
                    abortError
                );
            });
            throw error;
        }

        let attachMs = 0;
        let finalizeMs = 0;
        try {
            this._disconnectCurrent();
            const attachCredentials = canReuseRoomToken(
                token,
                ROOM_TOKEN_REUSE_MIN_TTL_MS,
                { reuseNonJwt: true }
            )
                ? { token, roomUrl }
                : await this._fetchRoomToken(assetId);

            // Cloud Font A's session stayed live during upload so a cancelled
            // or failed Save As leaves it intact (CT-356). Now that it is
            // disconnected, check whether seed.bridge mutated while uploading
            // and push any changed shards before attaching with bootstrapMode
            // 'skip' so Cloud Font B matches seed.bridge byte-for-byte (CT-358).
            const postDisconnect =
                await recaptureCloudSaveSeedAfterDisconnect(seed);
            if (postDisconnect.changedShards.length > 0 && seeder) {
                const deltaSeeded = await seedDocumentSetWithProgress({
                    seeder,
                    token: attachCredentials.token,
                    roomUrl: attachCredentials.roomUrl,
                    shards: postDisconnect.changedShards,
                    glyphCount: postDisconnect.seed.glyphCount
                });
                const deltaCoreCheckpoint =
                    deltaSeeded && typeof deltaSeeded === 'object'
                        ? deltaSeeded.coreCheckpointLogId
                        : typeof deltaSeeded === 'number'
                          ? deltaSeeded
                          : null;
                if (deltaCoreCheckpoint !== null) {
                    seededCheckpointLogId = deltaCoreCheckpoint;
                }
                if (
                    deltaSeeded &&
                    typeof deltaSeeded === 'object' &&
                    Array.isArray(deltaSeeded.attestations)
                ) {
                    const receiptByShardId = new Map<
                        string,
                        CloudSeededShardAttestation
                    >();
                    for (const receipt of seedReceipts) {
                        receiptByShardId.set(receipt.shardId, receipt);
                    }
                    for (const receipt of deltaSeeded.attestations) {
                        receiptByShardId.set(receipt.shardId, receipt);
                    }
                    const latestShardIds = new Set(
                        postDisconnect.seed.shards.map(
                            (shard) => shard.documentId
                        )
                    );
                    seedReceipts = [...receiptByShardId.values()].filter(
                        (receipt) => latestShardIds.has(receipt.shardId)
                    );
                }
                seed = postDisconnect.seed;
            } else if (postDisconnect.seed !== seed) {
                const latestShardIds = new Set(
                    postDisconnect.seed.shards.map((shard) => shard.documentId)
                );
                seedReceipts = seedReceipts.filter((receipt) =>
                    latestShardIds.has(receipt.shardId)
                );
                seed = postDisconnect.seed;
            }
            seeder?.disconnect();
            seeder = null;

            if (seedReceipts.length) {
                rememberLoadedDocumentLogCursors(
                    seed.bridge,
                    seedReceipts.map(
                        (receipt) =>
                            [receipt.shardId, receipt.checkpointLogId] as const
                    ),
                    'save-as-seed'
                );
            }
            const attachStartedAt = performance.now();
            // Set active asset before attaching so status, read-only, offline
            // limit, and catch-up callbacks during attach/finalize match it.
            // The catch block below calls _disconnectCurrent() on failure.
            this._activeAssetId = assetId;
            await this._attachLiveSession({
                assetId,
                token: attachCredentials.token,
                roomUrl: attachCredentials.roomUrl,
                bridge: seed.bridge,
                bootstrapMode: 'skip',
                ...(seededCheckpointLogId !== null
                    ? { checkpointLogId: seededCheckpointLogId }
                    : {}),
                connectedTimeoutMs: estimateCloudTransferTimeoutMs(
                    seed.byteLength
                )
            });
            attachMs = performance.now() - attachStartedAt;
            const finalizeStartedAt = performance.now();
            await this._finalizePendingAsset(assetId, {
                shards: seed.shards,
                receipts: seedReceipts,
                glyphCount: seed.glyphCount
            });
            finalizeMs = performance.now() - finalizeStartedAt;
        } catch (error) {
            this._disconnectCurrent();
            await this._abortPendingAsset(assetId).catch((abortError) => {
                console.warn(
                    '[CloudPlugin]',
                    'Failed to abort pending cloud asset:',
                    abortError
                );
            });
            throw error;
        } finally {
            seeder?.disconnect();
            seeder = null;
        }

        this._cacheAssetRole(assetId, asset.role);
        void this._fetchAssetLimits(assetId);
        this._finalizeCurrentFontAsSavedCloudAsset(assetId);
        console.log('[CloudPlugin] saveAs phases', {
            captureEncodeMs: seed.captureEncodeMs,
            attachMs,
            finalizeMs,
            shardCount: seed.shards.length,
            byteLength: seed.byteLength
        });

        return assetId;
    }
};
