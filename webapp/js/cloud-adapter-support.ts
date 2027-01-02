import { isCollabTraceOn, recordCollabTrace } from './collab-trace';
import { getErrorMessage as errorMessage } from './type-guards';
import { parseFeatureVariationGlyphName } from './babelfont-model';
import { BrokenDocumentError, ClockGapError } from './yjs-update-integrity';
import { assertEncodableDocumentState } from './cloud-document-encode-gate';
import {
    needsOutboundParts,
    planOutboundParts
} from './cloud-adapter-outbound-parts';
import { fitEnvelopeForWire } from './cloud-envelope-budget';
import type { PatchSyncEngine } from './patch-sync-engine';
import {
    FONT_CORE_DOCUMENT_ID,
    FONT_DEPS_DOCUMENT_ID,
    glyphDocumentId,
    glyphIdFromDocumentId
} from './filesystem-plugins/cloud-document-set';
import { ROOM_LAYOUT_VERSION } from './filesystem-plugins/cloud-room-layout';
import { getCloudRequestHeaders } from './cloud-website-api';
import { throwIfAborted, yieldToUi } from './yield-to-ui';
import { isOutlineEditorInteractiveEditActive } from './glyph-canvas/interactive-edit-state';
import {
    collaborationEnvelopeToLogItem,
    collaborationMessageKey,
    createLinkedWindowCatchUpEnvelope,
    type CollaborationMessageEnvelope
} from './collaboration-message';
import { resolveWebsiteURL } from './website-url';
import {
    allocateClientTransactionId,
    isExactDurableAck
} from './generated/collab-protocol-durability-contract';
import {
    checkpointLogIdFromHeaders,
    normalizeCloudShardHttpUrl,
    normalizeCloudShardLiveHttpUrl
} from './cloud-adapter-bootstrap';
import {
    createTailChunkAssembler,
    decodeCollabLiveFrames,
    CollabFrameError
} from './cloud-adapter-frames';
import {
    base64ToBytes as base64ToU8,
    bytesToBase64 as u8ToBase64,
    type CloudDurableWal
} from './cloud-durable-wal';

/** The room’s stream broke its own ordering rules (a log id hole, a bad page). */
export class CloudProtocolError extends Error {
    constructor(documentId: string, detail: string) {
        super(`Cloud collaboration protocol error in ${documentId}: ${detail}`);
        this.name = 'CloudProtocolError';
    }
}

/**
 * Single-pass tail validation and transaction assembly: checks that rows
 * follow one another from `afterLogId + 1` (when known), each row frame is
 * whole (`12 + txnLen <= byteLength`), every chunked transaction has
 * consistent `totalChunks` and every chunk in the page, and `throughLogId`
 * does not precede the last row. Throws `CloudProtocolError` before returning
 * any update, and returns the assembled updates in log order.
 */
function walkContiguousTailFrames(
    documentId: string,
    frames: Array<{ type: number; logId: number; payload?: Uint8Array }>,
    afterLogId: number | null,
    throughLogId: number,
    assemble: boolean
): Uint8Array[] {
    let previous = afterLogId;
    const assembler = createTailChunkAssembler({ assemble });
    const updates: Uint8Array[] = [];
    for (const frame of frames) {
        if (frame.type !== 2) continue;
        if (!Number.isInteger(frame.logId) || frame.logId <= 0) {
            throw new CloudProtocolError(
                documentId,
                'sync page row without a log id'
            );
        }
        if (previous !== null && frame.logId !== previous + 1) {
            throw new CloudProtocolError(
                documentId,
                `sync page row ${frame.logId} does not follow ${previous}`
            );
        }
        previous = frame.logId;
        const payload = frame.payload;
        if (!payload && !assemble) continue;
        try {
            const update = assembler.push({
                logId: frame.logId,
                payload: payload ?? new Uint8Array(0)
            });
            if (update) updates.push(update);
        } catch (error) {
            throw new CloudProtocolError(
                documentId,
                error instanceof Error
                    ? error.message
                    : `sync page row ${frame.logId} is truncated`
            );
        }
    }
    try {
        assembler.assertComplete();
    } catch (error) {
        throw new CloudProtocolError(
            documentId,
            error instanceof Error
                ? error.message
                : 'sync page carries an incomplete chunked transaction'
        );
    }
    if (
        previous !== null &&
        Number.isInteger(throughLogId) &&
        throughLogId > 0 &&
        throughLogId < previous
    ) {
        throw new CloudProtocolError(
            documentId,
            `sync page ends at ${throughLogId} but carries row ${previous}`
        );
    }
    return updates;
}

export function assertAndAssembleContiguousTailFrames(
    documentId: string,
    frames: Array<{ type: number; logId: number; payload: Uint8Array }>,
    afterLogId: number | null,
    throughLogId: number
): Uint8Array[] {
    return walkContiguousTailFrames(
        documentId,
        frames,
        afterLogId,
        throughLogId,
        true
    );
}

/**
 * The room refused one of this window’s transactions (`clock_gap` or another
 * permanent refusal). The document’s queue stops at `seq`; its rows stay in
 * the write-ahead log.
 */
/**
 * Refusal codes the room sends for one of this window’s rows, over the
 * socket (`{type: 'error', code, seq, …}`) or as an HTTP body. Each is
 * terminal for that document: `clock_gap` (the room misses an earlier row
 * of ours), `prior_refused` (a row after a refusal that already stopped the
 * queue), `metadata_too_large` (our own envelope fitter failed),
 * `packet_too_large`, `digest_mismatch` (the bytes are not what their
 * digest names) and `broken_journal` (the room can't read its own journal).
 */
export const TERMINAL_REFUSAL_CODES: ReadonlySet<string> = new Set([
    'clock_gap',
    'prior_refused',
    'metadata_too_large',
    'packet_too_large',
    'update_too_large',
    'digest_mismatch',
    'broken_journal'
]);

/**
 * Codes the room answers an HTTP request with when it can't take or serve
 * it right now. Nothing is missing: the same request (same seq) is sent
 * again later.
 */
export const TRANSIENT_ROOM_HTTP_CODES: ReadonlySet<string> = new Set([
    'tail_full',
    'rate_limit',
    'journal_failed',
    'validator_unavailable',
    'spool_busy',
    'incomplete_limit',
    'asset_migrating',
    'commit_unacknowledged',
    'state_superseded',
    'state_unavailable'
]);

/**
 * Parse an HTTP `Retry-After` header (delta-seconds or HTTP-date) into a
 * bounded delay in milliseconds, or null when absent or unreadable.
 */
export function parseRetryAfterMs(
    headers: Pick<Headers, 'get'> | null | undefined,
    maxMs = 15_000,
    now = Date.now()
): number | null {
    const raw = headers?.get?.('Retry-After')?.trim();
    if (!raw) return null;
    if (/^\d+(?:\.\d+)?$/.test(raw)) {
        const seconds = Number(raw);
        if (!Number.isFinite(seconds) || seconds < 0) return null;
        return Math.min(maxMs, Math.round(seconds * 1_000));
    }
    const parsedDate = Date.parse(raw);
    if (!Number.isFinite(parsedDate)) return null;
    return Math.min(maxMs, Math.max(0, parsedDate - now));
}

/**
 * A room HTTP answer that is not a terminal refusal, with what its JSON
 * body says: `code`, `retryable` and the `seq` it is about.
 */
export class CloudRoomHttpError extends Error {
    readonly status: number;
    readonly code: string | null;
    readonly retryable: boolean | null;
    readonly seq: number | null;
    /**
     * A held row: the earlier seq of this writer the room waits for. The
     * writer sends again from that row, with the same seqs.
     */
    readonly refusedSeq: number | null;
    /** Parsed `Retry-After` delay from the response, when present. */
    readonly retryAfterMs: number | null;
    constructor(
        message: string,
        details: {
            status: number;
            code?: unknown;
            retryable?: unknown;
            seq?: unknown;
            refusedSeq?: unknown;
            retryAfterMs?: number | null;
        }
    ) {
        super(message);
        this.name = 'CloudRoomHttpError';
        this.status = details.status;
        this.code = typeof details.code === 'string' ? details.code : null;
        this.retryable =
            typeof details.retryable === 'boolean' ? details.retryable : null;
        this.seq =
            typeof details.seq === 'number' && Number.isFinite(details.seq)
                ? details.seq
                : null;
        this.refusedSeq =
            typeof details.refusedSeq === 'number' &&
            Number.isFinite(details.refusedSeq)
                ? details.refusedSeq
                : null;
        this.retryAfterMs =
            typeof details.retryAfterMs === 'number' &&
            Number.isFinite(details.retryAfterMs) &&
            details.retryAfterMs >= 0
                ? details.retryAfterMs
                : null;
    }
}

/**
 * True when a room HTTP answer says “not now”: the same request succeeds
 * later. A terminal code, or `retryable: false`, never is.
 */
export function isTransientRoomHttpAnswer(answer: {
    status: number;
    code?: string | null;
    retryable?: boolean | null;
}): boolean {
    if (answer.code && TERMINAL_REFUSAL_CODES.has(answer.code)) return false;
    if (answer.retryable === true) return true;
    if (answer.retryable === false) return false;
    if (answer.code && TRANSIENT_ROOM_HTTP_CODES.has(answer.code)) return true;
    return (
        answer.status === 408 ||
        answer.status === 409 ||
        answer.status === 429 ||
        answer.status >= 500
    );
}

/** The JSON body and trimmed raw text of a room error answer. */
export async function readRoomErrorBodyWithRaw(
    response: Response
): Promise<{ body: Record<string, unknown> | null; rawText: string }> {
    const parseObject = (value: unknown): Record<string, unknown> | null =>
        value && typeof value === 'object'
            ? (value as Record<string, unknown>)
            : null;
    const rawText =
        typeof response.text === 'function'
            ? (await response.text().catch(() => '')).trim()
            : '';
    if (!rawText) {
        const parsed: unknown =
            typeof response.json === 'function'
                ? await response.json().catch(() => null)
                : null;
        return { body: parseObject(parsed), rawText: '' };
    }
    try {
        return { body: parseObject(JSON.parse(rawText)), rawText };
    } catch {
        return { body: null, rawText };
    }
}

export class CloudRefusalError extends Error {
    readonly code: string;
    readonly seq: number | null;
    readonly client: number | null;
    readonly need: number | null;
    readonly have: number | null;
    readonly refusedSeq: number | null;
    constructor(
        documentId: string,
        refusal: {
            code: string;
            message?: string;
            seq?: unknown;
            client?: unknown;
            need?: unknown;
            have?: unknown;
            refusedSeq?: unknown;
        }
    ) {
        const num = (value: unknown): number | null =>
            typeof value === 'number' && Number.isFinite(value) ? value : null;
        const seq = num(refusal.seq);
        const detail =
            refusal.code === 'clock_gap'
                ? `client ${String(num(refusal.client) ?? '?')} needs clock ${String(num(refusal.need) ?? '?')}, the room has ${String(num(refusal.have) ?? '?')}`
                : refusal.code === 'prior_refused'
                  ? `update ${String(num(refusal.refusedSeq) ?? '?')} was refused before it`
                  : refusal.message || refusal.code;
        super(
            `The room refused update ${seq === null ? '?' : seq} of ${documentId} (${refusal.code}): ${detail}`
        );
        this.name = 'CloudRefusalError';
        this.code = refusal.code;
        this.seq = seq;
        this.client = num(refusal.client);
        this.need = num(refusal.need);
        this.have = num(refusal.have);
        this.refusedSeq = num(refusal.refusedSeq);
    }
}

/**
 * The room’s refusal of one row, read from an HTTP body, or null when the
 * body names no terminal refusal code.
 */
export function cloudRefusalFromBody(
    documentId: string,
    body: Record<string, unknown> | null,
    seq: number | undefined
): CloudRefusalError | null {
    const code = body?.code;
    if (typeof code !== 'string' || !TERMINAL_REFUSAL_CODES.has(code))
        return null;
    return new CloudRefusalError(documentId, {
        code,
        message: typeof body?.message === 'string' ? body.message : undefined,
        seq: body?.seq ?? seq,
        client: body?.client,
        need: body?.need,
        have: body?.have,
        refusedSeq: body?.refusedSeq
    });
}

/**
 * Decode a non-OK HTTP room response into a `CloudRefusalError` (for terminal
 * room refusals) or a `CloudRoomHttpError` carrying `status`, `code`,
 * `retryable`, `seq`/`refusedSeq`, and `Retry-After`.
 */
export async function parseRoomHttpErrorResponse(
    response: Response,
    options: {
        documentId: string;
        message:
            | string
            | ((
                  status: number,
                  body: Record<string, unknown> | null,
                  rawText: string
              ) => string);
        seq?: number;
        body?: Record<string, unknown> | null;
        rawText?: string;
        attachStatusToRefusal?: boolean;
        promoteTerminalRefusal?: boolean;
    }
): Promise<CloudRefusalError | CloudRoomHttpError> {
    let body = options.body;
    let rawText = options.rawText ?? '';
    if (body === undefined) {
        const parsed = await readRoomErrorBodyWithRaw(response);
        body = parsed.body;
        rawText = parsed.rawText;
    }
    const attachStatus = (
        refusalError: CloudRefusalError
    ): CloudRefusalError => {
        if (options.attachStatusToRefusal) {
            (refusalError as CloudRefusalError & { status?: number }).status =
                response.status;
        }
        return refusalError;
    };
    const refusal = cloudRefusalFromBody(options.documentId, body, options.seq);
    if (refusal) return attachStatus(refusal);
    const message =
        typeof options.message === 'function'
            ? options.message(response.status, body, rawText)
            : options.message;
    const answer = new CloudRoomHttpError(message, {
        status: response.status,
        code: body?.code,
        retryable: body?.retryable,
        seq: body?.seq ?? options.seq,
        refusedSeq: body?.refusedSeq,
        retryAfterMs: parseRetryAfterMs(response.headers)
    });
    if (
        options.promoteTerminalRefusal &&
        !isTransientRoomHttpAnswer(answer) &&
        body?.code &&
        (answer.retryable === false ||
            response.status === 400 ||
            response.status === 413 ||
            response.status === 422)
    ) {
        return attachStatus(
            new CloudRefusalError(options.documentId, {
                code: String(body.code),
                message:
                    typeof body.message === 'string' ? body.message : undefined,
                seq: body.seq ?? options.seq,
                refusedSeq: body.refusedSeq
            })
        );
    }
    return answer;
}

/**
 * Errors no retry can fix: the document is missing an update, is broken, or
 * holds a drawing that breaks its invariants, or the room refused a row.
 * `DrawingInvariantError` is matched by name; the engine defines it.
 */
export function isTerminalDocumentError(error: unknown): boolean {
    return (
        error instanceof ClockGapError ||
        error instanceof BrokenDocumentError ||
        error instanceof CloudRefusalError ||
        error instanceof CloudProtocolError ||
        error instanceof CollabFrameError ||
        (error instanceof Error && error.name === 'DrawingInvariantError')
    );
}

export { assertEncodableDocumentState };

export const CLOUD_ASSET_DELETED_MESSAGE = 'Cloud asset was deleted';
export const CLOUD_GLYPH_CATCH_UP_MAX_ATTEMPTS = 8;
export const CLOUD_GLYPH_CATCH_UP_RETRY_MS = 50;
export const CLOUD_GLYPH_CATCH_UP_CONCURRENCY = 4;
// Shards without a live socket publish over HTTP, and each request waits
// for a cold shard room to load its baseline. A station change publishes
// every glyph shard, so two at a time took ~15 minutes for ~1,000 glyphs
// on staging.
export const CLOUD_GLYPH_PUBLISH_CONCURRENCY = 6;
export const CLOUD_PING_INTERVAL_MS = 10_000;
export const CLOUD_LIVENESS_STALE_MS = 25_000;
/** A ping timer this late means the page could not run, not a quiet room. */
export const CLOUD_LIVENESS_LATE_TICK_MS = 15_000;
/** How long the room has to answer after such a pause. */
export const CLOUD_LIVENESS_RECHECK_MS = 5_000;
/**
 * Must match the room worker's KEEPALIVE_PING_MESSAGE byte for byte. The room
 * answers this exact text while hibernated.
 */
export const CLOUD_KEEPALIVE_PING = '{"type":"ping"}';
export const CLOUD_RECONNECT_BASE_MS = 1_000;
export const CLOUD_RECONNECT_MAX_MS = 30_000;

/** Failed attempts (about two minutes) before an idle hidden tab slows down. */
export const CLOUD_RECONNECT_IDLE_AFTER_ATTEMPTS = 8;
export const CLOUD_RECONNECT_IDLE_MAX_MS = 5 * 60_000;

/**
 * `idle` is a hidden tab with nothing to send: once the quick attempts have
 * failed it retries every few minutes, so a forgotten tab does not keep
 * requesting room tokens through an outage. Showing the tab reconnects at once.
 */
export function cloudReconnectDelayMs(attempt: number, idle = false): number {
    const bounded = Math.max(0, attempt);
    const exponential =
        idle && bounded >= CLOUD_RECONNECT_IDLE_AFTER_ATTEMPTS
            ? CLOUD_RECONNECT_IDLE_MAX_MS
            : Math.min(
                  CLOUD_RECONNECT_BASE_MS * 2 ** Math.min(bounded, 30),
                  CLOUD_RECONNECT_MAX_MS
              );
    const jitter = 0.8 + Math.random() * 0.4;
    return Math.round(exponential * jitter);
}

function lapsedSubscriptionMessage(
    data:
        | {
              error?: unknown;
              subscriptionLapse?: { message?: string };
          }
        | null
        | undefined
): string {
    return (
        data?.subscriptionLapse?.message ||
        (typeof data?.error === 'string' && data.error) ||
        CLOUD_SUBSCRIPTION_LAPSED_MESSAGE
    );
}

export function isForbiddenCloudCredentialError(error: unknown): boolean {
    return (
        /room-token request failed: 40[13]\b/.test(errorMessage(error)) ||
        subscriptionLapsedCredentialDetail(error) !== null
    );
}
export const CLOUD_SUBSCRIPTION_LAPSED_CODE = 'subscription_lapsed';
export const CLOUD_SUBSCRIPTION_LAPSED_MESSAGE =
    'Collaboration on this font stopped because the owner’s subscription ended.';
/**
 * The website refused a room token because the owner’s subscription lapsed
 * past the grace period (HTTP 402). Returns the message to show, or null.
 */
export function subscriptionLapsedCredentialDetail(
    error: unknown
): string | null {
    if (
        error instanceof Error &&
        (error as Error & { code?: string }).code ===
            CLOUD_SUBSCRIPTION_LAPSED_CODE
    )
        return error.message || CLOUD_SUBSCRIPTION_LAPSED_MESSAGE;
    const match = /room-token request failed: 402\b\s*([\s\S]*)$/.exec(
        errorMessage(error)
    );
    if (!match) return null;
    try {
        return lapsedSubscriptionMessage(
            JSON.parse(match[1]) as {
                error?: string;
                subscriptionLapse?: { message?: string };
            }
        );
    } catch {
        return CLOUD_SUBSCRIPTION_LAPSED_MESSAGE;
    }
}
/** The website session ended; access to the font itself is unchanged. */
export function isSignedOutCloudCredentialError(error: unknown): boolean {
    return /room-token request failed: 401\b/.test(errorMessage(error));
}
/** The asset was deleted on the website (HTTP 404 from `/room-token`). */
export function isDeletedCloudCredentialError(error: unknown): boolean {
    if (error instanceof CloudRoomTokenError && error.status === 404)
        return true;
    const message = errorMessage(error);
    return (
        message === CLOUD_ASSET_DELETED_MESSAGE ||
        message.includes(CLOUD_ASSET_DELETED_MESSAGE) ||
        /room-token request failed: 404\b/.test(message)
    );
}
export type CloudRoomTokenSubscriptionLapse = {
    state?: string;
    message?: string;
};
export type CloudRoomTokenResult = {
    token: string;
    roomUrl: string;
    subscriptionLapse?: CloudRoomTokenSubscriptionLapse;
    glyphShardIds?: string[];
};
export class CloudRoomTokenError extends Error {
    readonly status: number;
    readonly body: string;
    readonly code?: string;
    readonly subscriptionLapse?: CloudRoomTokenSubscriptionLapse;
    readonly parsedError?: string;
    constructor(
        message: string,
        options: {
            status: number;
            body: string;
            code?: string;
            subscriptionLapse?: CloudRoomTokenSubscriptionLapse;
            parsedError?: string;
        }
    ) {
        super(message);
        this.name = 'CloudRoomTokenError';
        this.status = options.status;
        this.body = options.body;
        if (options.code !== undefined) this.code = options.code;
        if (options.subscriptionLapse !== undefined)
            this.subscriptionLapse = options.subscriptionLapse;
        if (options.parsedError !== undefined)
            this.parsedError = options.parsedError;
    }
}
/**
 * Request a fresh room token from the website for `assetId`.
 * Preserves caller `AbortSignal` (with a 15 s default timeout) and parses
 * structured `subscriptionLapse` payloads on both `200` (grace) and `402`.
 */
export async function fetchCloudRoomToken(options: {
    websiteBaseUrl: string;
    assetId: string;
    signal?: AbortSignal;
    timeoutMs?: number;
}): Promise<CloudRoomTokenResult> {
    const url = `${options.websiteBaseUrl}/api/cloud/assets/${encodeURIComponent(options.assetId)}/room-token`;
    const resp = await fetch(url, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'include',
        headers: getCloudRequestHeaders({
            'Content-Type': 'application/json'
        }),
        // This editor reads room layout 2 (features, catalog and kerning
        // rooms); the website refuses older editors for such fonts.
        body: JSON.stringify({ roomLayout: ROOM_LAYOUT_VERSION }),
        signal: abortSignalWithTimeout(
            options.signal,
            options.timeoutMs ?? 15_000
        )
    });
    let body = '';
    let data: {
        token?: string;
        roomUrl?: string;
        code?: string;
        error?: string;
        subscriptionLapse?: CloudRoomTokenSubscriptionLapse;
        glyphShardIds?: unknown;
    } = {};
    if (typeof resp.text === 'function') {
        body = await resp.text().catch(() => '');
        if (body) {
            try {
                data = JSON.parse(body) as typeof data;
            } catch {
                data = {};
            }
        }
    }
    if (!body && typeof resp.json === 'function') {
        try {
            const parsed = await resp.json();
            if (parsed && typeof parsed === 'object') {
                data = parsed as typeof data;
                body = JSON.stringify(parsed);
            }
        } catch {
            data = {};
        }
    }
    if (!resp.ok) {
        const isLapsed =
            resp.status === 402 && data.code === CLOUD_SUBSCRIPTION_LAPSED_CODE;
        throw new CloudRoomTokenError(
            isLapsed
                ? lapsedSubscriptionMessage(data)
                : `room-token request failed: ${resp.status} ${body}`,
            {
                status: resp.status,
                body,
                code: typeof data.code === 'string' ? data.code : undefined,
                subscriptionLapse: data.subscriptionLapse,
                parsedError:
                    typeof data.error === 'string' ? data.error : undefined
            }
        );
    }
    if (!body && !data.token && !data.roomUrl) {
        throw new Error(
            'room-token request failed: empty or invalid JSON response'
        );
    }
    if (!data.token || !data.roomUrl)
        throw new Error('room-token response missing token or roomUrl');
    const glyphShardIds = Array.isArray(data.glyphShardIds)
        ? data.glyphShardIds.filter(
              (id): id is string =>
                  typeof id === 'string' && id.startsWith('glyph:')
          )
        : undefined;
    return {
        token: data.token,
        roomUrl: data.roomUrl,
        ...(data.subscriptionLapse
            ? { subscriptionLapse: data.subscriptionLapse }
            : {}),
        ...(glyphShardIds && glyphShardIds.length > 0 ? { glyphShardIds } : {})
    };
}
export const CLOUD_SIGNED_OUT_MESSAGE =
    'You are signed out. Sign in again to keep editing; unsent edits are kept on this device.';
export const CLOUD_OTHER_ACCOUNT_MESSAGE =
    'This font has unsent edits made with another account. Sign in with that account to send them, or reload the page to continue with this one; the edits are kept on this device.';
export const CLOUD_COLLAB_RELOAD_MESSAGE =
    'Please reload the editor to continue collaborating.';
export const CLOUD_COLLAB_FORMAT_CHANGED_MESSAGE =
    'The collaboration format changed. Please reload the editor to continue collaborating.';
export const CLOUD_COLLAB_SERVICE_UPDATING_MESSAGE =
    'The collaboration service is updating. Please try again in a moment.';

/** Default website base URL for the room-token endpoint. */
export const DEFAULT_WEBSITE_BASE_URL = resolveWebsiteURL();

export type CloudAssetRole = 'owner' | 'editor' | 'viewer';

export function decodeBase64UrlJson<T>(value: string): T | null {
    try {
        const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
        const padded = normalized.padEnd(
            Math.ceil(normalized.length / 4) * 4,
            '='
        );
        const decoded = atob(padded);
        return JSON.parse(decoded) as T;
    } catch {
        return null;
    }
}

export function extractRoleFromRoomToken(token: string): CloudAssetRole | null {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    const payload = decodeBase64UrlJson<{ role?: string }>(parts[1]);
    if (
        payload?.role === 'owner' ||
        payload?.role === 'editor' ||
        payload?.role === 'viewer'
    )
        return payload.role;
    return null;
}

/** The account a room token was issued to, or null when it cannot be read. */
export function userIdFromRoomToken(token: string): string | null {
    const payload = String(token || '').split('.')[1];
    const userId = payload
        ? decodeBase64UrlJson<{ userId?: string | number }>(payload)?.userId
        : null;
    return userId ? String(userId) : null;
}

/** Minimum remaining TTL (ms) to reuse an existing room token across open/save-as. */
export const ROOM_TOKEN_REUSE_MIN_TTL_MS = 120_000;

/** A room token's expiry (ms), or 0 when it cannot be read. */
export function roomTokenExpiresAt(token: string | null | undefined): number {
    const payload = String(token || '').split('.')[1];
    if (!payload) return 0;
    const json = decodeBase64UrlJson<{ exp?: unknown }>(payload);
    if (!json) return 0;
    const exp = Number(json.exp);
    // Room tokens carry milliseconds; a JWT-style seconds value is
    // read as such.
    return Number.isFinite(exp) ? (exp < 1e12 ? exp * 1000 : exp) : 0;
}

/**
 * True when `token` still has at least `minTtlMs` before expiry.
 * When `token` has no readable expiry (`exp === 0`), returns
 * `options?.reuseNonJwt === true` (save-as reuses non-JWT/opaque tokens;
 * open and live-session reuse require a readable future expiry).
 */
export function canReuseRoomToken(
    token: string | null | undefined,
    minTtlMs = ROOM_TOKEN_REUSE_MIN_TTL_MS,
    options?: { reuseNonJwt?: boolean }
): boolean {
    const exp = roomTokenExpiresAt(token);
    if (exp <= 0) return options?.reuseNonJwt === true;
    return exp > Date.now() + minTtlMs;
}

export type CloudSeededShardAttestation = {
    shardId: string;
    checkpointObjectKey: string;
    checkpointSha256: string;
    checkpointByteLength: number;
    checkpointLogId: number;
    checkpointAt?: number;
};

export type CloudSeedDocumentSetResult = {
    coreCheckpointLogId: number | null;
    attestations: CloudSeededShardAttestation[];
};

export type CloudShardIoProgress = {
    completed: number;
    total: number;
    bytesCompleted: number;
    bytesTotal: number;
    shardId?: string;
};

/** Overrides for bounded shard HTTP. Production callers omit this. */
export type CloudShardIoOptions = {
    concurrency?: number;
    maxRequests?: number;
    maxBytes?: number;
    transport?: 'auto' | 'pack' | 'per-shard';
    signal?: AbortSignal;
    progressOffset?: number;
    progressTotal?: number;
    progressBytesOffset?: number;
    progressBytesTotal?: number;
    onProgress?: (progress: CloudShardIoProgress) => void | Promise<void>;
    onShardLanded?: (
        attestation: CloudSeededShardAttestation
    ) => void | Promise<void>;
};

export function shardIoConcurrency(
    options: CloudShardIoOptions | undefined,
    fallback: number
): number {
    return Math.max(1, options?.concurrency ?? fallback);
}

export function shardIoTotals(
    options: CloudShardIoOptions | undefined,
    itemCount: number,
    byteLength: number
): {
    completed: number;
    total: number;
    bytesCompleted: number;
    bytesTotal: number;
} {
    return {
        completed: options?.progressOffset ?? 0,
        total: options?.progressTotal ?? itemCount,
        bytesCompleted: options?.progressBytesOffset ?? 0,
        bytesTotal: options?.progressBytesTotal ?? byteLength
    };
}

export async function emitShardIoProgress(
    options: CloudShardIoOptions | undefined,
    progress: CloudShardIoProgress
): Promise<void> {
    throwIfAborted(options?.signal);
    await options?.onProgress?.(progress);
    await yieldToUi();
    throwIfAborted(options?.signal);
}

export { getCloudRequestHeaders } from './cloud-website-api';

export const HYDRATE_PACK_FETCH_TIMEOUT_MS = 90_000;

/**
 * Unified transient-error classifier for pack/shard HTTP transport retries
 * (`fetchCloudShardStateWithRetry`, `_hydratePack`, `_seedPack`, `_runPackSlots`).
 * AbortSignal.timeout() rejects as TimeoutError ("signal timed out").
 * A caller-cancelled signal or a terminal room refusal is never retried.
 */
export function isRetryablePackTransportError(
    error: unknown,
    options: {
        callerAborted: boolean;
        attempt?: number;
        maxAttempts?: number;
        maxTimeoutAttempts?: number;
        /**
         * True in `_runPackSlots`, where retrying halves concurrency to relieve
         * server/DO overload (5xx, 1102, exceededMemory, timeouts) without
         * adding an extra retry for pure client-side `Failed to fetch` that
         * the inner pack loop already retried.
         */
        slotReductionOnly?: boolean;
    }
): boolean {
    if (options.callerAborted) return false;
    if (
        options.attempt !== undefined &&
        options.maxAttempts !== undefined &&
        options.attempt >= options.maxAttempts
    )
        return false;
    const name = error instanceof Error ? error.name : '';
    const message = error instanceof Error ? error.message : String(error);
    const ownTimeout =
        name === 'TimeoutError' || /signal timed out/i.test(message);
    if (ownTimeout) {
        return (
            options.attempt === undefined ||
            options.attempt < (options.maxTimeoutAttempts ?? 1)
        );
    }
    if (name === 'AbortError') return false;
    // The room can't read its own journal: every try fails the same way.
    if (error instanceof CloudRefusalError || /broken_journal/.test(message))
        return false;
    // The state moved on or is being rebuilt: asking again gets it.
    if (error instanceof CloudRoomHttpError)
        return isTransientRoomHttpAnswer(error);
    if (options.slotReductionOnly) {
        return /503|1102|10001|exceededMemory|internal error|do_timeout/i.test(
            message
        );
    }
    if (/state_superseded|state_unavailable/.test(message)) return true;
    return /503|1102|10001|exceededMemory|Failed to fetch|ERR_ABORTED|ERR_FAILED|NETWORK_CHANGED|unavailable|do_timeout|timed out|timeout|incomplete|internal error|network error|aborted|shard pack hydrate failed: 5\d\d/i.test(
        message
    );
}

/**
 * AbortSignal.timeout() rejects as TimeoutError ("signal timed out").
 * Older browsers used AbortError for the same timer. A caller-cancelled
 * signal is a different abort and must not be retried.
 */
export function shouldRetryHydrateTransport(
    error: unknown,
    callerAborted: boolean,
    attempt: number
): boolean {
    return isRetryablePackTransportError(error, {
        callerAborted,
        attempt,
        maxAttempts: 3,
        maxTimeoutAttempts: 1
    });
}

export function abortSignalWithTimeout(
    signal: AbortSignal | undefined,
    timeoutMs: number
): AbortSignal {
    const timeout = AbortSignal.timeout(timeoutMs);
    if (!signal) return timeout;
    if (typeof AbortSignal.any === 'function')
        return AbortSignal.any([signal, timeout]);
    const controller = new AbortController();
    if (signal.aborted) {
        controller.abort(signal.reason);
        return controller.signal;
    }
    const cleanup = (): void => {
        signal.removeEventListener('abort', onCallerAbort);
        timeout.removeEventListener('abort', onTimeoutAbort);
    };
    const onCallerAbort = (): void => {
        cleanup();
        controller.abort(signal.reason);
    };
    const onTimeoutAbort = (): void => {
        cleanup();
        controller.abort(timeout.reason);
    };
    signal.addEventListener('abort', onCallerAbort, { once: true });
    timeout.addEventListener('abort', onTimeoutAbort, { once: true });
    return controller.signal;
}

export async function parseRequiredJsonResponse<T>(
    response: Response,
    errorPrefix: string
): Promise<T> {
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('application/json')) {
        const body = await response.text().catch(() => '');
        const bodyPreview = body.trim().slice(0, 160);
        throw new Error(
            `${errorPrefix}: expected JSON response but received ${contentType || 'unknown content type'}${bodyPreview ? ` (${bodyPreview})` : ''}`
        );
    }
    return (await response.json()) as T;
}

export type CloudLiveDocumentState = {
    update: string;
    serverStateVector?: string;
};

export async function sha256Digest(bytes: Uint8Array): Promise<Uint8Array> {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle?.digest)
        throw new Error('SHA-256 is unavailable in this environment');
    const input: ArrayBuffer | Uint8Array<ArrayBuffer> =
        bytes.buffer instanceof ArrayBuffer
            ? (bytes as Uint8Array<ArrayBuffer>)
            : new Uint8Array(bytes);
    return new Uint8Array(await subtle.digest('SHA-256', input));
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
    const digest = await sha256Digest(bytes);
    return Array.from(digest, (byte) =>
        byte.toString(16).padStart(2, '0')
    ).join('');
}

export function isPackUnsupportedStatus(status: number): boolean {
    return status === 404 || status === 405;
}

export function ackIsDurable(
    msg: Record<string, unknown>,
    pendingIds: string[],
    seq: number
): boolean {
    if (msg.durable !== true) return false;
    if (!pendingIds.length) return true;
    return pendingIds.some((clientTransactionId) =>
        isExactDurableAck(msg, {
            clientTransactionId,
            seq
        })
    );
}

const CLOUD_GLYPH_CATCH_UP_FETCH_TIMEOUT_MS = 15_000;

/** Build a `glyphId -> revision` map from `bridge.listGlyphRevisionTokens()`. */
export function buildGlyphRevisionTokenMap(
    bridge: Pick<PatchSyncEngine, 'listGlyphRevisionTokens'> | null | undefined,
    prefetchedTokens?: Array<{ glyphId?: string; revision?: string }>
): Map<string, string> {
    const map = new Map<string, string>();
    const tokens =
        prefetchedTokens ?? bridge?.listGlyphRevisionTokens?.() ?? [];
    for (const entry of tokens) {
        if (entry?.glyphId && entry.revision)
            map.set(entry.glyphId, entry.revision);
    }
    return map;
}

export function collectStaleResidentGlyphIds(
    bridge: Pick<
        PatchSyncEngine,
        | 'glyphHasCatchUpRevision'
        | 'hasResidentGlyphDocument'
        | 'listGlyphRevisionTokens'
        | 'listLiveGlyphDocumentIds'
    >,
    options?: {
        prefetchedTokens?: Array<{ glyphId?: string; revision?: string }>;
        prefetchedTokenMap?: ReadonlyMap<string, string>;
        eligibleSubsetIds?: ReadonlySet<string>;
        excludeDocumentIds?: ReadonlySet<string>;
        residentOnly?: boolean;
    }
): string[] {
    if (typeof bridge.glyphHasCatchUpRevision !== 'function') return [];
    const prefetchedTokenMap = options?.prefetchedTokenMap;
    const tokens =
        options?.prefetchedTokens ??
        (prefetchedTokenMap
            ? null
            : (bridge.listGlyphRevisionTokens?.() ?? []));
    const tokenCount = prefetchedTokenMap
        ? prefetchedTokenMap.size
        : (tokens?.length ?? 0);
    const eligibleSubsetIds = options?.eligibleSubsetIds;
    const excludeDocumentIds = options?.excludeDocumentIds;
    const restrictToResident =
        options?.residentOnly === true || !!eligibleSubsetIds;
    const liveDocIds =
        restrictToResident &&
        typeof bridge.listLiveGlyphDocumentIds === 'function'
            ? bridge.listLiveGlyphDocumentIds()
            : null;
    if (
        liveDocIds &&
        liveDocIds.length + (eligibleSubsetIds?.size ?? 0) < tokenCount
    ) {
        const revisionByGlyphId =
            prefetchedTokenMap ??
            buildGlyphRevisionTokenMap(bridge, tokens ?? undefined);
        const candidateIds = new Set<string>(eligibleSubsetIds);
        for (const documentId of liveDocIds) {
            if (excludeDocumentIds?.has(documentId)) continue;
            const glyphId = glyphIdFromDocumentId(documentId);
            if (glyphId) candidateIds.add(glyphId);
        }
        const stale: string[] = [];
        for (const glyphId of candidateIds) {
            const documentId = glyphDocumentId(glyphId);
            if (excludeDocumentIds?.has(documentId)) continue;
            const revision = revisionByGlyphId.get(glyphId);
            if (
                revision &&
                bridge.glyphHasCatchUpRevision(documentId, revision) !== true
            )
                stale.push(glyphId);
        }
        return stale;
    }
    const stale: string[] = [];
    const checkEntry = (
        glyphId: string | undefined,
        revision: string | undefined
    ): void => {
        if (!glyphId || !revision) return;
        const documentId = glyphDocumentId(glyphId);
        if (excludeDocumentIds?.has(documentId)) return;
        if (
            restrictToResident &&
            !eligibleSubsetIds?.has(glyphId) &&
            bridge.hasResidentGlyphDocument?.(documentId) !== true
        )
            return;
        if (bridge.glyphHasCatchUpRevision(documentId, revision) !== true)
            stale.push(glyphId);
    };
    if (prefetchedTokenMap) {
        for (const [glyphId, revision] of prefetchedTokenMap)
            checkEntry(glyphId, revision);
    } else {
        for (const token of tokens ?? [])
            checkEntry(token?.glyphId, token?.revision);
    }
    return stale;
}

export function createMicrotaskRevisionLookup(
    bridge: Pick<PatchSyncEngine, 'listGlyphRevisionTokens'> &
        Partial<Pick<PatchSyncEngine, 'getGlyphRevisionToken'>>
): (glyphId: string) => string | undefined {
    if (typeof bridge.getGlyphRevisionToken === 'function') {
        return (glyphId: string): string | undefined =>
            bridge.getGlyphRevisionToken!(glyphId);
    }
    let cached: Map<string, string> | null = null;
    return (glyphId: string): string | undefined => {
        if (!cached) {
            cached = buildGlyphRevisionTokenMap(bridge);
            queueMicrotask(() => {
                cached = null;
            });
        }
        return cached.get(glyphId);
    };
}

function defaultGlyphCatchUpWait(
    attempt: number,
    signal?: AbortSignal
): Promise<void> {
    const delayMs = CLOUD_GLYPH_CATCH_UP_RETRY_MS * 2 ** attempt;
    return waitForRetry(delayMs, signal);
}

function resolvedCatchUpRevision(options: {
    expectedRevision?: string;
    resolveExpectedRevision?: () => string | undefined;
}): string | undefined {
    const live = options.resolveExpectedRevision?.();
    if (typeof live === 'string' && live) return live;
    if (
        typeof options.expectedRevision === 'string' &&
        options.expectedRevision
    )
        return options.expectedRevision;
    return undefined;
}

function editorGlyphNamesShowingCloudDocument(documentId: string): string[] {
    const glyphId = glyphIdFromDocumentId(documentId);
    if (!glyphId) return [];
    const outlineEditor = window.glyphCanvas?.outlineEditor;
    if (!outlineEditor?.active) return [];
    const parsed = outlineEditor.parseGlyphStack?.() ?? [];
    const names = [
        ...parsed.map((item: { glyphName?: string }) => item.glyphName),
        window.glyphCanvas?.getCurrentGlyphName?.()
    ].filter((name): name is string => Boolean(name));
    const bridge = window.changeBridge ?? window.patchSyncEngine;
    const matching: string[] = [];
    for (const rawName of names) {
        const baseName =
            parseFeatureVariationGlyphName(rawName)?.baseName ?? rawName;
        if (bridge?.glyphDocumentIdForName?.(baseName) === documentId) {
            matching.push(baseName);
            continue;
        }
        const glyph =
            window.currentFontModel?.resolveGlyphView?.(rawName) ??
            window.currentFontModel?.resolveGlyphView?.(baseName);
        const resolvedId =
            glyph && 'sourceGlyph' in glyph
                ? (glyph.sourceGlyph as { id?: string } | undefined)?.id
                : glyph && 'id' in glyph
                  ? glyph.id
                  : undefined;
        if (resolvedId === glyphId) matching.push(baseName);
    }
    return matching;
}

export function relayGlyphStateToLinkedWindows(
    bridge: Pick<PatchSyncEngine, 'encodeDocumentState'> &
        Partial<
            Pick<
                PatchSyncEngine,
                | 'encodeVerifiedDocumentState'
                | 'hasUnsentLocalUpdates'
                | 'isDocumentIdBroken'
            >
        >,
    documentId: string,
    options?: {
        deltaParts?: readonly Uint8Array[];
        preEncodedState?: Uint8Array;
    }
): void {
    if (!window.windowRole?.isMainWindow?.()) return;
    if (
        typeof window.windowSync?.hasLinkedPeers === 'function' &&
        !window.windowSync.hasLinkedPeers()
    )
        return;
    const envelope = createLinkedWindowCatchUpEnvelope(
        documentId,
        window.windowRole?.instanceId ?? null
    );
    const canBypassEncode =
        typeof bridge.hasUnsentLocalUpdates === 'function' &&
        !bridge.hasUnsentLocalUpdates(documentId) &&
        bridge.isDocumentIdBroken?.(documentId) !== true;
    if (canBypassEncode && options?.deltaParts?.length) {
        const nonEmpty = options.deltaParts.filter((p) => p.byteLength > 0);
        if (nonEmpty.length) {
            const deltaEnvelope = {
                ...envelope,
                metadata: { ...envelope.metadata, deltaCatchUp: true }
            };
            window.windowSync?.broadcastCloudRelayUpdate?.(
                nonEmpty.length === 1 ? nonEmpty[0] : nonEmpty,
                deltaEnvelope,
                documentId
            );
            return;
        }
    }
    if (canBypassEncode && options?.preEncodedState?.byteLength) {
        window.windowSync?.broadcastCloudRelayUpdate?.(
            options.preEncodedState,
            envelope,
            documentId
        );
        return;
    }
    const bytes =
        typeof bridge.encodeVerifiedDocumentState === 'function'
            ? bridge.encodeVerifiedDocumentState(documentId, {
                  copyBytes: false
              })
            : bridge.encodeDocumentState?.(documentId);
    if (!bytes?.byteLength) return;
    // Linked windows get only what this window integrated, never changes
    // it holds pending or a document it marked broken.
    if (typeof bridge.encodeVerifiedDocumentState !== 'function') {
        assertEncodableDocumentState(bytes, documentId);
    }
    window.windowSync?.broadcastCloudRelayUpdate?.(bytes, envelope, documentId);
}

export function refreshEditorAfterGlyphDocumentCatchUp(
    documentId: string
): void {
    const showing = editorGlyphNamesShowingCloudDocument(documentId);
    if (!showing.length) return;
    const refresh = window.syncRustCacheAndRefreshCanvas;
    if (typeof refresh === 'function') {
        void refresh(showing[0], showing[0], {
            allowSelectedDrawingFallback: true
        });
        return;
    }
    const outlineEditor = window.glyphCanvas?.outlineEditor;
    if (isOutlineEditorInteractiveEditActive(outlineEditor)) {
        if (
            outlineEditor?.draggingSomething ||
            outlineEditor?.isDragCommitInFlight
        ) {
            outlineEditor.pendingRemoteRefreshAfterDrag = true;
        } else {
            outlineEditor?._markRefreshAfterPreviewCommit?.();
        }
        return;
    }
    if (outlineEditor?.selectedDrawingId) {
        void outlineEditor.fetchDrawingData?.(true, showing[0]);
        return;
    }
    void outlineEditor?.interpolateCurrentGlyph?.(true);
}

let glyphLogCursors = new WeakMap<object, number>();

type GlyphDocumentInstanceSource = {
    getDocumentResidencyToken?: (
        documentId: string
    ) => object | null | undefined;
    getDocumentInstance?: (documentId: string) => object | null | undefined;
};

function glyphDocumentInstance(
    bridge: unknown,
    documentId: string
): object | null {
    const source = bridge as GlyphDocumentInstanceSource | null;
    if (typeof source?.getDocumentResidencyToken === 'function')
        return source.getDocumentResidencyToken(documentId) ?? null;
    return source?.getDocumentInstance?.(documentId) ?? null;
}

export function glyphLogCursorFor(bridge: unknown, documentId: string): number {
    const doc = glyphDocumentInstance(bridge, documentId);
    return doc ? (glyphLogCursors.get(doc) ?? 0) : 0;
}

/** Move the cursor; call only after every row through `logId` applied. */
export function rememberGlyphLogCursor(
    bridge: unknown,
    documentId: string,
    logId: number
): void {
    if (!Number.isFinite(logId) || logId <= 0) return;
    const doc = glyphDocumentInstance(bridge, documentId);
    if (!doc || (glyphLogCursors.get(doc) ?? 0) >= logId) return;
    glyphLogCursors.set(doc, logId);
}

export function rememberLoadedDocumentLogCursor(
    bridge: unknown,
    documentId: string,
    logId: number | null | undefined,
    path: string
): void {
    rememberLoadedDocumentLogCursors(bridge, [[documentId, logId]], path);
}

export function rememberLoadedDocumentLogCursors(
    bridge: unknown,
    loads: Iterable<readonly [string, number | null | undefined]>,
    path: string
): void {
    const withoutLogId: string[] = [];
    for (const [documentId, logId] of loads) {
        if (typeof logId === 'number' && Number.isInteger(logId) && logId > 0)
            rememberGlyphLogCursor(bridge, documentId, logId);
        else withoutLogId.push(documentId);
    }
    if (withoutLogId.length) {
        recordCollabTrace('log-cursor-unknown', [], {
            path,
            count: withoutLogId.length,
            documents: withoutLogId.slice(0, 20)
        });
    }
}

/** The cursor the next catch-up of `documentId` asks after (tests, traces). */
export function loadedDocumentLogCursor(
    bridge: unknown,
    documentId: string
): number {
    return glyphLogCursorFor(bridge, documentId);
}

/** Forget every cursor (tests). */
export function resetGlyphLogCursors(): void {
    glyphLogCursors = new WeakMap();
}

function formatRoomHttpErrorMessage(
    label: string,
    documentId: string
): (status: number, body: Record<string, unknown> | null) => string {
    return (status, body) =>
        `${label} failed (${status}${typeof body?.code === 'string' ? ` ${body.code}` : ''}) for ${documentId}`;
}

function throwIfRoomAuthError(
    status: number,
    label: string,
    documentId: string
): void {
    if (status === 401 || status === 403) {
        const error = new Error(
            `${label} failed (${status}) for ${documentId}`
        ) as Error & { status?: number };
        error.status = status;
        throw error;
    }
}

/**
 * Collect contiguous non-empty tail updates for atomic batch application via
 * `applyUpdatesWithIntegrity` (zero JS/WASM `mergeYjsUpdates` round-trip, PM-66).
 */
export function collectContiguousTailUpdates(
    updates: readonly Uint8Array[]
): Uint8Array[] {
    return updates.filter((part) => part.byteLength > 0);
}

type ApplyDocumentCatchUpWithOptions = (
    documentId: string,
    update: Uint8Array | readonly Uint8Array[],
    collaborationMessages?: CollaborationMessageEnvelope[],
    remoteEntries?: unknown[],
    expectedRevision?: string,
    options?: { deferGeometryIntegrityPoison?: boolean }
) => boolean;

function applyCatchUpWithDeferredGeometryPoison(
    bridge: PatchSyncEngine,
    documentId: string,
    update: Uint8Array | readonly Uint8Array[],
    expectedRevision: string | undefined
): boolean {
    const fn = bridge.applyDocumentCatchUp as
        ApplyDocumentCatchUpWithOptions | undefined;
    if (typeof fn === 'function') {
        return fn.call(
            bridge,
            documentId,
            update,
            undefined,
            undefined,
            expectedRevision,
            { deferGeometryIntegrityPoison: true }
        );
    }
    bridge.applyDocumentCheckpoint?.(documentId, update);
    return true;
}

export async function catchUpCloudDocument(options: {
    bridge: PatchSyncEngine;
    token: string;
    roomUrl: string;
    websiteBaseUrl: string;
    assetId: string;
    documentId: string;
    expectedRevision?: string;
    forceBody?: boolean;
    resolveExpectedRevision?: () => string | undefined;
    maxAttempts?: number;
    wait?: (attempt: number) => Promise<void>;
    signal?: AbortSignal;
    fetchTimeoutMs?: number;
}): Promise<boolean> {
    throwIfAborted(options.signal);
    const fetchTimeoutMs =
        options.fetchTimeoutMs ?? CLOUD_GLYPH_CATCH_UP_FETCH_TIMEOUT_MS;
    const liveUrl = new URL(
        normalizeCloudShardLiveHttpUrl(
            options.roomUrl,
            options.websiteBaseUrl,
            options.assetId,
            options.documentId
        )
    );
    let afterLogId = 0;
    const setAfterLogId = (cursor: number): void => {
        afterLogId = cursor;
        liveUrl.searchParams.set('afterLogId', String(cursor));
    };
    const checkResident = (): boolean =>
        typeof options.bridge.hasResidentGlyphDocument !== 'function' ||
        options.bridge.hasResidentGlyphDocument(options.documentId) === true;
    let resident = checkResident();
    // When the cursor is below the room’s checkpoint, the room answers with the
    // folded shard state (`X-Catch-Up: state`) instead of a 409 and a second
    // request to /state.
    liveUrl.searchParams.set('rebaseline', 'state');
    // The cursor belongs to one document instance. Rows after it apply only
    // to that instance: an unload or a new hydrate meanwhile replaces it.
    let cursorInstance = resident
        ? glyphDocumentInstance(options.bridge, options.documentId)
        : null;
    setAfterLogId(
        resident && !options.forceBody
            ? glyphLogCursorFor(options.bridge, options.documentId)
            : 0
    );
    if (isCollabTraceOn()) {
        recordCollabTrace('log-fetch', [], {
            document: options.documentId,
            after: afterLogId,
            resident,
            caller: new Error().stack?.split('\n').slice(2, 6) ?? []
        });
    }
    /**
     * True when the document the cursor was read from is gone or replaced.
     * The cursor then restarts from the current instance (0, the folded
     * state, when it is not loaded); the response is thrown away.
     */
    const cursorInstanceReplaced = (): boolean => {
        if (afterLogId <= 0) {
            // From 0 the room answers with the whole state, which applies
            // to whichever instance holds the document.
            resident = checkResident();
            return false;
        }
        const current = glyphDocumentInstance(
            options.bridge,
            options.documentId
        );
        if (current === cursorInstance) {
            resident = checkResident();
            return false;
        }
        resident = checkResident();
        cursorInstance = resident ? current : null;
        setAfterLogId(
            resident && current
                ? glyphLogCursorFor(options.bridge, options.documentId)
                : 0
        );
        return true;
    };
    const noteCursorInstance = (): void => {
        resident = checkResident();
        cursorInstance = glyphDocumentInstance(
            options.bridge,
            options.documentId
        );
    };
    const advanceLogCursor = (logId: number, noteInstance = true): void => {
        if (noteInstance) noteCursorInstance();
        rememberGlyphLogCursor(options.bridge, options.documentId, logId);
        if (Number.isInteger(logId) && logId > afterLogId) setAfterLogId(logId);
    };
    const formatCatchUpError = formatRoomHttpErrorMessage(
        'Live glyph catch-up',
        options.documentId
    );
    let instanceRestarts = 0;
    const maxAttempts = Math.max(
        1,
        options.maxAttempts ?? CLOUD_GLYPH_CATCH_UP_MAX_ATTEMPTS
    );
    const wait =
        options.wait ??
        ((attempt: number) => defaultGlyphCatchUpWait(attempt, options.signal));
    let lastError: Error | null = null;
    const revisionSatisfied = (
        expectedRevision = resolvedCatchUpRevision(options),
        requireChecker = false
    ): boolean => {
        if (!expectedRevision) return !requireChecker;
        if (typeof options.bridge.glyphHasCatchUpRevision !== 'function')
            return !requireChecker;
        return options.bridge.glyphHasCatchUpRevision(
            options.documentId,
            expectedRevision
        );
    };
    const applyCatchUpBytes = (
        bytes: Uint8Array,
        certifiedThrough = false
    ): boolean => {
        if (!bytes.byteLength) return false;
        const appliedResult = applyCatchUpWithDeferredGeometryPoison(
            options.bridge,
            options.documentId,
            bytes,
            certifiedThrough ? undefined : resolvedCatchUpRevision(options)
        );
        let applied = appliedResult;
        // Main keeps what it received even when the revision is not there yet
        // or its own document had it already; its linked windows may not.
        relayGlyphStateToLinkedWindows(options.bridge, options.documentId, {
            preEncodedState: bytes
        });
        // Through a certified room log id, the folded state already holds the
        // expected write even when a concurrent writer's stamp won LWW.
        if (applied && !certifiedThrough && !revisionSatisfied())
            applied = false;
        return applied;
    };
    const applyCertifiedCheckpoint = async (
        stateResponse?: Response,
        checkpointOptions?: { throwOnNon404?: boolean }
    ): Promise<'applied' | 'not-found' | 'stale'> => {
        const stateUrl = normalizeCloudShardHttpUrl(
            options.roomUrl,
            options.websiteBaseUrl,
            options.assetId,
            options.documentId
        );
        const response =
            stateResponse ??
            (await fetch(stateUrl, {
                method: 'GET',
                headers: {
                    Authorization: `Bearer ${options.token}`,
                    Accept: 'application/octet-stream'
                },
                signal: abortSignalWithTimeout(options.signal, fetchTimeoutMs)
            }));
        if (!response.ok) {
            if (!stateResponse) {
                throwIfRoomAuthError(
                    response.status,
                    'Live glyph catch-up',
                    options.documentId
                );
                const roomError = await parseRoomHttpErrorResponse(response, {
                    documentId: options.documentId,
                    message: formatCatchUpError
                });
                if (
                    roomError instanceof CloudRefusalError ||
                    (checkpointOptions?.throwOnNon404 &&
                        response.status !== 404)
                )
                    throw roomError;
            }
            return response.status === 404 ? 'not-found' : 'stale';
        }
        const through = checkpointLogIdFromHeaders(response.headers);
        const bytes = new Uint8Array(await response.arrayBuffer());
        throwIfAborted(options.signal);
        const ok = applyCatchUpBytes(bytes, through !== null);
        if (ok && bytes.byteLength && through !== null) {
            // The state is the checkpoint folded with the live tail through
            // this log id; later catch-ups start after it.
            advanceLogCursor(through);
        }
        if (ok) {
            refreshEditorAfterGlyphDocumentCatchUp(options.documentId);
            return 'applied';
        }
        return 'stale';
    };
    const isDeletedAndUnneeded = (): boolean =>
        options.bridge.isDeletedGlyphDocument?.(options.documentId) === true &&
        (options.bridge.hasResidentGlyphDocument?.(options.documentId) !==
            true ||
            options.bridge.isEmptyGlyphDocument?.(options.documentId) === true);
    let stateNotFound = false;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        throwIfAborted(options.signal);
        if (isDeletedAndUnneeded()) return false;
        if (attempt > 0) {
            await wait(attempt - 1);
            throwIfAborted(options.signal);
            if (isDeletedAndUnneeded()) return false;
        }
        const expectedRevision = resolvedCatchUpRevision(options);
        if (!options.forceBody && revisionSatisfied(expectedRevision, true))
            return true;
        try {
            if (!resident && !stateNotFound) {
                // An unloaded document holds neither the room's R2 seed
                // snapshot (`checkpointLogId === 0`) nor any later checkpoint.
                // Requesting `/live?afterLogId=0` returns only tail rows when
                // the room's checkpoint is still 0, causing a `ClockGapError`.
                // Download the folded `/state` directly (1 GET), falling back
                // to `/live` only when `/state` returns 404 (brand-new glyph).
                const checkpointOutcome = await applyCertifiedCheckpoint(
                    undefined,
                    { throwOnNon404: true }
                );
                if (checkpointOutcome === 'applied') return true;
                if (checkpointOutcome === 'not-found') stateNotFound = true;
                else {
                    lastError = new Error(
                        `Live glyph catch-up revision mismatch for ${options.documentId}`
                    );
                    continue;
                }
            }
            const response = await fetch(liveUrl.toString(), {
                method: 'GET',
                headers: {
                    Authorization: `Bearer ${options.token}`,
                    Accept: 'application/octet-stream, application/json'
                },
                signal: abortSignalWithTimeout(options.signal, fetchTimeoutMs)
            });
            throwIfRoomAuthError(
                response.status,
                'Live glyph catch-up',
                options.documentId
            );
            if (response.status === 404) {
                lastError = new Error(
                    `Live glyph catch-up not found for ${options.documentId}`
                );
                if (!expectedRevision) return false;
                continue;
            }
            if (!response.ok) {
                let body: Record<string, unknown> | null | undefined;
                if (response.status === 409) {
                    body = (await readRoomErrorBodyWithRaw(response)).body;
                    if (
                        body?.code === 'rebaseline_required' &&
                        (await applyCertifiedCheckpoint()) === 'applied'
                    ) {
                        // The cursor is behind the retained checkpoint. Fetch the
                        // shard's folded state; only advance `afterLogId` once
                        // that state actually applies (inside
                        // `applyCertifiedCheckpoint`). Advancing the cursor before
                        // `/state` succeeds would skip missed rows on retry.
                        return true;
                    }
                }
                const roomError = await parseRoomHttpErrorResponse(response, {
                    documentId: options.documentId,
                    ...(body !== undefined ? { body } : {}),
                    message: formatCatchUpError
                });
                if (
                    roomError instanceof CloudRefusalError ||
                    !isTransientRoomHttpAnswer(roomError)
                )
                    throw roomError;
                lastError = roomError;
                continue;
            }
            if (response.headers.get('X-Catch-Up') === 'state') {
                if ((await applyCertifiedCheckpoint(response)) === 'applied')
                    return true;
                lastError = new Error(
                    `Live glyph catch-up revision mismatch for ${options.documentId}`
                );
                continue;
            }
            const contentType = response.headers.get('content-type') || '';
            let tailHighWater = Number.NaN;
            let update: Uint8Array = new Uint8Array();
            let payloadsToApply: Uint8Array[] = [];
            if (
                contentType.toLowerCase().includes('application/octet-stream')
            ) {
                const bytes = new Uint8Array(await response.arrayBuffer());
                const frames = decodeCollabLiveFrames(bytes);
                const terminal = frames.find((frame) => frame.type === 3);
                const hasTerminal = !!terminal;
                tailHighWater = Number(terminal?.logId);
                if (!hasTerminal) {
                    lastError = new Error(
                        `Live glyph catch-up missing terminal frame for ${options.documentId}`
                    );
                    continue;
                }
                const checkpoint = frames.find((frame) => frame.type === 1);
                // Rows follow the cursor, or the room's checkpoint when the
                // cursor is older; a hole throws before anything applies.
                const checkpointLogId =
                    checkpoint && Number.isInteger(checkpoint.logId)
                        ? checkpoint.logId
                        : 0;
                payloadsToApply = assertAndAssembleContiguousTailFrames(
                    options.documentId,
                    frames,
                    afterLogId > 0
                        ? Math.max(afterLogId, checkpointLogId)
                        : null,
                    tailHighWater
                );
                update = payloadsToApply[0] || new Uint8Array();
            } else {
                const payload =
                    await parseRequiredJsonResponse<CloudLiveDocumentState>(
                        response,
                        'Live glyph catch-up'
                    );
                update =
                    typeof payload.update === 'string' &&
                    payload.update.length > 0
                        ? base64ToU8(payload.update)
                        : new Uint8Array();
            }
            throwIfAborted(options.signal);
            if (cursorInstanceReplaced()) {
                // Rows after the old cursor would land on a document that
                // does not hold the rows before them. Ask again from the
                // current instance's cursor; this does not use up an attempt.
                lastError = new Error(
                    `Live glyph catch-up for ${options.documentId} started on a document that was unloaded or replaced`
                );
                if (instanceRestarts < maxAttempts) {
                    instanceRestarts += 1;
                    attempt -= 1;
                }
                continue;
            }
            if (!update.length && !payloadsToApply.length) {
                // Nothing after this document's cursor: it already holds the
                // room's tail. The room names a revision only once its write
                // is durable, so the expected write is in it, whichever
                // concurrent writer's stamp the document kept. Waiting for
                // that stamp would hold back every later catch-up.
                // Guard tailHighWater === 0 when an expected revision is still
                // unsatisfied so an in-flight collaborator HTTP glyph write is
                // not prematurely marked converged at logId 0 (CT-15).
                if (
                    resident &&
                    !options.forceBody &&
                    Number.isInteger(tailHighWater) &&
                    (tailHighWater > 0 ||
                        !expectedRevision ||
                        revisionSatisfied(expectedRevision))
                ) {
                    if (tailHighWater > afterLogId)
                        advanceLogCursor(tailHighWater, false);
                    return true;
                }
                lastError = new Error(
                    `Live glyph catch-up returned empty state for ${options.documentId}`
                );
                if (!expectedRevision) return false;
                continue;
            }
            // The answer's message history is not used: the room reads it after
            // it settled which rows to send, so it can name a write whose row
            // is not here. What arrived is in the rows' own revision stamps.
            const updatesToApply = collectContiguousTailUpdates(
                payloadsToApply.length ? payloadsToApply : [update]
            );
            const wasEmptyBefore =
                options.bridge.isEmptyGlyphDocument?.(options.documentId) ===
                true;
            let applied = updatesToApply.length
                ? applyCatchUpWithDeferredGeometryPoison(
                      options.bridge,
                      options.documentId,
                      updatesToApply.length === 1
                          ? updatesToApply[0]
                          : updatesToApply,
                      undefined
                  )
                : false;
            // Everything through the tail’s high-water log id is now in the
            // document; a retry or the next catch-up starts after it.
            if (applied && Number.isInteger(tailHighWater)) {
                advanceLogCursor(tailHighWater);
            }
            if (updatesToApply.some((part) => part.byteLength)) {
                // Main keeps these parts even when the revision is not there
                // yet or it had them already; its linked windows may not.
                // When resurrecting a previously-empty (tombstoned) shard,
                // relay full state instead of delta parts: linked windows may
                // have evicted the tombstoned shard via PM-153 (CT-133c).
                relayGlyphStateToLinkedWindows(
                    options.bridge,
                    options.documentId,
                    resident && !wasEmptyBefore
                        ? { deltaParts: updatesToApply }
                        : undefined
                );
            }
            // Through the room's tail, the document holds the expected
            // write even when a concurrent writer's stamp won (see above).
            if (
                applied &&
                !Number.isInteger(tailHighWater) &&
                !revisionSatisfied(expectedRevision)
            )
                applied = false;
            if (!applied) {
                lastError = new Error(
                    `Live glyph catch-up revision mismatch for ${options.documentId}`
                );
                continue;
            }
            refreshEditorAfterGlyphDocumentCatchUp(options.documentId);
            return true;
        } catch (error) {
            if (options.signal?.aborted) throw error;
            // A gap, a broken document or a drawing that breaks its
            // invariants comes back the same on every attempt.
            if (
                isTerminalDocumentError(error) ||
                (error instanceof CloudRoomHttpError &&
                    !isTransientRoomHttpAnswer(error)) ||
                (error instanceof Error &&
                    /Live glyph catch-up failed \(40[13]\)/.test(error.message))
            )
                throw error;
            lastError =
                error instanceof Error
                    ? error
                    : new Error(
                          `Live glyph catch-up failed for ${options.documentId}`
                      );
        }
    }
    if (isDeletedAndUnneeded()) return false;
    if (lastError) throw lastError;
    return false;
}

type PublishCloudDocumentUpdateOptions = {
    token: string;
    roomUrl: string;
    websiteBaseUrl: string;
    assetId: string;
    documentId: string;
    update: Uint8Array;
    collaborationMessage?: CollaborationMessageEnvelope | null;
    /**
     * This writer's name in the room, one per live session: the room keeps
     * its refusals and holds under it. Required; never derived.
     */
    clientId: string;
    /** The seq of an update sent as one transaction. */
    seq: number;
    /**
     * The seqs of an update sent in several parts, one increasing seq per
     * part, asked for once per update with the part count. The caller keeps
     * them, so a resend uses the same seqs. Required for a parted update.
     */
    partSeqs?: (count: number) => readonly number[];
    clientTransactionId?: string | null;
    /** True once `collaborationMessage` has already passed `fitEnvelopeForWire`. */
    envelopeFitted?: boolean;
    signal?: AbortSignal;
    fetchTimeoutMs?: number;
    /** Called once the whole update is durable, with the log rows it took. */
    onAck?: (ack: CloudPublishAck) => void;
};

export type CloudPublishAck = {
    lastLogId: number | null;
    partCount: number;
    /**
     * The log id of each part, in order. Other people’s rows can lie between
     * them. Missing: one unbroken run ending at `lastLogId`.
     */
    partLogIds?: Array<number | null>;
};

/**
 * The cursor after this window’s own acknowledged rows, or null when a row
 * between the cursor and them is somebody else’s and has to be fetched.
 */
export function cursorAfterOwnRows(
    cursor: number,
    ack: CloudPublishAck
): number | null {
    const last = ack.lastLogId;
    if (last === null) return cursor;
    const ownIds =
        ack.partLogIds ??
        Array.from(
            { length: ack.partCount },
            (_, index) => last - ack.partCount + 1 + index
        );
    let reached = cursor;
    for (const logId of ownIds) {
        if (logId === null) return null;
        if (logId <= reached) continue;
        if (logId !== reached + 1) return null;
        reached = logId;
    }
    return reached;
}

const CLOUD_GLYPH_PUBLISH_FETCH_TIMEOUT_MS = 30_000;

/** The writer name a publish carries; throws when it has none. */
function requireHttpClientId(options: { clientId?: unknown }): string {
    const clientId =
        typeof options.clientId === 'string' ? options.clientId.trim() : '';
    if (!clientId) {
        throw new TypeError(
            'A cloud HTTP publish needs the live session’s writer name (clientId).'
        );
    }
    return clientId;
}

/** The part seqs `options.partSeqs` gives for `count` parts, checked. */
function requirePartSeqs(
    options: PublishCloudDocumentUpdateOptions,
    count: number
): readonly number[] {
    if (typeof options.partSeqs !== 'function') {
        throw new TypeError(
            `A cloud HTTP update of ${options.documentId} in ${count} parts needs one seq per part.`
        );
    }
    const seqs = options.partSeqs(count);
    const valid =
        seqs.length === count &&
        seqs.every(
            (seq, index) =>
                Number.isSafeInteger(seq) &&
                seq > 0 &&
                (index === 0 || seq > seqs[index - 1])
        );
    if (!valid) {
        throw new TypeError(
            `The part seqs of a cloud HTTP update of ${options.documentId} must be ${count} increasing numbers, got ${JSON.stringify(seqs)}.`
        );
    }
    return seqs;
}

/** Acknowledged parts per large HTTP edit, so a retried publish resumes. */
const httpPartProgress = new Map<
    string,
    { nextIndex: number; partLogIds: Array<number | null> }
>();
const MAX_HTTP_PART_PROGRESS_ENTRIES = 200;
/** Delays before sending a part again while the room’s tail is full. */
export const HTTP_PART_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];

export function retryDelayWithRetryAfterMs(
    baseMs: number,
    error: unknown
): number {
    return Math.max(
        baseMs,
        error instanceof CloudRoomHttpError ? (error.retryAfterMs ?? 0) : 0
    );
}

export function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason ?? new Error('aborted'));
            return;
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason ?? new Error('aborted'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * POST one update to a glyph room over HTTP `/live`. An update too large for
 * one room transaction is sent as several, one after another (see
 * cloud-adapter-outbound-parts.ts); the result is true once the last part is
 * durable.
 */
/**
 * Plan outbound parts for a packet, throwing a terminal `CloudRefusalError`
 * (`update_too_large`) when an oversized update cannot be split into parts
 * that fit under the room's packet limit.
 */
export function planOutboundPartsOrThrow(
    documentId: string,
    packet: {
        update: Uint8Array;
        collaborationMessage?: CollaborationMessageEnvelope | null;
        clientTransactionId?: string | null;
        envelopeFitted?: boolean;
    }
): ReturnType<typeof planOutboundParts> & {} {
    const parts = planOutboundParts(packet);
    if (!parts) {
        throw new CloudRefusalError(documentId, {
            code: 'update_too_large',
            message: `Update (${packet.update.byteLength} bytes) exceeds the room packet limit and cannot be split into smaller parts`
        });
    }
    if (parts.length > 1) {
        // Leading-part envelopes are newly synthesized by `partEnvelope()` with
        // `part: { of, index, total }` and a `#part-N/M` suffix, which can push
        // a near-cap envelope over the wire budget. Fit each leading part once
        // here for both WS and HTTP paths; preserve CT-79 by skipping the final
        // part when the base envelope was already fitted.
        for (const part of parts) {
            if (!part.collaborationMessage) continue;
            const isLast = part.index === part.total - 1;
            if (isLast && packet.envelopeFitted) {
                part.envelopeFitted = true;
                continue;
            }
            part.collaborationMessage = fitEnvelopeForWire(
                part.collaborationMessage,
                { documentId }
            );
            part.envelopeFitted = true;
        }
    } else if (parts.length === 1 && packet.envelopeFitted)
        parts[0].envelopeFitted = true;
    return parts;
}

export async function publishCloudDocumentUpdate(
    options: PublishCloudDocumentUpdateOptions
): Promise<boolean> {
    if (
        !options.documentId ||
        options.documentId === FONT_CORE_DOCUMENT_ID ||
        options.documentId === FONT_DEPS_DOCUMENT_ID ||
        !options.update?.length
    )
        return false;
    requireHttpClientId(options);
    const clientTransactionId =
        options.clientTransactionId || allocateClientTransactionId('http');
    const parts = needsOutboundParts(options.update)
        ? planOutboundPartsOrThrow(options.documentId, {
              update: options.update,
              collaborationMessage: options.collaborationMessage,
              clientTransactionId,
              envelopeFitted: options.envelopeFitted
          })
        : null;
    if (!parts || parts.length <= 1)
        return publishCloudDocumentPart({ ...options, clientTransactionId });
    // One increasing seq per part, the same on every resend: the room
    // orders the parts against each other and holds a later part behind an
    // earlier one it has not committed.
    const seqs = requirePartSeqs(options, parts.length);
    const progressKey = `${options.assetId}\0${options.documentId}\0${clientTransactionId}`;
    const resumed = httpPartProgress.get(progressKey);
    const partLogIds: Array<number | null> =
        resumed?.partLogIds ?? parts.map(() => null);
    const noteProgress = (nextIndex: number): void => {
        if (httpPartProgress.size >= MAX_HTTP_PART_PROGRESS_ENTRIES) {
            const oldest = httpPartProgress.keys().next().value;
            if (oldest !== undefined) httpPartProgress.delete(oldest);
        }
        httpPartProgress.set(progressKey, { nextIndex, partLogIds });
    };
    let index = Math.min(resumed?.nextIndex ?? 0, parts.length - 1);
    let attempt = 0;
    while (index < parts.length) {
        const part = parts[index];
        try {
            const isFinalPart = index === parts.length - 1;
            const durable = await publishCloudDocumentPart({
                ...options,
                update: part.update,
                collaborationMessage: part.collaborationMessage ?? null,
                seq: seqs[index],
                clientTransactionId:
                    part.clientTransactionId || clientTransactionId,
                onAck: ({ lastLogId }) => {
                    partLogIds[index] = lastLogId;
                    if (isFinalPart)
                        options.onAck?.({
                            lastLogId,
                            partCount: parts.length,
                            partLogIds: [...partLogIds]
                        });
                }
            });
            if (!durable) return false;
        } catch (error) {
            const status = (error as { status?: number }).status;
            // A full tail clears once the room has compacted the parts
            // before this one; a busy validator answers again shortly.
            // A refusal (`clock_gap`, `prior_refused`, also a 409) is
            // terminal and never retried.
            const retryable =
                !(error instanceof CloudRefusalError) &&
                (error instanceof CloudRoomHttpError
                    ? isTransientRoomHttpAnswer(error)
                    : status === 409 || status === 503);
            if (!retryable) throw error;
            // A held part names the earlier part the room waits for: send
            // again from that one, with the same seqs.
            const refusedIndex =
                error instanceof CloudRoomHttpError && error.refusedSeq !== null
                    ? seqs.indexOf(error.refusedSeq)
                    : -1;
            if (refusedIndex >= 0 && refusedIndex < index) {
                index = refusedIndex;
                noteProgress(index);
            }
            if (attempt >= HTTP_PART_RETRY_DELAYS_MS.length) throw error;
            await waitForRetry(
                retryDelayWithRetryAfterMs(
                    HTTP_PART_RETRY_DELAYS_MS[attempt],
                    error
                ),
                options.signal
            );
            attempt += 1;
            continue;
        }
        attempt = 0;
        index += 1;
        if (index < parts.length) noteProgress(index);
    }
    httpPartProgress.delete(progressKey);
    return true;
}

async function publishCloudDocumentPart(
    options: PublishCloudDocumentUpdateOptions & { clientTransactionId: string }
): Promise<boolean> {
    const liveUrl = normalizeCloudShardLiveHttpUrl(
        options.roomUrl,
        options.websiteBaseUrl,
        options.assetId,
        options.documentId
    );
    const clientTransactionId = options.clientTransactionId;
    const body: Record<string, unknown> = {
        type: 'update',
        update: u8ToBase64(options.update),
        seq: options.seq,
        clientId: requireHttpClientId(options),
        clientTransactionId
    };
    if (options.collaborationMessage)
        body.collaborationMessages = [options.collaborationMessage];
    const sentPerfAt =
        typeof performance !== 'undefined' ? performance.now() : Date.now();
    recordCloudRoomOutboundBytes(options.update.byteLength);
    const response = await fetch(liveUrl, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${options.token}`,
            'Accept': 'application/json',
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(body),
        signal: abortSignalWithTimeout(
            options.signal,
            options.fetchTimeoutMs ?? CLOUD_GLYPH_PUBLISH_FETCH_TIMEOUT_MS
        )
    });
    throwIfRoomAuthError(
        response.status,
        'Live glyph publish',
        options.documentId
    );
    if (!response.ok) {
        throw await parseRoomHttpErrorResponse(response, {
            documentId: options.documentId,
            seq: options.seq,
            attachStatusToRefusal: true,
            promoteTerminalRefusal: true,
            message: formatRoomHttpErrorMessage(
                'Live glyph publish',
                options.documentId
            )
        });
    }
    const payload = (await response.json().catch(() => null)) as Record<
        string,
        unknown
    > | null;
    const acceptedRefusal = cloudRefusalFromBody(
        options.documentId,
        payload,
        options.seq
    );
    if (acceptedRefusal) throw acceptedRefusal;
    const durable = isExactDurableAck(
        payload
            ? {
                  type: 'ack',
                  ...payload
              }
            : null,
        {
            clientTransactionId,
            seq: options.seq
        }
    );
    if (durable) {
        const ackElapsedMs =
            (typeof performance !== 'undefined'
                ? performance.now()
                : Date.now()) - sentPerfAt;
        const msgDesc =
            options.collaborationMessage?.summary ||
            options.collaborationMessage?.label ||
            '';
        const ackLabel = msgDesc
            ? `http:${options.documentId} (${msgDesc})`
            : `http:${options.documentId}`;
        recordCloudRoomAckMs(ackElapsedMs, ackLabel);
    }
    if (durable && options.onAck) {
        const rawLastLogId = payload?.lastLogId;
        const lastLogId =
            typeof rawLastLogId === 'number' &&
            Number.isInteger(rawLastLogId) &&
            rawLastLogId > 0
                ? rawLastLogId
                : null;
        options.onAck({ lastLogId, partCount: 1 });
    }
    return durable;
}

/**
 * Maximum bytes per WebSocket message (Cloudflare Workers limit: 1 MB).
 * We target 750 KB per chunk to leave headroom for JSON framing.
 */
export const CLIENT_RECONNECT_CLOSE_CODE = 4000;
export const AUTHENTICATION_TIMEOUT_MS = 10000;
export const AUTHENTICATION_MAX_WAIT_MS = 30000;
export const OUTBOUND_ACK_TIMEOUT_MS = 10000;
export const OUTBOUND_ACK_MAX_WAIT_MS = 30000;
export const INITIAL_SYNC_TIMEOUT_MS = 10000;
export const INITIAL_SYNC_MAX_WAIT_MS = 30000;
export const TRANSFER_ACTIVITY_HOLD_MS = 450;

/** Safe WebSocket.OPEN check that works even in environments without global WebSocket. */
export function isWebSocketOpen(
    ws: WebSocket | null | undefined
): ws is WebSocket {
    if (!ws) return false;
    const openReadyState =
        typeof WebSocket !== 'undefined' && typeof WebSocket.OPEN === 'number'
            ? WebSocket.OPEN
            : 1;
    return ws.readyState === openReadyState;
}

export type CloudConnectionStatus =
    | 'disconnected'
    | 'connecting'
    | 'authenticating'
    | 'syncing'
    | 'connected'
    | 'error';

export type CloudTransferActivity = 'idle' | 'sending' | 'receiving';

export type CloudAdapterOptions = {
    assetId: string;
    websiteBaseUrl?: string;
    documentId?: string;
    onConnectionStatus?: (
        status: CloudConnectionStatus,
        detail?: string
    ) => void;
    onPendingSyncCountChange?: (count: number) => void;
    onTransferActivityChange?: (activity: CloudTransferActivity) => void;
    /** Session owns the one reconnect rebaseline after every live shard is fresh. */
    deferVisibleRebaseline?: boolean;
    wal?: CloudDurableWal;
    refreshCredentials?: (options?: {
        force?: boolean;
        staleToken?: string;
    }) => Promise<{ token: string; roomUrl: string }>;
    /**
     * The room refused an edit because this user may no longer write. The
     * owner of the shared outbox (the session) keeps every unsent edit in
     * the write-ahead log and stops sending.
     */
    onWriteAccessLost?: () => void;
    /** True while this window may not send edits (the session knows). */
    isReadOnly?: () => boolean;
    /**
     * True while this document's edits go out through the session's HTTP
     * outbox (it still has HTTP rows to send). The socket then leaves this
     * window's local edits to that outbox, so the room gets the document's
     * edits over one channel, in order, and never a later one first.
     */
    routesOutboundElsewhere?: () => boolean;
    /** Unsent edits were found and kept, not restored, while read-only. */
    onUnsentEditsKept?: (count: number) => void;
};

export type CloudConnectionHealth = {
    wsReadyState: number | null;
    lastInboundMessageAt: number;
    lastInboundAgeMs: number | null;
    livenessTimeoutCount: number;
    lastReconnectReason: string | null;
};

export type CloudAccessCloseEvent = {
    code: number;
    reason: string;
};

export type CloudAccessServerError = {
    message: string;
    code?: string;
};

export type CloudAdapterAccessSnapshot = {
    documentId: string;
    status: CloudConnectionStatus;
    statusDetail?: string;
    wsReadyState: number | null;
    lastClose: CloudAccessCloseEvent | null;
    lastServerError: CloudAccessServerError | null;
    accessRevoked: boolean;
    reconnectForbidden: boolean;
    roomToken?: string | null;
    roomUrl: string | null;
    role: CloudAssetRole | null;
};

export type CloudLiveUpdateMessage = {
    update: Uint8Array;
    collaborationMessages?: CollaborationMessageEnvelope[];
    logId?: number;
    /** Sender's client id, kept for protocol error reports. */
    clientId?: string;
    /** This window's own row: already in the document, only the cursor moves. */
    ownRow?: boolean;
};

type CloudVisibleRebaselineTargets = {
    editingFontRecompiled: boolean;
    textPreviewReshaped: boolean;
    canvasRefreshed: boolean;
    overviewRefreshed: boolean;
    fontInfoRefreshed: boolean;
};

function isUserFontSourceCompileError(error: unknown): boolean {
    const message =
        error instanceof Error ? error.message : String(error ?? '');
    return /FeatureParsing|Errors encountered during feature parsing|Subsetting failed|RetainGlyphs failed/i.test(
        message
    );
}

export async function runCloudVisibleReconnectRebaseline(): Promise<CloudVisibleRebaselineTargets> {
    const refreshed: CloudVisibleRebaselineTargets = {
        editingFontRecompiled: false,
        textPreviewReshaped: false,
        canvasRefreshed: false,
        overviewRefreshed: false,
        fontInfoRefreshed: false
    };
    if (typeof window.syncRustCacheAndRefreshCanvas === 'function') {
        await window.syncRustCacheAndRefreshCanvas(undefined, undefined, {
            allowSelectedDrawingFallback: true
        });
        refreshed.canvasRefreshed = true;
    }
    if (typeof window.fontManager?.recompileEditingFont === 'function') {
        try {
            await window.fontManager.recompileEditingFont();
            refreshed.editingFontRecompiled = true;
        } catch (error) {
            // A user-authored font-source compile error (e.g. invalid OpenType
            // FEA syntax already latched & displayed by FontManager) is not a
            // cloud transport/sync failure: keep refreshing Overview & FontInfo
            // and let the reconnect barrier settle cleanly instead of wedging
            // the session in `syncing` / `needs-visible-rebaseline` backoff.
            if (!isUserFontSourceCompileError(error)) {
                throw error;
            }
        }
    }
    const textRunEditor = window.glyphCanvas?.textRunEditor as
        | {
              shapeText?: (skipRender?: boolean) => void;
          }
        | undefined;
    if (typeof textRunEditor?.shapeText === 'function') {
        textRunEditor.shapeText();
        refreshed.textPreviewReshaped = true;
    }
    const glyphOverview = window.glyphOverviewInstance as
        | {
              renderGlyphOutlines?: (
                  location?: Record<string, number>,
                  options?: {
                      force?: boolean;
                      invalidateSharedOutlines?: boolean;
                  }
              ) => Promise<void>;
              syncActiveGlyphFocus?: () => void;
              currentLocation?: Record<string, number>;
          }
        | null
        | undefined;
    if (typeof glyphOverview?.renderGlyphOutlines === 'function') {
        await glyphOverview.renderGlyphOutlines(
            glyphOverview.currentLocation ?? {},
            { invalidateSharedOutlines: true }
        );
        glyphOverview.syncActiveGlyphFocus?.();
        refreshed.overviewRefreshed = true;
    }
    if (
        typeof window.fontInfoManager?.refreshVisibleContentForExternalSync ===
        'function'
    ) {
        window.fontInfoManager.refreshVisibleContentForExternalSync();
        refreshed.fontInfoRefreshed = true;
    }
    return refreshed;
}

function dedupeCollaborationMessages(
    envelopes: CollaborationMessageEnvelope[]
): CollaborationMessageEnvelope[] {
    const seenEnvelopeKeys = new Set<string>();
    const deduped: CollaborationMessageEnvelope[] = [];
    for (const envelope of envelopes) {
        const envelopeKey = collaborationMessageKey(envelope);
        if (seenEnvelopeKeys.has(envelopeKey)) continue;
        seenEnvelopeKeys.add(envelopeKey);
        deduped.push(envelope);
    }
    return deduped;
}

export function importCollaborationMessageHistory(
    bridge: PatchSyncEngine,
    collaborationMessageHistory?: CollaborationMessageEnvelope[],
    pendingCollaborationMessages: CollaborationMessageEnvelope[] = []
): void {
    const envelopes = dedupeCollaborationMessages([
        ...(collaborationMessageHistory ?? []),
        ...pendingCollaborationMessages
    ]);
    if (!envelopes.length) return;
    // The room’s history lists every author’s edits. It goes to the History
    // view as collaborator items only: undo is author-only, and this
    // window’s own edits are already in its change log.
    bridge.mergeImportedCollaborationMessages(
        envelopes.map((message) =>
            collaborationEnvelopeToLogItem(message, {
                direction: 'remote',
                fallbackWindowRoleLabel:
                    window.windowRole?.getRoleLabel?.() ?? 'main'
            })
        )
    );
}

// ── DO round-trip & room traffic efficiency metrics ──────────────────────────

const CLOUD_ROOM_METRICS_MAX_SAMPLES = 2000;

export interface CloudRoomMetricsSummary {
    ackCount: number;
    ackAvgMs: number;
    ackP95Ms: number;
    ackPeakMs: number;
    ackPeakLabel: string;
    ackSamples: number[];
    editCount: number;
    bytesMedian: number;
    bytesPeak: number;
}

interface CloudRoomAckSample {
    ms: number;
    label: string;
}

const cloudRoomAckRing: CloudRoomAckSample[] = [];
let cloudRoomAckWriteIdx = 0;
let cloudRoomMetricsContextLabel = '';
const cloudRoomBytesRing: number[] = [];
let cloudRoomBytesWriteIdx = 0;

export function setCloudRoomMetricsLabel(label: string | null): void {
    cloudRoomMetricsContextLabel =
        typeof label === 'string' ? label.trim() : '';
}

export function recordCloudRoomAckMs(ms: number, label?: string): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    const detail = typeof label === 'string' ? label.trim() : '';
    const fullLabel = cloudRoomMetricsContextLabel
        ? detail
            ? `${cloudRoomMetricsContextLabel} | ${detail}`
            : cloudRoomMetricsContextLabel
        : detail;
    const sample: CloudRoomAckSample = { ms, label: fullLabel };
    if (cloudRoomAckRing.length < CLOUD_ROOM_METRICS_MAX_SAMPLES) {
        cloudRoomAckRing.push(sample);
    } else {
        cloudRoomAckRing[
            cloudRoomAckWriteIdx % CLOUD_ROOM_METRICS_MAX_SAMPLES
        ] = sample;
    }
    cloudRoomAckWriteIdx += 1;
}

export function recordCloudRoomOutboundBytes(byteLength: number): void {
    if (!Number.isFinite(byteLength) || byteLength < 0) return;
    if (cloudRoomBytesRing.length < CLOUD_ROOM_METRICS_MAX_SAMPLES) {
        cloudRoomBytesRing.push(byteLength);
    } else {
        cloudRoomBytesRing[
            cloudRoomBytesWriteIdx % CLOUD_ROOM_METRICS_MAX_SAMPLES
        ] = byteLength;
    }
    cloudRoomBytesWriteIdx += 1;
}

export function resetCloudRoomMetrics(): void {
    cloudRoomAckRing.length = 0;
    cloudRoomAckWriteIdx = 0;
    cloudRoomMetricsContextLabel = '';
    cloudRoomBytesRing.length = 0;
    cloudRoomBytesWriteIdx = 0;
}

export function readCloudRoomMetrics(): CloudRoomMetricsSummary {
    const ackCount = cloudRoomAckRing.length;
    let ackSum = 0;
    let ackPeakMs = 0;
    let ackPeakLabel = '';
    const ackSamples: number[] = new Array(ackCount);
    for (let i = 0; i < ackCount; i += 1) {
        const sample = cloudRoomAckRing[i];
        ackSamples[i] = sample.ms;
        ackSum += sample.ms;
        if (sample.ms > ackPeakMs) {
            ackPeakMs = sample.ms;
            ackPeakLabel = sample.label;
        }
    }
    const ackAvgMs = ackCount > 0 ? ackSum / ackCount : 0;
    let ackP95Ms = 0;
    if (ackCount > 0) {
        const sortedAcks = [...ackSamples].sort((a, b) => a - b);
        const p95Idx = Math.min(ackCount - 1, Math.ceil(0.95 * ackCount) - 1);
        ackP95Ms = sortedAcks[p95Idx];
    }

    const editCount = cloudRoomBytesRing.length;
    let bytesMedian = 0;
    let bytesPeak = 0;
    if (editCount > 0) {
        const sorted = [...cloudRoomBytesRing].sort((a, b) => a - b);
        const mid = Math.floor(editCount / 2);
        bytesMedian =
            editCount % 2 === 1
                ? sorted[mid]
                : (sorted[mid - 1] + sorted[mid]) / 2;
        bytesPeak = sorted[editCount - 1];
    }

    return {
        ackCount,
        ackAvgMs,
        ackP95Ms,
        ackPeakMs,
        ackPeakLabel,
        ackSamples,
        editCount,
        bytesMedian,
        bytesPeak
    };
}

if (typeof window !== 'undefined') {
    (
        window as Window & {
            __counterpunchCloudMetrics?: {
                resetCloudRoomMetrics: typeof resetCloudRoomMetrics;
                readCloudRoomMetrics: typeof readCloudRoomMetrics;
                setCloudRoomMetricsLabel: typeof setCloudRoomMetricsLabel;
            };
        }
    ).__counterpunchCloudMetrics = {
        resetCloudRoomMetrics,
        readCloudRoomMetrics,
        setCloudRoomMetricsLabel
    };
}

// ── Binary ↔ base64 helpers ──────────────────────────────────────────────────

export { u8ToBase64, base64ToU8 };
