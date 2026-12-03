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
    captureCloudSaveSeedState,
    createPendingCloudAsset,
    estimateCloudTransferTimeoutMs,
    formatCloudByteCount,
    recaptureCloudSaveSeedIfBridgeChanged,
    type CloudPreparedSeedShards,
    type CloudSaveSeedCapture
} from './cloud-plugin-support';
import { Logger } from '../../logger';

const console = new Logger('CloudPlugin');

interface CloudPluginSaveAsHost {
    _websiteBaseUrl: string;
    _eligibility: unknown;
    _activeAssetId: string | null;
    _ensureCloudUser(options: { allowSignInPrompt: boolean }): Promise<unknown>;
    prepareToSeed(): Promise<void>;
    _consumePreparedSeed?(): CloudPreparedSeedShards | null;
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
    async saveAs(this: object, name: string): Promise<string> {
        const host = this as CloudPluginSaveAsHost;
        const user = await host._ensureCloudUser({
            allowSignInPrompt: true
        });
        if (!user) {
            throw new Error('Authentication required');
        }

        await host.prepareToSeed();
        const preEncoded = host._consumePreparedSeed?.() ?? null;
        let seed = await captureCloudSaveSeedState(undefined, preEncoded);
        const sizePolicy = await host._ensureCloudSizePolicy();
        if (sizePolicy && seed.byteLength > sizePolicy.maxCloudAssetBytes) {
            throw new Error(
                `Cloud save blocked: font is ${formatCloudByteCount(seed.byteLength)} but the current cloud tier only supports up to ${formatCloudByteCount(sizePolicy.maxCloudAssetBytes)}.`
            );
        }
        host._warnBeforeNearLimitCloudSave(seed);

        const asset = await createPendingCloudAsset({
            websiteBaseUrl: host._websiteBaseUrl,
            name,
            estimatedSeedBytes: seed.byteLength,
            estimatedGlyphCount: seed.glyphCount
        });
        const assetId = asset.id;
        // The account now owns one more font.
        host._eligibility = null;

        let token: string;
        let roomUrl: string;
        let seeder: CloudAdapter | null = null;
        let seededCheckpointLogId: number | null = null;
        let seedReceipts: CloudSeededShardAttestation[] = [];
        try {
            ({ token, roomUrl } = await host._fetchRoomToken(assetId));
            host._disconnectCurrent();
            seed = await recaptureCloudSaveSeedIfBridgeChanged(seed);
            seeder = new CloudAdapter({
                assetId,
                websiteBaseUrl: host._websiteBaseUrl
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
            await host._abortPendingAsset(assetId).catch((abortError) => {
                console.warn(
                    '[CloudPlugin]',
                    'Failed to abort pending cloud asset after seed failure:',
                    abortError
                );
            });
            throw error;
        } finally {
            seeder?.disconnect();
        }

        let attachMs = 0;
        let finalizeMs = 0;
        try {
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
            const attachCredentials = canReuseRoomToken(
                token,
                ROOM_TOKEN_REUSE_MIN_TTL_MS,
                { reuseNonJwt: true }
            )
                ? { token, roomUrl }
                : await host._fetchRoomToken(assetId);
            const attachStartedAt = performance.now();
            // Set active asset before attaching so status, read-only, offline
            // limit, and catch-up callbacks during attach/finalize match it.
            // The catch block below calls _disconnectCurrent() on failure.
            host._activeAssetId = assetId;
            await host._attachLiveSession({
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
            await host._finalizePendingAsset(assetId, {
                shards: seed.shards,
                receipts: seedReceipts,
                glyphCount: seed.glyphCount
            });
            finalizeMs = performance.now() - finalizeStartedAt;
        } catch (error) {
            host._disconnectCurrent();
            await host._abortPendingAsset(assetId).catch((abortError) => {
                console.warn(
                    '[CloudPlugin]',
                    'Failed to abort pending cloud asset:',
                    abortError
                );
            });
            throw error;
        }

        host._cacheAssetRole(assetId, asset.role);
        void host._fetchAssetLimits(assetId);
        host._finalizeCurrentFontAsSavedCloudAsset(assetId);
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
