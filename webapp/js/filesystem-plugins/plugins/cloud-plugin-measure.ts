/**
 * CloudPlugin seed/hydrate batch measurement helpers.
 * Installed onto CloudPlugin.prototype from cloud-plugin.ts.
 */
import {
    CloudAdapter,
    type CloudSeededShardAttestation,
    type CloudShardIoOptions
} from '../../cloud-adapter';
import type { EncodedShard } from '../cloud-document-set';
import {
    captureCloudSaveSeedState,
    createPendingCloudAsset,
    type CloudPreparedSeedShards
} from './cloud-plugin-support';

interface CloudPluginMeasureHost {
    _websiteBaseUrl: string;
    _eligibility: unknown;
    _ensureCloudUser(options: { allowSignInPrompt: boolean }): Promise<unknown>;
    prepareToSeed(): Promise<void>;
    _consumePreparedSeed?(): CloudPreparedSeedShards | null;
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
    _abortPendingAsset(assetId: string): Promise<void>;
}

export const cloudPluginMeasureMethods = {
    async measureCloudSeedBatch(
        this: object,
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
        const host = this as CloudPluginMeasureHost;
        const user = await host._ensureCloudUser({
            allowSignInPrompt: true
        });
        if (!user) {
            throw new Error('Authentication required');
        }

        await host.prepareToSeed();
        const preEncoded = host._consumePreparedSeed?.() ?? null;
        const seed = await captureCloudSaveSeedState(undefined, preEncoded);
        const ioOptions: CloudShardIoOptions = {
            concurrency,
            transport: options?.transport
        };

        const asset = await createPendingCloudAsset({
            websiteBaseUrl: host._websiteBaseUrl,
            name: assetName,
            estimatedSeedBytes: seed.byteLength,
            estimatedGlyphCount: seed.glyphCount
        });
        const assetId = asset.id;
        host._eligibility = null;
        let seeder: CloudAdapter | null = null;
        try {
            const { token, roomUrl } = await host._fetchRoomToken(assetId);
            seeder = new CloudAdapter({
                assetId,
                websiteBaseUrl: host._websiteBaseUrl
            });
            const startedAt = performance.now();
            const seeded = await seeder.seedDocumentSet(
                token,
                roomUrl,
                seed.shards,
                seed.glyphCount,
                ioOptions
            );
            const seedMs = performance.now() - startedAt;
            await host._finalizePendingAsset(assetId, {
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
            await host._abortPendingAsset(assetId).catch(() => undefined);
            throw error;
        } finally {
            seeder?.disconnect();
        }
    },

    async measureCloudHydrateBatch(
        this: object,
        assetId: string,
        documentIds: string[],
        concurrency: number,
        options?: { transport?: 'auto' | 'pack' | 'per-shard' }
    ): Promise<{
        hydrateMs: number;
        loaded: number;
        byteLength: number;
    }> {
        const host = this as CloudPluginMeasureHost;
        const { token, roomUrl } = await host._fetchRoomToken(assetId);
        const hydrator = new CloudAdapter({
            assetId,
            websiteBaseUrl: host._websiteBaseUrl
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
            for (const bytes of shards.values()) {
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
