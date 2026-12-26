/**
 * Speculative early prefetch for direct `cloud:///<assetId>` opens.
 *
 * Triggered at the top of `bootstrap.ts` (alongside `ensureRustKernelReady()`)
 * so `POST /api/cloud/assets/:id/room-token` and the 5-shard structural `/pack`
 * overlap with JS module evaluation, DOM parse, auth check, and WASM compile.
 *
 * Consumed once by `cloud-plugin-open.ts` for the matching `assetId`, with full
 * fallback to the normal `_ensureCloudUser()` + `_fetchRoomToken()` + `/pack`
 * pipeline on 401, error, cancel, or mismatch.
 */
import { CloudAdapter } from '../../cloud-adapter';
import {
    fetchCloudRoomToken,
    type CloudRoomTokenResult
} from '../../cloud-adapter-support';
import { fontCompilation } from '../../font-compilation';
import { ensureRustKernelReady } from '../../rust-kernel';
import { resolveWebsiteURL } from '../../website-url';
import {
    FONT_CORE_DOCUMENT_ID,
    FONT_DEPS_DOCUMENT_ID
} from '../cloud-document-set';
import {
    FONT_FEATURES_DOCUMENT_ID,
    catalogDocumentId,
    kerningDocumentId
} from '../cloud-room-layout';
import { shouldAutoSparseHydrate } from '../cloud-shard-limits';

export const SPECULATIVE_PREFETCH_TTL_MS = 45_000;
export const STRUCTURAL_PACK_HEAD_START_MS = 25;

export const PREFETCHED_LAYOUT_DOCUMENT_IDS = [
    FONT_FEATURES_DOCUMENT_ID,
    catalogDocumentId(0),
    kerningDocumentId(0)
] as const;

export const INITIAL_STRUCTURAL_DOCUMENT_IDS = [
    FONT_CORE_DOCUMENT_ID,
    FONT_DEPS_DOCUMENT_ID,
    ...PREFETCHED_LAYOUT_DOCUMENT_IDS
] as const;

export interface SpeculativeStructuralPackResult {
    shards: Map<string, Uint8Array>;
    logIds: Map<string, number | null>;
    durationMs: number;
}

export interface SpeculativeGlyphPackResult {
    requestedIds: string[];
    shards: Map<string, Uint8Array>;
    logIds: Map<string, number | null>;
    durationMs: number;
}

export interface SpeculativeGlyphBatch {
    shards: Map<string, Uint8Array>;
    logIds: Map<string, number | null>;
}

export type SpeculativeGlyphBatchSubscriber = (
    batch: SpeculativeGlyphBatch
) => void;

export interface SpeculativeCloudOpenPrefetch {
    assetId: string;
    websiteBaseUrl: string;
    startedAt: number;
    roomTokenPromise: Promise<{
        result: CloudRoomTokenResult;
        durationMs: number;
    }>;
    structuralPackPromise: Promise<SpeculativeStructuralPackResult>;
    glyphPackPromise: Promise<SpeculativeGlyphPackResult | null>;
    subscribeGlyphBatches(
        subscriber: SpeculativeGlyphBatchSubscriber
    ): () => void;
    abort(): void;
}

let pendingPrefetch: SpeculativeCloudOpenPrefetch | null = null;

/**
 * Extract the cloud asset id from a `?file=cloud:///<assetId>` or
 * `?file=cloud://<assetId>` query value, or null if not a cloud URL.
 */
export function parseCloudAssetIdFromFileParam(
    rawFileParam: string | null | undefined
): string | null {
    if (!rawFileParam) return null;
    const trimmed = rawFileParam.trim();
    const match = /^cloud:\/\/+([^/?#]+)/i.exec(trimmed);
    if (!match?.[1]) return null;
    try {
        const decoded = decodeURIComponent(match[1]).trim();
        return decoded || null;
    } catch {
        return match[1].trim() || null;
    }
}

function nowMs(): number {
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function isSparseUrlParamSet(): boolean {
    if (typeof window === 'undefined' || !window.location?.search) return false;
    try {
        const raw = new URLSearchParams(window.location.search).get('sparse');
        if (!raw) return false;
        const normalized = raw.trim().toLowerCase();
        return (
            normalized === 'true' || normalized === '1' || normalized === 'yes'
        );
    } catch {
        return false;
    }
}

export function chooseGlyphPackConcurrency(glyphShardCount: number): number {
    if (glyphShardCount <= 600) return 1;
    if (glyphShardCount <= 1800) return 2;
    return 5;
}

export function startSpeculativeCloudOpenPrefetch(
    assetId: string
): SpeculativeCloudOpenPrefetch | null {
    const trimmedId = assetId.trim();
    if (!trimmedId) return null;
    if (
        pendingPrefetch &&
        pendingPrefetch.assetId === trimmedId &&
        Date.now() - pendingPrefetch.startedAt <= SPECULATIVE_PREFETCH_TTL_MS
    ) {
        return pendingPrefetch;
    }
    pendingPrefetch?.abort();
    pendingPrefetch = null;

    const websiteBaseUrl = resolveWebsiteURL();
    const controller =
        typeof AbortController !== 'undefined' ? new AbortController() : null;
    const startedAt = Date.now();
    let aborted = false;

    // Start worker WASM compilation as soon as main-thread WASM is ready
    // rather than waiting for the structural `/pack` HTTP RTT too, so sparse
    // opens (and slow structural responses) never serialize main WASM +
    // structural pack + worker WASM. Intentionally detached from
    // `controller.signal.aborted`: aborting speculative full-font HTTP `/pack`
    // fetches on sparse open must not cancel singleton worker WASM startup.
    if (typeof Worker !== 'undefined') {
        void Promise.resolve()
            .then(() => ensureRustKernelReady())
            .then(() => {
                void fontCompilation.initialize().catch(() => undefined);
            })
            .catch(() => undefined);
    }

    let roomTokenResult: CloudRoomTokenResult | null = null;
    const roomTokenPromise = (async () => {
        const t0 = nowMs();
        const result = await fetchCloudRoomToken({
            websiteBaseUrl,
            assetId: trimmedId,
            signal: controller?.signal
        });
        roomTokenResult = result;
        return {
            result,
            durationMs: nowMs() - t0
        };
    })();

    const structuralPackPromise = roomTokenPromise.then(async ({ result }) => {
        const t0 = nowMs();
        const hydrator = new CloudAdapter({
            assetId: trimmedId,
            websiteBaseUrl
        });
        try {
            const shards = await hydrator.hydrateDocumentSet(
                result.token,
                result.roomUrl,
                [...INITIAL_STRUCTURAL_DOCUMENT_IDS],
                controller ? { signal: controller.signal } : undefined
            );
            const logIds = new Map<string, number | null>();
            for (const documentId of shards.keys()) {
                logIds.set(documentId, hydrator.hydratedLogId(documentId));
            }
            return {
                shards,
                logIds,
                durationMs: nowMs() - t0
            };
        } finally {
            hydrator.disconnect();
        }
    });

    // Give the tiny 5-shard structural `/pack` a tight 25ms head start after
    // `roomTokenPromise` resolves so its `font-core` DO read enters first
    // without serializing the full structural `/pack` HTTP RTT before glyph
    // `/pack` starts. Short-circuit immediately if `structuralPackPromise`
    // settles sooner, and cancel cleanly on `abort()`.
    const bufferedGlyphBatches: SpeculativeGlyphBatch[] = [];
    let glyphBatchSubscriber: SpeculativeGlyphBatchSubscriber | null = null;
    let structuralHeadStartTimer: ReturnType<typeof setTimeout> | null = null;
    let resolveHeadStart: (() => void) | null = null;
    let structuralSettled = false;
    let structuralFailed = false;

    const finishHeadStart = () => {
        if (structuralHeadStartTimer !== null) {
            clearTimeout(structuralHeadStartTimer);
            structuralHeadStartTimer = null;
        }
        const resolve = resolveHeadStart;
        resolveHeadStart = null;
        resolve?.();
    };

    const structuralHeadStartPromise: Promise<void> = roomTokenPromise.then(
        () => {
            if (aborted || controller?.signal.aborted || structuralSettled) {
                return;
            }
            return new Promise<void>((resolve) => {
                resolveHeadStart = resolve;
                structuralHeadStartTimer = setTimeout(
                    finishHeadStart,
                    STRUCTURAL_PACK_HEAD_START_MS
                );
            });
        },
        () => undefined
    );

    structuralPackPromise.then(
        () => {
            structuralSettled = true;
            finishHeadStart();
        },
        () => {
            structuralSettled = true;
            structuralFailed = true;
            finishHeadStart();
        }
    );

    const glyphPackPromise: Promise<SpeculativeGlyphPackResult | null> =
        structuralHeadStartPromise.then(
            async () => {
                if (
                    aborted ||
                    controller?.signal.aborted ||
                    structuralFailed ||
                    !roomTokenResult
                ) {
                    return null;
                }
                const result = roomTokenResult;
                const glyphShardIds = result.glyphShardIds;
                if (
                    !glyphShardIds ||
                    glyphShardIds.length === 0 ||
                    isSparseUrlParamSet() ||
                    shouldAutoSparseHydrate(glyphShardIds.length)
                ) {
                    return null;
                }
                const t0 = nowMs();
                const hydrator = new CloudAdapter({
                    assetId: trimmedId,
                    websiteBaseUrl
                });
                try {
                    const shards = await hydrator.hydrateDocumentSet(
                        result.token,
                        result.roomUrl,
                        [...glyphShardIds],
                        {
                            concurrency: chooseGlyphPackConcurrency(
                                glyphShardIds.length
                            ),
                            ...(controller
                                ? { signal: controller.signal }
                                : {}),
                            onBatchReady: (batchShards) => {
                                if (
                                    aborted ||
                                    controller?.signal.aborted ||
                                    batchShards.size === 0
                                ) {
                                    return;
                                }
                                const batchLogIds = new Map<
                                    string,
                                    number | null
                                >();
                                for (const documentId of batchShards.keys()) {
                                    batchLogIds.set(
                                        documentId,
                                        hydrator.hydratedLogId(documentId)
                                    );
                                }
                                const batch: SpeculativeGlyphBatch = {
                                    shards: batchShards,
                                    logIds: batchLogIds
                                };
                                if (glyphBatchSubscriber) {
                                    glyphBatchSubscriber(batch);
                                } else {
                                    bufferedGlyphBatches.push(batch);
                                }
                            }
                        }
                    );
                    const logIds = new Map<string, number | null>();
                    for (const documentId of shards.keys()) {
                        logIds.set(
                            documentId,
                            hydrator.hydratedLogId(documentId)
                        );
                    }
                    return {
                        requestedIds: [...glyphShardIds],
                        shards,
                        logIds,
                        durationMs: nowMs() - t0
                    };
                } finally {
                    hydrator.disconnect();
                }
            },
            () => null
        );

    // Speculative prefetches must never surface unhandled rejections if they
    // fail (e.g. 401 before sign-in) or are never consumed.
    roomTokenPromise.catch(() => undefined);
    structuralPackPromise.catch(() => undefined);
    glyphPackPromise.catch(() => undefined);

    const entry: SpeculativeCloudOpenPrefetch = {
        assetId: trimmedId,
        websiteBaseUrl,
        startedAt,
        roomTokenPromise,
        structuralPackPromise,
        glyphPackPromise,
        subscribeGlyphBatches: (subscriber) => {
            if (controller?.signal.aborted) {
                return () => undefined;
            }
            glyphBatchSubscriber = subscriber;
            if (bufferedGlyphBatches.length > 0) {
                const pending = bufferedGlyphBatches.splice(0);
                for (const batch of pending) {
                    if (
                        controller?.signal.aborted ||
                        glyphBatchSubscriber !== subscriber
                    ) {
                        break;
                    }
                    subscriber(batch);
                }
            }
            return () => {
                if (glyphBatchSubscriber === subscriber) {
                    glyphBatchSubscriber = null;
                }
            };
        },
        abort: () => {
            aborted = true;
            glyphBatchSubscriber = null;
            bufferedGlyphBatches.length = 0;
            try {
                controller?.abort();
            } catch {
                // Ignore abort errors
            }
            finishHeadStart();
        }
    };
    pendingPrefetch = entry;
    return entry;
}

export function consumeSpeculativeCloudOpenPrefetch(
    assetId: string
): SpeculativeCloudOpenPrefetch | null {
    if (!pendingPrefetch) return null;
    const isExpired =
        Date.now() - pendingPrefetch.startedAt > SPECULATIVE_PREFETCH_TTL_MS;
    if (pendingPrefetch.assetId !== assetId || isExpired) {
        pendingPrefetch.abort();
        pendingPrefetch = null;
        return null;
    }
    const entry = pendingPrefetch;
    pendingPrefetch = null;
    return entry;
}
