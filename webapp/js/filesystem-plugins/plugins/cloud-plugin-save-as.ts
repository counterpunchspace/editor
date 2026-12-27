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
    type CloudAssetRole,
    type CloudConnectionStatus
} from '../../cloud-adapter-support';
import {
    createSyntheticFontEnvelope,
    type CollaborationMessageEnvelope
} from '../../collaboration-message';
import type { PatchSyncEngine } from '../../patch-sync-engine';
import { assertEncodableDocumentSet } from '../../cloud-document-encode-gate';
import {
    FONT_CORE_DOCUMENT_ID,
    glyphIdFromDocumentId,
    type EncodedShard
} from '../cloud-document-set';
import type { CloudLiveSession } from '../../cloud-live-session';
import { recordCollabTrace } from '../../collab-trace';
import { bindSessionProgress } from '../cancellable-shard-transfer';
import {
    runWithTransferProgress,
    throwIfAborted
} from '../../ui/transfer-progress';
import {
    encodedShardByteLength,
    estimateCloudTransferTimeoutMs,
    formatCloudByteCount,
    isUsableInlineSeedGrant,
    prepareAndCreatePendingCloudAsset,
    recaptureCloudSaveSeedAfterDisconnect,
    recaptureCloudSaveSeedIfBridgeChanged,
    type CloudPendingAssetHost,
    type CloudSaveSeedCapture
} from './cloud-plugin-support';
import { keptSessionRowsWritten } from './cloud-plugin-session-rows';
import { Logger } from '../../logger';

const console = new Logger('CloudPlugin');

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

interface CloudPluginSaveAsHost extends CloudPendingAssetHost {
    _activeAssetId: string | null;
    _liveSession: CloudLiveSession | null;
    _attachingSession: CloudLiveSession | null;
    connectToRoom(assetId: string): Promise<void>;
    _updateConnectionStatus(
        assetId: string,
        status: CloudConnectionStatus,
        detail?: string
    ): void;
    _routeOutboxWrite<T>(
        documentId: string,
        write: (session: CloudLiveSession) => Promise<T>
    ): Promise<T>;
    _ensureCloudSizePolicy(): Promise<{ maxCloudAssetBytes: number } | null>;
    _warnBeforeNearLimitCloudSave(seed: CloudSaveSeedCapture): void;
    _fetchRoomToken(
        assetId: string
    ): Promise<{ token: string; roomUrl: string }>;
    _disconnectCurrent(): void;
    _applyDeferredSeedNormalizationAfterDisconnect?(
        seed: CloudSaveSeedCapture
    ): void;
    _abortPendingAsset(assetId: string): Promise<'active' | 'aborted'>;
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
        // Every diff repeats all deletions of its document. Without anything
        // new, the seeded bytes give the same diff. Sent anyway, it would sit
        // in the room’s journal, and each window that opens the font would
        // rebuild its whole model for it.
        const seeded = diffYjsUpdateV1(previousBytes, stateVector);
        const isNew =
            diff.byteLength !== seeded.byteLength ||
            diff.some((byte, index) => byte !== seeded[index]);
        return isNew ? diff : null;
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

/**
 * Seed the rooms of glyphs that were added while the font uploaded. Only
 * before finalize: a finalized asset takes no more seeds. The open font is
 * only read.
 */
async function seedGlyphsAddedDuringUpload(options: {
    seeder: CloudAdapter;
    token: string;
    roomUrl: string;
    seed: CloudSaveSeedCapture;
    signal: AbortSignal;
}): Promise<{
    seed: CloudSaveSeedCapture;
    receipts: CloudSeededShardAttestation[];
}> {
    const { seeder, token, roomUrl, seed, signal } = options;
    const seededIds = new Set(seed.shards.map((shard) => shard.documentId));
    const seededGlyphIds = new Set<string>();
    for (const documentId of seededIds) {
        const glyphId = glyphIdFromDocumentId(documentId);
        if (glyphId !== null) seededGlyphIds.add(glyphId);
    }
    const bridge = window.patchSyncEngine ?? seed.bridge;
    const added = (
        bridge.encodeDocumentSet?.({ excludeGlyphIds: seededGlyphIds }) ?? []
    ).filter(
        (shard) =>
            glyphIdFromDocumentId(shard.documentId) !== null &&
            !seededIds.has(shard.documentId)
    );
    if (!added.length) return { seed, receipts: [] };
    assertEncodableDocumentSet(added);
    const glyphCount = seed.glyphCount + added.length;
    const seeded = await seeder.seedDocumentSet(
        token,
        roomUrl,
        added,
        glyphCount,
        { signal }
    );
    return {
        seed: {
            ...seed,
            shards: [...seed.shards, ...added],
            glyphCount,
            byteLength: seed.byteLength + encodedShardByteLength(added)
        },
        receipts: seeded?.attestations ?? []
    };
}

/**
 * The font is saved, but its first session did not attach. Connect again,
 * with backoff and as soon as the browser is online, for as long as this
 * font stays the open one.
 */
function scheduleSavedAssetReconnect(
    host: CloudPluginSaveAsHost,
    assetId: string,
    error: unknown,
    attempt: number
): void {
    const detail = error instanceof Error ? error.message : String(error);
    if (host._activeAssetId !== assetId) return;
    console.warn(
        `Cloud: connecting to the saved font ${assetId} failed, retrying:`,
        detail
    );
    recordCollabTrace('save-as-attach-retry', [], {
        asset: assetId,
        attempt,
        error: detail
    });
    host._updateConnectionStatus(assetId, 'disconnected', detail);
    const run = (): void => {
        clearTimeout(timer);
        window.removeEventListener('online', run);
        if (
            host._activeAssetId !== assetId ||
            host._liveSession ||
            host._attachingSession
        ) {
            return;
        }
        host.connectToRoom(assetId).catch((nextError: unknown) =>
            scheduleSavedAssetReconnect(host, assetId, nextError, attempt + 1)
        );
    };
    const timer = setTimeout(
        run,
        Math.min(RECONNECT_BASE_MS * 2 ** attempt, RECONNECT_MAX_MS)
    );
    window.addEventListener('online', run);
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
                let seeder: CloudAdapter | undefined;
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

                // The rooms of the new asset are complete once finalize
                // succeeds, and only then does the open font move to it.
                // Until then the original font, its cloud session and its
                // read-only state stay as they were, so a failure or Cancel
                // costs nothing (CT-47).
                let finalizeMs = 0;
                try {
                    const late = await seedGlyphsAddedDuringUpload({
                        seeder,
                        token,
                        roomUrl,
                        seed,
                        signal: session.signal
                    });
                    seed = late.seed;
                    seedReceipts = [...seedReceipts, ...late.receipts];
                    session.update({
                        completed: seed.shards.length,
                        total: seed.shards.length,
                        message: 'Finalizing…'
                    });
                    // The website may finalize even when its answer is lost
                    // or late: from here Cancel can’t undo the save (CT-48).
                    session.commit();
                    const finalizeStartedAt = performance.now();
                    await this._finalizePendingAsset(assetId, {
                        shards: seed.shards,
                        receipts: seedReceipts,
                        glyphCount: seed.glyphCount
                    });
                    finalizeMs = performance.now() - finalizeStartedAt;
                } catch (error) {
                    const rolledBack = await this._abortPendingAsset(
                        assetId
                    ).catch((abortError) => {
                        console.warn(
                            '[CloudPlugin]',
                            'Failed to abort pending cloud asset:',
                            abortError
                        );
                    });
                    // Finalized after all, after the last look at its state.
                    if (rolledBack !== 'active') throw error;
                    recordCollabTrace('save-as-finalized-at-rollback', [], {
                        assetId
                    });
                } finally {
                    seeder.disconnect();
                }

                // The save has happened: from here on nothing may report it
                // as failed. The font is the new asset, and what can’t be
                // sent yet is kept until its session is back.
                const seededBytesById = new Map<string, Uint8Array>(
                    seed.shards.map((shard) => [shard.documentId, shard.bytes])
                );
                this._disconnectCurrent();
                let changedShards: EncodedShard[] = [];
                try {
                    this._applyDeferredSeedNormalizationAfterDisconnect?.(seed);
                    const latest =
                        await recaptureCloudSaveSeedAfterDisconnect(seed);
                    ({ seed, changedShards } = latest);
                } catch (error) {
                    // The seeded rooms are whole, but this window can’t say
                    // what it changed since: stop it loudly instead of
                    // sending edits that build on something the rooms lack.
                    console.error(
                        'Cloud: moving the open font to its new rooms failed:',
                        error
                    );
                    recordCollabTrace('save-as-adopt-failed', [], {
                        asset: assetId,
                        error: String(error)
                    });
                    seed.bridge.markDocumentBroken?.(
                        FONT_CORE_DOCUMENT_ID,
                        error instanceof Error
                            ? error
                            : new Error(String(error))
                    );
                }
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
                this._activeAssetId = assetId;
                this._cacheAssetRole(assetId, asset.role);
                void this._fetchAssetLimits(assetId);
                this._finalizeCurrentFontAsSavedCloudAsset(assetId);

                // Edits made since the upload go to the new rooms as deltas: a
                // seeded room refuses a second baseline (CT-360). They are kept
                // for the session about to attach, which writes them to its
                // outbox before any later row, so an attach that fails loses
                // none of them.
                for (const shard of changedShards) {
                    const seededBytes = seededBytesById.get(shard.documentId);
                    const delta = seededBytes
                        ? computeSaveAsShardDelta(seededBytes, shard.bytes)
                        : shard.bytes;
                    if (!delta) continue;
                    const envelope = createSaveAsDeltaEnvelope(
                        assetId,
                        shard.documentId
                    );
                    void this._routeOutboxWrite(shard.documentId, (next) =>
                        next.relayForwardedUpdate(
                            delta,
                            envelope,
                            shard.documentId
                        )
                    ).catch(() => undefined);
                }

                const attachStartedAt = performance.now();
                try {
                    const attachCredentials = canReuseRoomToken(
                        token,
                        ROOM_TOKEN_REUSE_MIN_TTL_MS,
                        { reuseNonJwt: true }
                    )
                        ? { token, roomUrl }
                        : await this._fetchRoomToken(assetId);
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
                    await keptSessionRowsWritten(this);
                } catch (error) {
                    scheduleSavedAssetReconnect(this, assetId, error, 0);
                }
                const attachMs = performance.now() - attachStartedAt;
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
