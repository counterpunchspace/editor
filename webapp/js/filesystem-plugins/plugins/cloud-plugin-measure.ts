/**
 * CloudPlugin seed/hydrate batch measurement helpers.
 * Installed onto CloudPlugin.prototype from cloud-plugin.ts.
 */
import {
    CloudAdapter,
    type CloudSeededShardAttestation,
    type CloudShardIoOptions
} from '../../cloud-adapter';
import {
    canReuseRoomToken,
    ROOM_TOKEN_REUSE_MIN_TTL_MS
} from '../../cloud-adapter-support';
import type { EncodedShard } from '../cloud-document-set';
import {
    isUsableInlineSeedGrant,
    prepareAndCreatePendingCloudAsset,
    type CloudPendingAssetHost
} from './cloud-plugin-support';

interface CloudPluginMeasureHost extends CloudPendingAssetHost {
    _fetchRoomToken(
        assetId: string
    ): Promise<{ token: string; roomUrl: string }>;
    _finalizePendingAsset(
        assetId: string,
        options: {
            shards: EncodedShard[];
            receipts: CloudSeededShardAttestation[];
            glyphCount: number;
        }
    ): Promise<void>;
    _abortPendingAsset(assetId: string): Promise<'active' | 'aborted'>;
}

export const cloudPluginMeasureMethods = {
    async measureCloudSeedBatch(
        this: CloudPluginMeasureHost,
        assetName: string,
        concurrency: number,
        options?: { transport?: 'auto' | 'pack' | 'per-shard' }
    ): Promise<{
        assetId: string;
        seedMs: number;
        shardCount: number;
        byteLength: number;
        documentIds: string[];
        glyphCount: number;
    }> {
        const { asset, seed } = await prepareAndCreatePendingCloudAsset(
            this,
            assetName
        );
        const ioOptions: CloudShardIoOptions = {
            concurrency,
            transport: options?.transport
        };
        const assetId = asset.id;
        let seeder: CloudAdapter | null = null;
        try {
            const inlineRoomCredentials =
                typeof asset.roomToken === 'string' &&
                asset.roomToken &&
                typeof asset.roomUrl === 'string' &&
                asset.roomUrl &&
                canReuseRoomToken(
                    asset.roomToken,
                    ROOM_TOKEN_REUSE_MIN_TTL_MS,
                    { reuseNonJwt: true }
                )
                    ? {
                          token: asset.roomToken,
                          roomUrl: asset.roomUrl
                      }
                    : null;
            const { token, roomUrl } = inlineRoomCredentials
                ? inlineRoomCredentials
                : await this._fetchRoomToken(assetId);
            seeder = new CloudAdapter({
                assetId,
                websiteBaseUrl: this._websiteBaseUrl
            });
            if (
                isUsableInlineSeedGrant(asset.seedGrant, {
                    assetId,
                    glyphCount: seed.glyphCount
                }) &&
                typeof seeder.setSaveGrant === 'function'
            ) {
                seeder.setSaveGrant(asset.seedGrant, seed.glyphCount);
            }
            const startedAt = performance.now();
            const seeded = await seeder.seedDocumentSet(
                token,
                roomUrl,
                seed.shards,
                seed.glyphCount,
                ioOptions
            );
            const seedMs = performance.now() - startedAt;
            await this._finalizePendingAsset(assetId, {
                shards: seed.shards,
                receipts: seeded.attestations,
                glyphCount: seed.glyphCount
            });
            return {
                assetId,
                seedMs,
                shardCount: seed.shards.length,
                byteLength: seed.byteLength,
                documentIds: seed.shards.map((shard) => shard.documentId),
                glyphCount: seed.glyphCount
            };
        } catch (error) {
            await this._abortPendingAsset(assetId).catch(() => undefined);
            throw error;
        } finally {
            seeder?.disconnect();
        }
    },

    async measureCloudHydrateBatch(
        this: CloudPluginMeasureHost,
        assetId: string,
        documentIds: string[],
        concurrency: number,
        options?: { transport?: 'auto' | 'pack' | 'per-shard' }
    ): Promise<{
        hydrateMs: number;
        loaded: number;
        byteLength: number;
    }> {
        const { token, roomUrl } = await this._fetchRoomToken(assetId);
        const hydrator = new CloudAdapter({
            assetId,
            websiteBaseUrl: this._websiteBaseUrl
        });
        const ioOptions: CloudShardIoOptions = {
            concurrency,
            transport: options?.transport
        };
        try {
            const startedAt = performance.now();
            const shards = await hydrator.hydrateDocumentSet(
                token,
                roomUrl,
                documentIds,
                ioOptions
            );
            const hydrateMs = performance.now() - startedAt;
            let byteLength = 0;
            for (const { bytes } of shards.values()) {
                byteLength += bytes.byteLength;
            }
            return {
                hydrateMs,
                loaded: shards.size,
                byteLength
            };
        } finally {
            hydrator.disconnect();
        }
    }
};
