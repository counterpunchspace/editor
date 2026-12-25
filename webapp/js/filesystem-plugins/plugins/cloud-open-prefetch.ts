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

export interface SpeculativeCloudOpenPrefetch {
    assetId: string;
    websiteBaseUrl: string;
    startedAt: number;
    roomTokenPromise: Promise<{
        result: CloudRoomTokenResult;
        durationMs: number;
    }>;
    structuralPackPromise: Promise<SpeculativeStructuralPackResult>;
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

export function startSpeculativeCloudOpenPrefetch(
    assetId: string
): SpeculativeCloudOpenPrefetch | null {
    const trimmedId = assetId.trim();
    if (!trimmedId) return null;
    if (pendingPrefetch && pendingPrefetch.assetId === trimmedId) {
        return pendingPrefetch;
    }
    pendingPrefetch?.abort();

    const websiteBaseUrl = resolveWebsiteURL();
    const controller =
        typeof AbortController !== 'undefined' ? new AbortController() : null;
    const startedAt = nowMs();

    const roomTokenPromise = (async () => {
        const t0 = nowMs();
        const result = await fetchCloudRoomToken({
            websiteBaseUrl,
            assetId: trimmedId,
            signal: controller?.signal
        });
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

    // Speculative prefetches must never surface unhandled rejections if they
    // fail (e.g. 401 before sign-in) or are never consumed.
    roomTokenPromise.catch(() => undefined);
    structuralPackPromise.catch(() => undefined);

    const entry: SpeculativeCloudOpenPrefetch = {
        assetId: trimmedId,
        websiteBaseUrl,
        startedAt,
        roomTokenPromise,
        structuralPackPromise,
        abort: () => {
            try {
                controller?.abort();
            } catch {
                // Ignore abort errors
            }
        }
    };
    pendingPrefetch = entry;
    return entry;
}

export function consumeSpeculativeCloudOpenPrefetch(
    assetId: string
): SpeculativeCloudOpenPrefetch | null {
    if (!pendingPrefetch) return null;
    if (pendingPrefetch.assetId !== assetId) return null;
    const entry = pendingPrefetch;
    pendingPrefetch = null;
    return entry;
}
