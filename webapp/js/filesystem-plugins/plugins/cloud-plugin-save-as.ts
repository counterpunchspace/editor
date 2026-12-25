/** CloudPlugin saveAs pipeline. */
import { diffYjsUpdateV1, encodeStateVectorFromUpdateV1 } from '../../rust-yrs';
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
import {
    createSyntheticFontEnvelope,
    type CollaborationMessageEnvelope
} from '../../collaboration-message';
import type { PatchSyncEngine } from '../../patch-sync-engine';
import type { EncodedShard } from '../cloud-document-set';
import {
    bindSessionProgress,
    seedDocumentSetWithProgress
} from '../cancellable-shard-transfer';
import {
    runWithTransferProgress,
    throwIfAborted
} from '../../ui/transfer-progress';
import {
    estimateCloudTransferTimeoutMs,
    formatCloudByteCount,
    isUsableInlineSeedGrant,
    prepareAndCreatePendingCloudAsset,
    recaptureCloudSaveSeedAfterDisconnect,
    recaptureCloudSaveSeedIfBridgeChanged,
    type CloudPendingAssetHost,
    type CloudSaveSeedCapture
} from './cloud-plugin-support';
import { Logger } from '../../logger';

const console = new Logger('CloudPlugin');

interface CloudPluginSaveAsLiveSession {
    relayForwardedUpdate?(
        update: Uint8Array,
        collaborationMessage?: CollaborationMessageEnvelope | null,
        documentId?: string
    ): Promise<boolean>;
    sendForwardedUpdate?(
        update: Uint8Array,
        collaborationMessage?: CollaborationMessageEnvelope | null,
        documentId?: string
    ): void;
}

interface CloudPluginSaveAsHost extends CloudPendingAssetHost {
    _activeAssetId: string | null;
    _liveSession: CloudPluginSaveAsLiveSession | null;
    _ensureCloudSizePolicy(): Promise<{ maxCloudAssetBytes: number } | null>;
    _warnBeforeNearLimitCloudSave(seed: CloudSaveSeedCapture): void;
    _fetchRoomToken(
        assetId: string
    ): Promise<{ token: string; roomUrl: string }>;
    _disconnectCurrent(): void;
    _applyDeferredSeedNormalizationAfterDisconnect?(
        seed: CloudSaveSeedCapture
    ): void;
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

function computeSaveAsShardDelta(
    previousBytes: Uint8Array,
    latestBytes: Uint8Array
): Uint8Array | null {
    try {
        const stateVector = encodeStateVectorFromUpdateV1(previousBytes);
        const diff = diffYjsUpdateV1(latestBytes, stateVector);
        return diff.byteLength > 2 ? diff : null;
    } catch {
        return latestBytes.byteLength > 0 ? latestBytes : null;
    }
}

function createSaveAsDeltaEnvelope(
    assetId: string,
    documentId: string
): CollaborationMessageEnvelope {
    return createSyntheticFontEnvelope({
        transactionId: `save-as-delta:${assetId}:${documentId}:${Date.now()}`,
        historyItemId: `save-as-delta:${assetId}:${documentId}`,
        source: 'cloud-plugin.save-as',
        summary: 'Save As post-seed delta',
        windowId: null
    });
}

export const cloudPluginSaveAsMethods = {
    async saveAs(this: CloudPluginSaveAsHost, name: string): Promise<string> {
        return runWithTransferProgress({
            kind: 'seed',
            title: 'Saving',
            message: 'Preparing font for cloud…',
            work: async (session) => {
                throwIfAborted(session.signal);
                const prepared = await prepareAndCreatePendingCloudAsset(
                    this,
                    name,
                    async (captured) => {
                        throwIfAborted(session.signal);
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
                    throwIfAborted(session.signal);
                    seeder = new CloudAdapter({
                        assetId,
                        websiteBaseUrl: this._websiteBaseUrl
                    });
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
                    if (inlineRoomCredentials) {
                        this._cacheAssetRole(assetId, 'owner');
                    }
                    const inlineSeedGrant = isUsableInlineSeedGrant(
                        asset.seedGrant,
                        { assetId, glyphCount: seed.glyphCount }
                    )
                        ? asset.seedGrant
                        : null;
                    if (
                        inlineSeedGrant &&
                        typeof seeder.setSaveGrant === 'function'
                    ) {
                        seeder.setSaveGrant(inlineSeedGrant, seed.glyphCount);
                    } else if (
                        !inlineRoomCredentials &&
                        typeof seeder._ensureSaveGrant === 'function'
                    ) {
                        // Start `/seed-grant` concurrently with `_fetchRoomToken`
                        // without blocking `seedDocumentSet` from beginning pack
                        // framing as soon as room credentials arrive (the
                        // adapter deduplicates the in-flight grant request).
                        seeder
                            ._ensureSaveGrant(seed.glyphCount, session.signal)
                            .catch(() => undefined);
                    }
                    const roomCredentials = inlineRoomCredentials
                        ? inlineRoomCredentials
                        : await this._fetchRoomToken(assetId);
                    ({ token, roomUrl } = roomCredentials);
                    throwIfAborted(session.signal);
                    seed = await recaptureCloudSaveSeedIfBridgeChanged(seed);
                    const bytesTotal = seed.shards.reduce(
                        (sum, shard) => sum + shard.bytes.byteLength,
                        0
                    );
                    session.update({
                        completed: 0,
                        total: seed.shards.length,
                        bytesCompleted: 0,
                        bytesTotal,
                        message: 'Uploading font to cloud…'
                    });
                    const seeded = await seeder.seedDocumentSet(
                        token,
                        roomUrl,
                        seed.shards,
                        seed.glyphCount,
                        {
                            signal: session.signal,
                            onProgress: bindSessionProgress(
                                session,
                                'Uploading font to cloud…'
                            )
                        }
                    );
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
                    await this._abortPendingAsset(assetId).catch(
                        (abortError) => {
                            console.warn(
                                '[CloudPlugin]',
                                'Failed to abort pending cloud asset after seed failure:',
                                abortError
                            );
                        }
                    );
                    throw error;
                }

                let attachMs = 0;
                let finalizeMs = 0;
                try {
                    session.update({
                        completed: seed.shards.length,
                        total: seed.shards.length,
                        message: 'Finalizing…'
                    });
                    this._disconnectCurrent();
                    this._applyDeferredSeedNormalizationAfterDisconnect?.(seed);
                    const attachCredentials = canReuseRoomToken(
                        token,
                        ROOM_TOKEN_REUSE_MIN_TTL_MS,
                        { reuseNonJwt: true }
                    )
                        ? { token, roomUrl }
                        : await this._fetchRoomToken(assetId);

                    // Cloud Font A's session stayed live during upload so a cancelled
                    // or failed Save As leaves it intact (CT-356). Now that it is
                    // disconnected, check whether seed.bridge mutated while uploading:
                    // - Brand-new shards (not in Pass 1) have no baseline yet and can
                    //   be seeded cleanly via /state.
                    // - Already-seeded shards MUST NOT re-upload /state (the collab DO
                    //   rejects a second baseline with 409 seed_digest_conflict, CT-360);
                    //   instead, push their post-Pass-1 Yjs delta over the newly
                    //   attached live session.
                    const previousShardBytesById = new Map<string, Uint8Array>(
                        seed.shards.map((shard) => [
                            shard.documentId,
                            shard.bytes
                        ])
                    );
                    const postDisconnect =
                        await recaptureCloudSaveSeedAfterDisconnect(seed);
                    const newShards: EncodedShard[] = [];
                    const mutatedShards: EncodedShard[] = [];
                    for (const shard of postDisconnect.changedShards) {
                        if (previousShardBytesById.has(shard.documentId)) {
                            mutatedShards.push(shard);
                        } else {
                            newShards.push(shard);
                        }
                    }
                    if (newShards.length > 0 && seeder) {
                        const deltaSeeded = await seedDocumentSetWithProgress({
                            seeder,
                            token: attachCredentials.token,
                            roomUrl: attachCredentials.roomUrl,
                            shards: newShards,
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
                            seedReceipts = [
                                ...receiptByShardId.values()
                            ].filter((receipt) =>
                                latestShardIds.has(receipt.shardId)
                            );
                        }
                        seed = postDisconnect.seed;
                    } else if (postDisconnect.seed !== seed) {
                        const latestShardIds = new Set(
                            postDisconnect.seed.shards.map(
                                (shard) => shard.documentId
                            )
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
                                    [
                                        receipt.shardId,
                                        receipt.checkpointLogId
                                    ] as const
                            ),
                            'save-as-seed'
                        );
                    }
                    // Set active asset before attaching so status, read-only, offline
                    // limit, and catch-up callbacks during attach/finalize match it.
                    // The catch block below calls _disconnectCurrent() on failure.
                    this._activeAssetId = assetId;
                    const attachOptions = {
                        assetId,
                        token: attachCredentials.token,
                        roomUrl: attachCredentials.roomUrl,
                        bridge: seed.bridge,
                        bootstrapMode: 'skip' as const,
                        ...(seededCheckpointLogId !== null
                            ? { checkpointLogId: seededCheckpointLogId }
                            : {}),
                        connectedTimeoutMs: estimateCloudTransferTimeoutMs(
                            seed.byteLength
                        )
                    };
                    const finalizePayload = {
                        shards: seed.shards,
                        receipts: seedReceipts,
                        glyphCount: seed.glyphCount
                    };
                    if (mutatedShards.length === 0) {
                        // Overlap WebSocket live-session attach with D1
                        // finalize when no post-seed deltas need to be relayed
                        // first, saving a full WS + D1 round-trip.
                        const attachStartedAt = performance.now();
                        const finalizeStartedAt = attachStartedAt;
                        await Promise.all([
                            Promise.resolve()
                                .then(() =>
                                    this._attachLiveSession(attachOptions)
                                )
                                .then(() => {
                                    attachMs =
                                        performance.now() - attachStartedAt;
                                }),
                            Promise.resolve()
                                .then(() =>
                                    this._finalizePendingAsset(
                                        assetId,
                                        finalizePayload
                                    )
                                )
                                .then(() => {
                                    finalizeMs =
                                        performance.now() - finalizeStartedAt;
                                })
                        ]);
                    } else {
                        const attachStartedAt = performance.now();
                        await this._attachLiveSession(attachOptions);
                        attachMs = performance.now() - attachStartedAt;
                        if (this._liveSession) {
                            for (const shard of mutatedShards) {
                                const prevBytes = previousShardBytesById.get(
                                    shard.documentId
                                );
                                const delta = prevBytes
                                    ? computeSaveAsShardDelta(
                                          prevBytes,
                                          shard.bytes
                                      )
                                    : null;
                                if (!delta) {
                                    continue;
                                }
                                const envelope = createSaveAsDeltaEnvelope(
                                    assetId,
                                    shard.documentId
                                );
                                if (
                                    typeof this._liveSession
                                        .relayForwardedUpdate === 'function'
                                ) {
                                    const relayed =
                                        await this._liveSession.relayForwardedUpdate(
                                            delta,
                                            envelope,
                                            shard.documentId
                                        );
                                    if (!relayed) {
                                        throw new Error(
                                            `Failed to relay Save As delta for ${shard.documentId}`
                                        );
                                    }
                                } else if (
                                    typeof this._liveSession
                                        .sendForwardedUpdate === 'function'
                                ) {
                                    this._liveSession.sendForwardedUpdate(
                                        delta,
                                        envelope,
                                        shard.documentId
                                    );
                                }
                            }
                        }
                        const finalizeStartedAt = performance.now();
                        await this._finalizePendingAsset(
                            assetId,
                            finalizePayload
                        );
                        finalizeMs = performance.now() - finalizeStartedAt;
                    }
                } catch (error) {
                    this._disconnectCurrent();
                    await this._abortPendingAsset(assetId).catch(
                        (abortError) => {
                            console.warn(
                                '[CloudPlugin]',
                                'Failed to abort pending cloud asset:',
                                abortError
                            );
                        }
                    );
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
        });
    }
};
