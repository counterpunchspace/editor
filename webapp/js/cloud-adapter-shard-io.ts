import type { EncodedShard } from './filesystem-plugins/cloud-document-set';
import { FONT_CORE_DOCUMENT_ID } from './filesystem-plugins/cloud-document-set';
import {
    mapPool,
    HYDRATE_SHARD_CONCURRENCY,
    SEED_SHARD_CONCURRENCY
} from './filesystem-plugins/cloud-bounded-io';
import {
    assertHydrateBatchBudget,
    FULL_PACK_ESTIMATED_BYTES_PER_GLYPH,
    HYDRATE_BATCH_MAX_BYTES,
    HYDRATE_BATCH_MAX_REQUESTS,
    SPARSE_ESTIMATED_BYTES_PER_GLYPH
} from './filesystem-plugins/cloud-shard-limits';
import {
    createPackParser,
    encodePackBody,
    encodePackShardFrame,
    PACK_FRAME_TYPE,
    SEED_PACK_MAX_SHARDS,
    partitionPackItems,
    seedPackByteBudget,
    spreadPackItems,
    type PackFrame
} from './filesystem-plugins/cloud-shard-pack';
import { throwIfAborted, yieldToUi } from './yield-to-ui';
import {
    fetchCloudShardStateBytes,
    normalizeCloudShardHttpUrl,
    normalizeCloudShardPackUrl
} from './cloud-adapter-bootstrap';
import {
    cloudRefusalFromBody,
    CloudRefusalError,
    CloudRoomHttpError,
    emitShardIoProgress,
    getCloudRequestHeaders,
    isRetryablePackTransportError,
    isTransientRoomHttpAnswer,
    parseRoomHttpErrorResponse,
    readRoomErrorBodyWithRaw,
    retryDelayWithRetryAfterMs,
    TRANSIENT_ROOM_HTTP_CODES,
    shardIoConcurrency,
    shardIoTotals,
    sha256Digest,
    isPackUnsupportedStatus,
    abortSignalWithTimeout,
    HYDRATE_PACK_FETCH_TIMEOUT_MS,
    shouldRetryHydrateTransport,
    waitForRetry,
    type CloudShardIoOptions,
    type CloudShardIoProgress,
    type CloudSeededShardAttestation,
    type CloudSeedDocumentSetResult
} from './cloud-adapter-support';
import { Logger } from './logger';

const console = new Logger('CloudAdapterShardIo');

type PackChannel = 'pack seed failed' | 'pack hydrate failed';

function logCloudPackFailure(
    channel: PackChannel,
    detail: Record<string, unknown>
): void {
    globalThis.console.log(`[CloudAdapter] ${channel}`, detail);
}

async function throwPackHttpError(
    response: Response,
    channel: PackChannel,
    prefix: string
): Promise<never> {
    const { body, rawText } = await readRoomErrorBodyWithRaw(response);
    const clipped = rawText.slice(0, 500);
    const message = clipped
        ? `${prefix}: ${response.status} ${clipped}`
        : `${prefix}: ${response.status}`;
    logCloudPackFailure(channel, {
        phase: 'http',
        status: response.status,
        message
    });
    throw await parseRoomHttpErrorResponse(response, {
        documentId: 'pack',
        message,
        body,
        rawText
    });
}

type PackStreamError = {
    message: string;
    receipt: Record<string, unknown>;
    shardId: string;
};

function parsePackErrorFrame(
    frame: PackFrame,
    channel: PackChannel,
    defaultMessage: string
): PackStreamError {
    const receipt = frame.receipt || {};
    const message =
        typeof receipt.error === 'string' ? receipt.error : defaultMessage;
    const shardId = String(receipt.shardId || frame.shardId || '');
    logCloudPackFailure(channel, {
        phase: typeof receipt.phase === 'string' ? receipt.phase : 'pack',
        status: receipt.status,
        code: receipt.code,
        shardId,
        message,
        debug: receipt.debug
    });
    return { message, receipt, shardId };
}

function errorFromPackErrorFrame(
    packError: PackStreamError,
    options?: { fallbackStatus?: number; requireTransientCode?: boolean }
): Error {
    const refusal = cloudRefusalFromBody(
        packError.shardId || 'pack',
        packError.receipt,
        undefined
    );
    if (refusal) return refusal;
    if (
        typeof packError.receipt.status === 'number' ||
        typeof packError.receipt.code === 'string' ||
        typeof packError.receipt.retryable === 'boolean'
    ) {
        const code =
            typeof packError.receipt.code === 'string'
                ? packError.receipt.code
                : undefined;
        const retryable =
            typeof packError.receipt.retryable === 'boolean'
                ? packError.receipt.retryable
                : options?.requireTransientCode &&
                    code &&
                    !TRANSIENT_ROOM_HTTP_CODES.has(code)
                  ? false
                  : undefined;
        return new CloudRoomHttpError(packError.message, {
            status:
                typeof packError.receipt.status === 'number'
                    ? packError.receipt.status
                    : (options?.fallbackStatus ?? 500),
            code: packError.receipt.code,
            retryable
        });
    }
    return new Error(packError.message);
}

function parseSeedAttestation(
    shardId: string,
    receipt: {
        checkpointObjectKey?: unknown;
        checkpointSha256?: unknown;
        snapshotSha256?: unknown;
        checkpointByteLength?: unknown;
        snapshotBytes?: unknown;
        checkpointLogId?: unknown;
        checkpointAt?: unknown;
    }
): CloudSeededShardAttestation | null {
    const sha256 = receipt.checkpointSha256 || receipt.snapshotSha256;
    const byteLength = receipt.checkpointByteLength || receipt.snapshotBytes;
    if (
        typeof receipt.checkpointObjectKey !== 'string' ||
        typeof sha256 !== 'string' ||
        typeof byteLength !== 'number'
    )
        return null;
    return {
        shardId,
        checkpointObjectKey: receipt.checkpointObjectKey,
        checkpointSha256: sha256,
        checkpointByteLength: byteLength,
        checkpointLogId:
            typeof receipt.checkpointLogId === 'number'
                ? receipt.checkpointLogId
                : 0,
        checkpointAt:
            typeof receipt.checkpointAt === 'number'
                ? receipt.checkpointAt
                : undefined
    };
}

const LARGE_SHARD_BYTES = 1024 * 1024;
const CLIENT_PACK_CONCURRENCY = 3;
const CLIENT_PACK_HYDRATE_CONCURRENCY = 6;
const CLIENT_PACK_INFLIGHT_BYTES = 48 * 1024 * 1024;
const SEED_PACK_FETCH_TIMEOUT_MS = HYDRATE_PACK_FETCH_TIMEOUT_MS;
const PACK_PROGRESS_YIELD_BUDGET_MS = 16;
let lastPackProgressYieldAtMs = 0;

async function readPackResponseStream(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal | undefined,
    onFrame: (frame: PackFrame) => void | Promise<void>
): Promise<void> {
    const parser = createPackParser();
    const reader = body.getReader();
    try {
        while (true) {
            throwIfAborted(signal);
            const { done, value } = await reader.read();
            if (value) {
                for (const frame of parser.push(value)) await onFrame(frame);
            }
            if (done) break;
        }
        parser.finish();
    } catch (streamError) {
        await reader.cancel?.(streamError)?.catch?.(() => undefined);
        throw streamError;
    } finally {
        reader.releaseLock();
    }
}

async function recordPackShardProgress(
    shardId: string,
    bytes: number,
    countedShards: Set<string>,
    cursor: CloudShardIoProgress,
    options: CloudShardIoOptions | undefined
): Promise<void> {
    if (!countedShards.has(shardId)) {
        countedShards.add(shardId);
        cursor.completed += 1;
        cursor.bytesCompleted += bytes;
    }
    throwIfAborted(options?.signal);
    await options?.onProgress?.({
        ...cursor,
        shardId
    });
    const now =
        typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (lastPackProgressYieldAtMs === 0) {
        lastPackProgressYieldAtMs = now;
    } else if (
        now - lastPackProgressYieldAtMs >
        PACK_PROGRESS_YIELD_BUDGET_MS
    ) {
        await yieldToUi();
        lastPackProgressYieldAtMs =
            typeof performance !== 'undefined' ? performance.now() : Date.now();
    }
    throwIfAborted(options?.signal);
}

async function advancePerShardProgress(
    cursor: CloudShardIoProgress,
    shardId: string,
    bytes: number,
    options: CloudShardIoOptions | undefined
): Promise<void> {
    cursor.completed += 1;
    cursor.bytesCompleted += bytes;
    await emitShardIoProgress(options, { ...cursor, shardId });
}

async function runShardBatches<T, State, BatchResult>(
    host: CloudAdapterShardIoHost,
    batches: T[][],
    byteLengthOf: (batch: T[]) => number,
    options:
        | (CloudShardIoOptions & {
              maxSlots?: number;
              onBatchReady?: (
                  result: BatchResult,
                  batch: T[],
                  index: number
              ) => void;
          })
        | undefined,
    initPackState: (batch: T[]) => State,
    runPack: (
        batch: T[],
        state: State,
        maxAttempts: number
    ) => Promise<BatchResult>,
    runPerShard: (batch: T[]) => Promise<BatchResult>
): Promise<BatchResult[]> {
    if (options?.transport !== 'per-shard') {
        const packStates = new WeakMap<T[], State>();
        return host._runPackSlots(
            batches,
            byteLengthOf,
            async (batch, isSlotRetry) => {
                throwIfAborted(options?.signal);
                let state = packStates.get(batch);
                if (!state) {
                    state = initPackState(batch);
                    packStates.set(batch, state);
                }
                return runPack(batch, state, isSlotRetry ? 1 : 4);
            },
            {
                signal: options?.signal,
                ...(options?.maxSlots !== undefined
                    ? { maxSlots: options.maxSlots }
                    : {}),
                ...(options?.onBatchReady
                    ? { onBatchReady: options.onBatchReady }
                    : {})
            }
        );
    }
    const results: BatchResult[] = [];
    for (let index = 0; index < batches.length; index += 1) {
        const batch = batches[index];
        throwIfAborted(options?.signal);
        const batchResult = await runPerShard(batch);
        options?.onBatchReady?.(batchResult, batch, index);
        results.push(batchResult);
    }
    return results;
}

type SeedRowResult = {
    coreCheckpointLogId: number | null;
    attestation: CloudSeededShardAttestation | null;
};

type SeedPackSharedState = {
    countedShards: Set<string>;
    encodedFramesById: Map<string, Uint8Array>;
    remaining: EncodedShard[];
    allRows: SeedRowResult[];
};

async function fetchPackResponseStream(
    url: string,
    init: RequestInit,
    channel: PackChannel,
    prefix: string,
    logUnsupported = false
): Promise<{ response: Response; body: ReadableStream<Uint8Array> }> {
    const response = await fetch(url, init);
    if (isPackUnsupportedStatus(response.status)) {
        if (logUnsupported) {
            logCloudPackFailure(channel, {
                phase: 'http',
                status: response.status,
                message: 'pack unsupported'
            });
        }
        throw new Error('pack unsupported');
    }
    if (!response.ok) await throwPackHttpError(response, channel, prefix);
    if (!response.body)
        throw new Error(`${prefix}: ${response.status} empty body`);
    return { response, body: response.body };
}

async function runPackAttempts<R>(options: {
    attempts: number;
    channel: PackChannel;
    baseDelayMs: number;
    signal?: AbortSignal;
    isRetryable: (error: unknown, attempt: number, attempts: number) => boolean;
    work: (attempt: number) => Promise<R>;
}): Promise<R> {
    let lastError: unknown = null;
    const attempts = Math.max(1, options.attempts);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
            return await options.work(attempt);
        } catch (error) {
            lastError = error;
            const message =
                error instanceof Error ? error.message : String(error);
            const retryable = options.isRetryable(error, attempt, attempts);
            logCloudPackFailure(options.channel, {
                phase: 'transport',
                attempt,
                retryable,
                message
            });
            if (!retryable) throw error;
            await waitForRetry(
                retryDelayWithRetryAfterMs(
                    options.baseDelayMs * 2 ** attempt,
                    error
                ),
                options.signal
            );
        }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function assertAndInitShardIoCursor<T>(
    batches: T[][],
    byteLengthOf: (batch: T[]) => number,
    totalCount: number,
    totalBytes: number,
    options: CloudShardIoOptions | undefined
): Promise<CloudShardIoProgress> {
    for (const batch of batches) {
        assertHydrateBatchBudget({
            requestCount: batch.length,
            byteLength: byteLengthOf(batch),
            maxRequests: options?.maxRequests,
            maxBytes: options?.maxBytes
        });
    }
    const cursor = shardIoTotals(options, totalCount, totalBytes);
    await emitShardIoProgress(options, {
        completed: cursor.completed,
        total: cursor.total,
        bytesCompleted: cursor.bytesCompleted,
        bytesTotal: cursor.bytesTotal
    });
    return cursor;
}

function collectPackSeedFrame(
    frame: PackFrame,
    rows: SeedRowResult[],
    onError: (error: PackStreamError) => void
): void {
    if (frame.type === PACK_FRAME_TYPE.ERROR) {
        onError(
            parsePackErrorFrame(
                frame,
                'pack seed failed',
                'shard pack seed failed'
            )
        );
        return;
    }
    if (frame.type !== PACK_FRAME_TYPE.RECEIPT || !frame.receipt) return;
    const receipt = frame.receipt;
    const shardId = String(receipt.shardId || frame.shardId || '');
    const attestation = parseSeedAttestation(shardId, receipt);
    rows.push({
        coreCheckpointLogId:
            attestation && shardId === FONT_CORE_DOCUMENT_ID
                ? attestation.checkpointLogId
                : null,
        attestation
    });
}

type ShardIoSeedArgs = [
    token: string,
    roomUrl: string,
    shards: EncodedShard[],
    glyphCount: number,
    options: CloudShardIoOptions | undefined,
    cursor: CloudShardIoProgress,
    sharedState?: SeedPackSharedState,
    maxAttempts?: number,
    saveGrantPromise?: Promise<void>
];

type ShardIoHydrateArgs = [
    token: string,
    roomUrl: string,
    documentIds: string[],
    options: CloudShardIoOptions | undefined,
    cursor: CloudShardIoProgress
];

export interface SaveGrantInFlight {
    glyphCount: number;
    promise: Promise<void>;
    controller: AbortController | null;
    activeCallers: number;
}

/**
 * A room document’s state as one load returned it. The two belong together:
 * a later load of the same document has its own log id, so never take the
 * bytes of one and the log id of another (CT-92).
 */
export interface HydratedShard {
    bytes: Uint8Array;
    /**
     * `bytes` hold every row of the room’s log through this id; null when
     * the room named none. Becomes the document’s catch-up cursor once the
     * bytes are applied.
     */
    logId: number | null;
}

export function hydratedShard(
    bytes: Uint8Array,
    logId: number | null | undefined
): HydratedShard {
    const valid =
        typeof logId === 'number' && Number.isSafeInteger(logId) && logId > 0;
    return { bytes, logId: valid ? logId : null };
}

export interface CloudAdapterShardIoHost {
    _assetId: string;
    _websiteBaseUrl: string;
    _saveGrant: unknown;
    _saveGrantGlyphCount?: number;
    _saveGrantInFlight?: SaveGrantInFlight | null;
    _noteTransferActivity(activity: 'sending' | 'receiving'): void;
    _ensureSaveGrant(glyphCount: number, signal?: AbortSignal): Promise<void>;
    _runPackSlots<T, R>(
        batches: T[][],
        byteLengthOf: (batch: T[]) => number,
        run: (batch: T[], isSlotRetry?: boolean) => Promise<R>,
        options?: {
            signal?: AbortSignal;
            maxSlots?: number;
            onBatchReady?: (result: R, batch: T[], index: number) => void;
        }
    ): Promise<R[]>;
    _seedPack(...args: ShardIoSeedArgs): Promise<SeedRowResult[]>;
    _seedOneShard(
        token: string,
        roomUrl: string,
        shard: EncodedShard,
        glyphCount: number,
        options: CloudShardIoOptions | undefined,
        cursor: CloudShardIoProgress
    ): Promise<SeedRowResult>;
    _hydratePack(
        ...args: [
            ...ShardIoHydrateArgs,
            countedShards?: Set<string>,
            maxAttempts?: number,
            accumulated?: Map<string, HydratedShard>,
            missingShards?: Set<string>,
            streamChunk?: {
                emittedShards: Set<string>;
                onChunk: (chunk: Map<string, HydratedShard>) => void;
            }
        ]
    ): Promise<Map<string, HydratedShard>>;
    _hydratePackOnce(
        ...args: [
            ...ShardIoHydrateArgs,
            countedShards?: Set<string>,
            accumulated?: Map<string, HydratedShard>,
            missingShards?: Set<string>,
            streamChunk?: {
                emittedShards: Set<string>;
                onChunk: (chunk: Map<string, HydratedShard>) => void;
            }
        ]
    ): Promise<Map<string, HydratedShard>>;
    _hydratePerShard(
        ...args: ShardIoHydrateArgs
    ): Promise<Map<string, HydratedShard>>;
}

const SAVE_GRANT_EXPIRY_MARGIN_MS = 5_000;

function isSaveGrantFresh(grant: unknown, now = Date.now()): boolean {
    if (!grant || typeof grant !== 'object' || Array.isArray(grant)) {
        return false;
    }
    const record = grant as Record<string, unknown>;
    const expiresAt =
        typeof record.expiresAt === 'number'
            ? record.expiresAt
            : typeof record.exp === 'number'
              ? record.exp
              : null;
    if (
        expiresAt !== null &&
        (!Number.isFinite(expiresAt) ||
            expiresAt <= now + SAVE_GRANT_EXPIRY_MARGIN_MS)
    ) {
        return false;
    }
    return true;
}

function createAbortError(signal: AbortSignal): Error {
    if (signal.reason instanceof Error) {
        return signal.reason;
    }
    return new DOMException('The operation was aborted.', 'AbortError');
}

function awaitSaveGrantInFlight(
    host: CloudAdapterShardIoHost,
    inFlight: SaveGrantInFlight,
    signal?: AbortSignal
): Promise<void> {
    throwIfAborted(signal);
    inFlight.activeCallers += 1;
    let released = false;
    const release = (abortedByCaller: boolean) => {
        if (released) return;
        released = true;
        inFlight.activeCallers = Math.max(0, inFlight.activeCallers - 1);
        if (abortedByCaller && inFlight.activeCallers === 0) {
            if (host._saveGrantInFlight === inFlight) {
                host._saveGrantInFlight = null;
            }
            try {
                inFlight.controller?.abort();
            } catch {
                // Ignore abort errors
            }
        }
    };

    if (!signal) {
        return inFlight.promise.finally(() => release(false));
    }

    return new Promise<void>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            release(true);
            reject(createAbortError(signal));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        inFlight.promise.then(
            () => {
                if (settled) return;
                settled = true;
                signal.removeEventListener('abort', onAbort);
                release(false);
                if (signal.aborted) {
                    reject(createAbortError(signal));
                    return;
                }
                resolve();
            },
            (error) => {
                if (settled) return;
                settled = true;
                signal.removeEventListener('abort', onAbort);
                release(false);
                reject(error);
            }
        );
    });
}

export const cloudAdapterShardIoMethods = {
    setSaveGrant(
        this: CloudAdapterShardIoHost,
        grant: unknown,
        glyphCount?: number
    ): void {
        this._saveGrant = grant;
        this._saveGrantGlyphCount = glyphCount;
    },
    async _ensureSaveGrant(
        this: CloudAdapterShardIoHost,
        glyphCount: number,
        signal?: AbortSignal
    ): Promise<void> {
        if (this._saveGrant && !isSaveGrantFresh(this._saveGrant)) {
            this._saveGrant = null;
            this._saveGrantGlyphCount = undefined;
        }
        if (
            (this._saveGrant &&
                isSaveGrantFresh(this._saveGrant) &&
                (this._saveGrantGlyphCount === undefined ||
                    this._saveGrantGlyphCount >= glyphCount)) ||
            !this._assetId ||
            !this._websiteBaseUrl
        ) {
            return;
        }
        throwIfAborted(signal);
        const existingInFlight = this._saveGrantInFlight;
        if (
            existingInFlight &&
            existingInFlight.glyphCount >= glyphCount &&
            !existingInFlight.controller?.signal.aborted
        ) {
            await awaitSaveGrantInFlight(this, existingInFlight, signal);
            return;
        }
        const internalController =
            typeof AbortController !== 'undefined'
                ? new AbortController()
                : null;
        const inFlight: SaveGrantInFlight = {
            glyphCount,
            promise: Promise.resolve(),
            controller: internalController,
            activeCallers: 0
        };
        this._saveGrantInFlight = inFlight;
        const inFlightPromise = (async () => {
            try {
                const response = await fetch(
                    `${this._websiteBaseUrl}/api/cloud/assets/${encodeURIComponent(this._assetId)}/seed-grant`,
                    {
                        method: 'POST',
                        credentials: 'include',
                        cache: 'no-store',
                        headers: getCloudRequestHeaders({
                            'Content-Type': 'application/json'
                        }),
                        body: JSON.stringify({ glyphCount }),
                        signal: abortSignalWithTimeout(
                            internalController?.signal,
                            15_000
                        )
                    }
                );
                if (!response.ok) return;
                const data = (await response.json()) as {
                    grant?: unknown;
                } | null;
                if (data?.grant) {
                    this._saveGrant = data.grant;
                    this._saveGrantGlyphCount = glyphCount;
                }
            } catch {
                /* The room still accepts a per-pack authorize grant; each
                   caller's own AbortSignal rejects independently. */
            } finally {
                if (this._saveGrantInFlight === inFlight) {
                    this._saveGrantInFlight = null;
                }
            }
        })();
        inFlight.promise = inFlightPromise;
        await awaitSaveGrantInFlight(this, inFlight, signal);
    },
    async _runPackSlots<T, R>(
        batches: T[][],
        byteLengthOf: (batch: T[]) => number,
        run: (batch: T[], isSlotRetry?: boolean) => Promise<R>,
        options?: {
            signal?: AbortSignal;
            maxSlots?: number;
            onBatchReady?: (result: R, batch: T[], index: number) => void;
        }
    ): Promise<R[]> {
        let slots = options?.maxSlots ?? CLIENT_PACK_CONCURRENCY;
        let inFlight = 0;
        let inFlightBytes = 0;
        let cursor = 0;
        let firstFatalError: Error | null = null;
        const retried = new WeakSet<T[]>();
        const retryQueue: Array<{ batch: T[]; index: number }> = [];
        const results: Array<R | Error> = new Array(batches.length);
        const exclusive = (batch: T[]) =>
            byteLengthOf(batch) >= LARGE_SHARD_BYTES && batch.length === 1;
        await new Promise<void>((resolve, reject) => {
            const signal = options?.signal;
            let settled = false;
            const cleanup = () => {
                signal?.removeEventListener('abort', onAbort);
            };
            const finishResolve = () => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve();
            };
            const finishReject = (error: unknown) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(error);
            };
            const onAbort = () => {
                finishReject(signal?.reason || new Error('aborted'));
            };
            if (signal?.aborted) {
                onAbort();
                return;
            }
            signal?.addEventListener('abort', onAbort, { once: true });
            const launch = () => {
                if (settled) return;
                if (signal?.aborted) {
                    onAbort();
                    return;
                }
                if (
                    ((cursor >= batches.length && retryQueue.length === 0) ||
                        firstFatalError) &&
                    inFlight === 0
                ) {
                    if (firstFatalError) finishReject(firstFatalError);
                    else finishResolve();
                    return;
                }
                while (
                    (retryQueue.length > 0 || cursor < batches.length) &&
                    inFlight < slots &&
                    !firstFatalError
                ) {
                    const fromRetry = retryQueue.length > 0;
                    const batch = fromRetry
                        ? retryQueue[0].batch
                        : batches[cursor];
                    const index = fromRetry ? retryQueue[0].index : cursor;
                    const bytes = byteLengthOf(batch);
                    const alone = exclusive(batch);
                    if (alone && inFlight > 0) break;
                    if (
                        !alone &&
                        inFlight > 0 &&
                        inFlightBytes + bytes > CLIENT_PACK_INFLIGHT_BYTES
                    )
                        break;
                    if (fromRetry) retryQueue.shift();
                    else cursor += 1;
                    inFlight += 1;
                    inFlightBytes += bytes;
                    console.log('pack in flight', {
                        bytes,
                        inFlight,
                        inFlightBytes,
                        slots
                    });
                    Promise.resolve()
                        .then(() => run(batch, fromRetry))
                        .then((value) => {
                            results[index] = value;
                            options?.onBatchReady?.(value, batch, index);
                        })
                        .catch((error) => {
                            const message =
                                error instanceof Error
                                    ? error.message
                                    : String(error);
                            const retryable = isRetryablePackTransportError(
                                error,
                                {
                                    callerAborted: signal?.aborted === true,
                                    slotReductionOnly: true
                                }
                            );
                            if (
                                retryable &&
                                !retried.has(batch) &&
                                !signal?.aborted &&
                                !firstFatalError
                            ) {
                                slots = Math.max(1, Math.floor(slots / 2));
                                globalThis.console.log(
                                    '[CloudAdapter] pack slots reduced',
                                    { slots }
                                );
                                retried.add(batch);
                                retryQueue.push({ batch, index });
                                return;
                            }
                            const err =
                                error instanceof Error
                                    ? error
                                    : new Error(message);
                            results[index] = err;
                            if (!firstFatalError) firstFatalError = err;
                        })
                        .finally(() => {
                            inFlight -= 1;
                            inFlightBytes -= bytes;
                            launch();
                        });
                    if (alone) break;
                }
            };
            launch();
        });
        const failure = results.find((result) => result instanceof Error);
        if (failure) throw failure;
        return results as R[];
    },
    async seedDocumentSet(
        this: CloudAdapterShardIoHost,
        token: string,
        roomUrl: string,
        shards: EncodedShard[],
        glyphCount: number,
        options?: CloudShardIoOptions
    ): Promise<CloudSeedDocumentSetResult> {
        const seedStartedAt = performance.now();
        // Overlap `/seed-grant` fetch (when not already cached from an inline
        // `POST /api/cloud/assets` grant) with pack partitioning and SHA-256
        // frame assembly so grant RTT is hidden behind CPU work.
        const saveGrantPromise = this._ensureSaveGrant(
            glyphCount,
            options?.signal
        );
        saveGrantPromise.catch(() => undefined);
        const batches = spreadPackItems(
            shards,
            (shard) => shard.bytes.byteLength,
            Math.min(
                options?.maxRequests ?? HYDRATE_BATCH_MAX_REQUESTS,
                SEED_PACK_MAX_SHARDS
            ),
            seedPackByteBudget(options?.maxBytes ?? HYDRATE_BATCH_MAX_BYTES),
            CLIENT_PACK_CONCURRENCY
        );
        const batchBytes = (batch: EncodedShard[]) =>
            batch.reduce((sum, shard) => sum + shard.bytes.byteLength, 0);
        const bytesTotal = batchBytes(shards);
        console.log('seed start', {
            packs: batches.length,
            shards: shards.length,
            bytes: bytesTotal,
            lanes: CLIENT_PACK_CONCURRENCY
        });
        const cursor = await assertAndInitShardIoCursor(
            batches,
            batchBytes,
            shards.length,
            bytesTotal,
            options
        );
        const rows = (
            await runShardBatches(
                this,
                batches,
                batchBytes,
                options,
                (batch): SeedPackSharedState => ({
                    countedShards: new Set<string>(),
                    encodedFramesById: new Map<string, Uint8Array>(),
                    remaining: batch.slice(),
                    allRows: []
                }),
                (batch, state, maxAttempts) =>
                    this._seedPack(
                        token,
                        roomUrl,
                        batch,
                        glyphCount,
                        options,
                        cursor,
                        state,
                        maxAttempts,
                        saveGrantPromise
                    ),
                (batch) =>
                    mapPool(
                        batch,
                        shardIoConcurrency(options, SEED_SHARD_CONCURRENCY),
                        (shard) =>
                            this._seedOneShard(
                                token,
                                roomUrl,
                                shard,
                                glyphCount,
                                options,
                                cursor
                            )
                    )
            )
        ).flat();
        let coreCheckpointLogId: number | null = null;
        const attestations: CloudSeededShardAttestation[] = [];
        for (const row of rows) {
            if (row.coreCheckpointLogId !== null)
                coreCheckpointLogId = row.coreCheckpointLogId;
            if (row.attestation) attestations.push(row.attestation);
        }
        console.log('seed done', {
            packs: batches.length,
            shards: shards.length,
            attested: attestations.length,
            bytes: bytesTotal,
            totalMs: Math.round(performance.now() - seedStartedAt)
        });
        return { coreCheckpointLogId, attestations };
    },
    async _seedPack(
        this: CloudAdapterShardIoHost,
        token: string,
        roomUrl: string,
        shards: EncodedShard[],
        glyphCount: number,
        options: CloudShardIoOptions | undefined,
        cursor: CloudShardIoProgress,
        sharedState?: SeedPackSharedState,
        maxAttempts = 4,
        saveGrantPromise?: Promise<void>
    ): Promise<SeedRowResult[]> {
        const bytesById = new Map(
            shards.map((shard) => [shard.documentId, shard.bytes.byteLength])
        );
        // Track only this pack's own landed shard ids so retries never clobber
        // concurrent packs' increments on the shared `cursor`.
        const state = sharedState ?? {
            countedShards: new Set<string>(),
            encodedFramesById: new Map<string, Uint8Array>(),
            remaining: shards.slice(),
            allRows: []
        };
        const { countedShards, encodedFramesById, allRows } = state;
        const makeIdempotencyKey = () =>
            globalThis.crypto?.randomUUID?.() ||
            `seed-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        let idempotencyKey = makeIdempotencyKey();
        let idempotencyRemainingCount = state.remaining.length;
        return runPackAttempts({
            attempts: maxAttempts,
            channel: 'pack seed failed',
            baseDelayMs: 800,
            signal: options?.signal,
            isRetryable: (error, attempt, attempts) =>
                isRetryablePackTransportError(error, {
                    callerAborted: options?.signal?.aborted === true,
                    attempt,
                    maxAttempts: attempts - 1,
                    maxTimeoutAttempts: attempts - 1
                }),
            work: async () => {
                throwIfAborted(options?.signal);
                if (state.remaining.length !== idempotencyRemainingCount) {
                    idempotencyKey = makeIdempotencyKey();
                    idempotencyRemainingCount = state.remaining.length;
                }
                this._noteTransferActivity('sending');
                const remainingFrames: Uint8Array[] = [];
                const assemblyStartedAt = performance.now();
                const HASH_CHUNK_SIZE = 256;
                for (
                    let chunkStart = 0;
                    chunkStart < state.remaining.length;
                    chunkStart += HASH_CHUNK_SIZE
                ) {
                    throwIfAborted(options?.signal);
                    const chunk = state.remaining.slice(
                        chunkStart,
                        chunkStart + HASH_CHUNK_SIZE
                    );
                    const chunkFrames = await Promise.all(
                        chunk.map(async (shard) => {
                            let frame = encodedFramesById.get(shard.documentId);
                            if (!frame) {
                                frame = encodePackShardFrame(
                                    shard.documentId,
                                    shard.bytes,
                                    await sha256Digest(shard.bytes)
                                );
                                encodedFramesById.set(shard.documentId, frame);
                            }
                            return frame;
                        })
                    );
                    throwIfAborted(options?.signal);
                    remainingFrames.push(...chunkFrames);
                    if (chunkStart + HASH_CHUNK_SIZE < state.remaining.length)
                        await yieldToUi();
                }
                const remainingBody = encodePackBody(remainingFrames);
                const assemblyMs = Math.round(
                    performance.now() - assemblyStartedAt
                );
                if (saveGrantPromise) {
                    await saveGrantPromise;
                    throwIfAborted(options?.signal);
                }
                const saveGrantHeader = isSaveGrantFresh(this._saveGrant)
                    ? JSON.stringify(this._saveGrant)
                    : null;
                const httpStartedAt = performance.now();
                const { response, body } = await fetchPackResponseStream(
                    normalizeCloudShardPackUrl(
                        roomUrl,
                        this._websiteBaseUrl,
                        this._assetId
                    ),
                    {
                        method: 'POST',
                        headers: {
                            'Authorization': `Bearer ${token}`,
                            'Content-Type': 'application/octet-stream',
                            'X-Glyph-Count': String(glyphCount),
                            'X-Collab-Idempotency-Key': idempotencyKey,
                            ...(saveGrantHeader
                                ? {
                                      'X-Collab-Save-Grant': saveGrantHeader
                                  }
                                : {})
                        },
                        body: remainingBody as unknown as BodyInit,
                        signal: abortSignalWithTimeout(
                            options?.signal,
                            SEED_PACK_FETCH_TIMEOUT_MS
                        )
                    },
                    'pack seed failed',
                    'shard pack seed failed',
                    true
                );
                console.log('seed pack response', {
                    shards: state.remaining.length,
                    bytes: remainingBody.byteLength,
                    assemblyMs,
                    httpWaitMs: Math.round(performance.now() - httpStartedAt),
                    status: response.status
                });
                const rows: SeedRowResult[] = [];
                const commitLandedSeedRows = () => {
                    if (!rows.length) return;
                    const existingIds = new Set(
                        allRows
                            .map((row) => row.attestation?.shardId)
                            .filter((shardId): shardId is string => !!shardId)
                    );
                    for (const row of rows) {
                        const shardId = row.attestation?.shardId;
                        if (shardId && existingIds.has(shardId)) continue;
                        if (shardId) {
                            existingIds.add(shardId);
                            encodedFramesById.delete(shardId);
                        }
                        allRows.push(row);
                    }
                    rows.length = 0;
                    state.remaining = state.remaining.filter(
                        (shard) => !existingIds.has(shard.documentId)
                    );
                };
                let packError: PackStreamError | null = null;
                try {
                    await readPackResponseStream(
                        body,
                        options?.signal,
                        async (frame) => {
                            const before = rows.length;
                            collectPackSeedFrame(frame, rows, (error) => {
                                packError = error;
                            });
                            if (rows.length > before) {
                                const row = rows[rows.length - 1];
                                if (row?.attestation) {
                                    await options?.onShardLanded?.(
                                        row.attestation
                                    );
                                    await recordPackShardProgress(
                                        row.attestation.shardId,
                                        bytesById.get(
                                            row.attestation.shardId
                                        ) ||
                                            row.attestation
                                                .checkpointByteLength ||
                                            0,
                                        countedShards,
                                        cursor,
                                        options
                                    );
                                }
                            }
                        }
                    );
                } finally {
                    // Preserve already-landed shards across mid-stream errors
                    // so retries only re-send unlanded shards.
                    commitLandedSeedRows();
                }
                if (packError) {
                    throw errorFromPackErrorFrame(packError, {
                        fallbackStatus: response.status,
                        requireTransientCode: true
                    });
                }
                if (!state.remaining.length) {
                    encodedFramesById.clear();
                    console.log('seed pack done', {
                        shards: shards.length,
                        attested: allRows.filter((row) => row.attestation)
                            .length,
                        assemblyMs,
                        totalMs: Math.round(performance.now() - httpStartedAt)
                    });
                    return allRows;
                }
                throw new Error('shard pack seed incomplete');
            }
        });
    },
    async _seedOneShard(
        this: CloudAdapterShardIoHost,
        token: string,
        roomUrl: string,
        shard: EncodedShard,
        glyphCount: number,
        options: CloudShardIoOptions | undefined,
        cursor: CloudShardIoProgress
    ): Promise<SeedRowResult> {
        throwIfAborted(options?.signal);
        const httpUrl = normalizeCloudShardHttpUrl(
            roomUrl,
            this._websiteBaseUrl,
            this._assetId,
            shard.documentId
        );
        this._noteTransferActivity('sending');
        let response: Response | null = null;
        let lastError: unknown = null;
        // Initial seeding is idempotent: a successful first attempt makes
        // a retry return 409. Retrying transient browser/workerd transport
        // failures and transient HTTP responses (5xx/429/408) prevents a
        // single dropped glyph upload from abandoning the entire Save As.
        for (let attempt = 0; attempt < 3; attempt += 1) {
            throwIfAborted(options?.signal);
            try {
                const candidate = await fetch(httpUrl, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${token}`,
                        'Content-Type': 'application/octet-stream',
                        'X-Glyph-Count': String(glyphCount)
                    },
                    body: shard.bytes as unknown as BodyInit,
                    signal: abortSignalWithTimeout(options?.signal, 15_000)
                });
                if (
                    !candidate.ok &&
                    candidate.status !== 409 &&
                    candidate.status !== 401 &&
                    candidate.status !== 403
                ) {
                    throw await parseRoomHttpErrorResponse(candidate, {
                        documentId: shard.documentId,
                        message: (status, errorBody) =>
                            `shard seed failed (${shard.documentId}): ${status}${typeof errorBody?.code === 'string' ? ` ${errorBody.code}` : ''}`
                    });
                }
                response = candidate;
                break;
            } catch (error) {
                lastError = error;
                throwIfAborted(options?.signal);
                if (
                    error instanceof CloudRefusalError ||
                    (error instanceof CloudRoomHttpError &&
                        (!isTransientRoomHttpAnswer(error) || attempt >= 2))
                )
                    throw error;
                if (attempt < 2) {
                    await waitForRetry(
                        retryDelayWithRetryAfterMs(100 * (attempt + 1), error),
                        options?.signal
                    );
                }
            }
        }
        if (!response) {
            const detail =
                lastError instanceof Error
                    ? lastError.message
                    : String(lastError ?? 'unknown transport error');
            throw new Error(
                `shard seed request failed (${shard.documentId}): ${detail}`
            );
        }
        if (!response.ok) {
            const { body: errorJson, rawText } =
                await readRoomErrorBodyWithRaw(response);
            if (
                response.status === 409 &&
                errorJson?.code === 'seed_digest_conflict'
            ) {
                throw new Error(
                    `shard seed digest conflict (${shard.documentId})`
                );
            }
            throw new Error(
                `shard seed failed (${shard.documentId}): ${response.status} ${rawText.slice(0, 160)}`
            );
        }
        let result: {
            checkpointLogId?: unknown;
            checkpointObjectKey?: unknown;
            snapshotSha256?: unknown;
            snapshotBytes?: unknown;
            checkpointAt?: unknown;
        };
        try {
            result = (await response.json()) as typeof result;
        } catch {
            return { coreCheckpointLogId: null, attestation: null };
        }
        const coreCheckpointLogId =
            typeof result.checkpointLogId === 'number' &&
            shard.documentId === FONT_CORE_DOCUMENT_ID
                ? result.checkpointLogId
                : null;
        const attestation = parseSeedAttestation(shard.documentId, result);
        if (attestation) {
            await options?.onShardLanded?.(attestation);
            await advancePerShardProgress(
                cursor,
                attestation.shardId,
                shard.bytes.byteLength,
                options
            );
        }
        return { coreCheckpointLogId, attestation };
    },
    /**
     * Load the states of these documents. A document the room doesn’t have
     * is left out.
     */
    async hydrateDocumentSet(
        this: CloudAdapterShardIoHost,
        token: string,
        roomUrl: string,
        documentIds: string[],
        options?: CloudShardIoOptions & {
            onBatchReady?: (
                batchResult: Map<string, HydratedShard>,
                batchIds: string[],
                index: number
            ) => void;
        }
    ): Promise<Map<string, HydratedShard>> {
        const maxItems = Math.min(
            options?.maxRequests ?? HYDRATE_BATCH_MAX_REQUESTS,
            SEED_PACK_MAX_SHARDS
        );
        const maxBytes = options?.maxBytes ?? HYDRATE_BATCH_MAX_BYTES;
        const hydrateConcurrency = Math.min(
            CLIENT_PACK_HYDRATE_CONCURRENCY,
            Math.max(1, options?.concurrency ?? CLIENT_PACK_HYDRATE_CONCURRENCY)
        );
        const streamPackChunks =
            Boolean(options?.onBatchReady) &&
            options?.transport !== 'per-shard';
        const estimatedBytesPerShard = streamPackChunks
            ? FULL_PACK_ESTIMATED_BYTES_PER_GLYPH
            : SPARSE_ESTIMATED_BYTES_PER_GLYPH;
        const batches =
            documentIds.length >= hydrateConcurrency * 2
                ? spreadPackItems(
                      documentIds,
                      () => estimatedBytesPerShard,
                      maxItems,
                      maxBytes,
                      hydrateConcurrency
                  )
                : partitionPackItems(
                      documentIds,
                      () => estimatedBytesPerShard,
                      maxItems,
                      maxBytes
                  );
        const batchBytes = (batch: string[]) =>
            batch.length * estimatedBytesPerShard;
        const cursor = await assertAndInitShardIoCursor(
            batches,
            batchBytes,
            documentIds.length,
            0,
            options
        );
        const batchResults = await runShardBatches(
            this,
            batches,
            batchBytes,
            streamPackChunks
                ? {
                      ...options,
                      maxSlots: hydrateConcurrency,
                      onBatchReady: undefined
                  }
                : { ...options, maxSlots: hydrateConcurrency },
            () => ({
                accumulated: new Map<string, HydratedShard>(),
                countedShards: new Set<string>(),
                missingShards: new Set<string>(),
                emittedShards: new Set<string>()
            }),
            (batch, state, maxAttempts) =>
                this._hydratePack(
                    token,
                    roomUrl,
                    batch,
                    options,
                    cursor,
                    state.countedShards,
                    maxAttempts,
                    state.accumulated,
                    state.missingShards,
                    streamPackChunks && options?.onBatchReady
                        ? {
                              emittedShards: state.emittedShards,
                              onChunk: (chunk) =>
                                  options.onBatchReady!(
                                      chunk,
                                      batch,
                                      batches.indexOf(batch)
                                  )
                          }
                        : undefined
                ),
            (batch) =>
                this._hydratePerShard(token, roomUrl, batch, options, cursor)
        );
        const result = new Map<string, HydratedShard>();
        for (const batchResult of batchResults) {
            for (const [documentId, shard] of batchResult)
                result.set(documentId, shard);
        }
        return result;
    },
    async _hydratePack(
        this: CloudAdapterShardIoHost,
        token: string,
        roomUrl: string,
        documentIds: string[],
        options: CloudShardIoOptions | undefined,
        cursor: CloudShardIoProgress,
        countedShards: Set<string> = new Set<string>(),
        maxAttempts = 4,
        accumulated: Map<string, HydratedShard> = new Map<
            string,
            HydratedShard
        >(),
        missingShards: Set<string> = new Set<string>(),
        streamChunk?: {
            emittedShards: Set<string>;
            onChunk: (chunk: Map<string, HydratedShard>) => void;
        }
    ): Promise<Map<string, HydratedShard>> {
        return runPackAttempts({
            attempts: maxAttempts,
            channel: 'pack hydrate failed',
            baseDelayMs: 100,
            signal: options?.signal,
            isRetryable: (error, attempt, attempts) =>
                attempt < attempts - 1 &&
                shouldRetryHydrateTransport(
                    error,
                    options?.signal?.aborted === true,
                    attempt
                ),
            work: async () => {
                const unreceived = documentIds.filter(
                    (documentId) =>
                        !accumulated.has(documentId) &&
                        !missingShards.has(documentId)
                );
                // If every shard was already received on a prior attempt that
                // errored mid-stream before `done`, re-request the batch so
                // trailing RECEIPT/END framing is not missed.
                const toRequest = unreceived.length ? unreceived : documentIds;
                const batchResult = await this._hydratePackOnce(
                    token,
                    roomUrl,
                    toRequest,
                    options,
                    cursor,
                    countedShards,
                    accumulated,
                    missingShards,
                    streamChunk
                );
                if (batchResult && batchResult !== accumulated) {
                    for (const [documentId, shard] of batchResult)
                        accumulated.set(documentId, shard);
                }
                return accumulated;
            }
        });
    },
    async _hydratePackOnce(
        this: CloudAdapterShardIoHost,
        token: string,
        roomUrl: string,
        documentIds: string[],
        options: CloudShardIoOptions | undefined,
        cursor: CloudShardIoProgress,
        countedShards: Set<string> = new Set<string>(),
        accumulated?: Map<string, HydratedShard>,
        missingShards?: Set<string>,
        streamChunk?: {
            emittedShards: Set<string>;
            onChunk: (chunk: Map<string, HydratedShard>) => void;
        }
    ): Promise<Map<string, HydratedShard>> {
        this._noteTransferActivity('receiving');
        const { body } = await fetchPackResponseStream(
            normalizeCloudShardPackUrl(
                roomUrl,
                this._websiteBaseUrl,
                this._assetId
            ),
            {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ ids: documentIds }),
                signal: abortSignalWithTimeout(
                    options?.signal,
                    HYDRATE_PACK_FETCH_TIMEOUT_MS
                )
            },
            'pack hydrate failed',
            'shard pack hydrate failed'
        );
        const result = new Map<string, HydratedShard>();
        // Shard bytes no receipt or clean stream end has confirmed yet.
        const received = new Map<string, Uint8Array>();
        // Shards the room left out to stay within its subrequest budget.
        const deferred: string[] = [];
        // Log ids named by shard receipts, by shard.
        const receiptLogIds = new Map<string, number | null>();
        const committedShards = new Set<string>();
        let packError: PackStreamError | null = null;
        let streamCompleted = false;
        const HYDRATE_STREAM_CHUNK_SIZE = 64;
        let pendingStreamChunk = streamChunk
            ? new Map<string, HydratedShard>()
            : null;
        const flushStreamChunk = (): void => {
            if (
                !streamChunk ||
                !pendingStreamChunk ||
                pendingStreamChunk.size === 0
            ) {
                return;
            }
            const chunk = pendingStreamChunk;
            pendingStreamChunk = new Map<string, HydratedShard>();
            for (const shardId of chunk.keys()) {
                streamChunk.emittedShards.add(shardId);
            }
            streamChunk.onChunk(chunk);
        };
        const commitConfirmedShard = (
            shardId: string,
            bytes: Uint8Array,
            throughLogId: number | null
        ): void => {
            if (committedShards.has(shardId)) return;
            committedShards.add(shardId);
            // Confirmed by an attempt that broke before END and emitted since:
            // the first copy stands, with the log id that belongs to it (CT-92).
            if (accumulated?.has(shardId)) return;
            const shard = hydratedShard(bytes, throughLogId);
            result.set(shardId, shard);
            accumulated?.set(shardId, shard);
            if (
                streamChunk &&
                pendingStreamChunk &&
                !streamChunk.emittedShards.has(shardId) &&
                !pendingStreamChunk.has(shardId)
            ) {
                pendingStreamChunk.set(shardId, shard);
                if (pendingStreamChunk.size >= HYDRATE_STREAM_CHUNK_SIZE) {
                    flushStreamChunk();
                }
            }
        };
        try {
            await readPackResponseStream(
                body,
                options?.signal,
                async (frame) => {
                    if (frame.type === PACK_FRAME_TYPE.ERROR) {
                        packError = parsePackErrorFrame(
                            frame,
                            'pack hydrate failed',
                            'shard pack hydrate failed'
                        );
                    } else if (frame.type === PACK_FRAME_TYPE.DEFERRED) {
                        const ids = frame.receipt?.shardIds;
                        if (Array.isArray(ids)) {
                            for (const id of ids) {
                                if (typeof id === 'string') deferred.push(id);
                            }
                        }
                    } else if (frame.type === PACK_FRAME_TYPE.RECEIPT) {
                        // A shard's receipt may name the log id its
                        // state holds every row through. Only commit a shard
                        // to accumulated/streaming once its receipt arrives (CT-94).
                        const receipt = frame.receipt || {};
                        const shardId =
                            typeof receipt.shardId === 'string'
                                ? receipt.shardId
                                : frame.shardId;
                        if (shardId) {
                            const throughLogId =
                                typeof receipt.throughLogId === 'number' &&
                                Number.isSafeInteger(receipt.throughLogId)
                                    ? receipt.throughLogId
                                    : null;
                            receiptLogIds.set(shardId, throughLogId);
                            const bufferedBytes = received.get(shardId);
                            if (bufferedBytes?.byteLength) {
                                commitConfirmedShard(
                                    shardId,
                                    bufferedBytes,
                                    throughLogId
                                );
                            }
                        }
                    } else if (frame.type === PACK_FRAME_TYPE.SHARD) {
                        const byteLength = frame.missing
                            ? 0
                            : frame.payload.byteLength;
                        if (byteLength > 0) {
                            received.set(frame.shardId, frame.payload);
                            if (receiptLogIds.has(frame.shardId)) {
                                commitConfirmedShard(
                                    frame.shardId,
                                    frame.payload,
                                    receiptLogIds.get(frame.shardId) ?? null
                                );
                            }
                        } else {
                            missingShards?.add(frame.shardId);
                        }
                        await recordPackShardProgress(
                            frame.shardId,
                            byteLength,
                            countedShards,
                            cursor,
                            options
                        );
                    }
                }
            );
            streamCompleted = true;
            // Clean stream end confirms any non-receipted legacy frames (CT-94).
            for (const [documentId, bytes] of received) {
                if (!committedShards.has(documentId)) {
                    commitConfirmedShard(
                        documentId,
                        bytes,
                        receiptLogIds.get(documentId) ?? null
                    );
                }
            }
        } finally {
            // Flush any receipt-confirmed shards buffered in pendingStreamChunk
            // so retries never re-request them without emitting them, while
            // unreceipted shards from an interrupted stream are never emitted (CT-94).
            if (!options?.signal?.aborted) {
                flushStreamChunk();
            }
        }
        if (packError) throw errorFromPackErrorFrame(packError);
        if (deferred.length) {
            if (deferred.length >= documentIds.length)
                throw new Error('shard pack hydrate made no progress');
            const rest = await this._hydratePack(
                token,
                roomUrl,
                deferred,
                options,
                cursor,
                countedShards,
                4,
                accumulated,
                missingShards,
                streamChunk
            );
            if (!accumulated) {
                for (const [documentId, shard] of rest)
                    result.set(documentId, shard);
            }
        }
        return accumulated ?? result;
    },
    async _hydratePerShard(
        this: CloudAdapterShardIoHost,
        token: string,
        roomUrl: string,
        documentIds: string[],
        options: CloudShardIoOptions | undefined,
        cursor: CloudShardIoProgress
    ): Promise<Map<string, HydratedShard>> {
        const result = new Map<string, HydratedShard>();
        const rows = await mapPool(
            documentIds,
            shardIoConcurrency(options, HYDRATE_SHARD_CONCURRENCY),
            async (documentId) => {
                throwIfAborted(options?.signal);
                const httpUrl = normalizeCloudShardHttpUrl(
                    roomUrl,
                    this._websiteBaseUrl,
                    this._assetId,
                    documentId
                );
                this._noteTransferActivity('receiving');
                const fetched = await fetchCloudShardStateBytes({
                    url: httpUrl,
                    token,
                    documentId,
                    signal: options?.signal,
                    errorPrefix: `shard hydrate failed (${documentId})`
                });
                if (!fetched.found) {
                    await advancePerShardProgress(
                        cursor,
                        documentId,
                        0,
                        options
                    );
                    return { documentId, shard: null };
                }
                const { bytes, logId } = fetched;
                await advancePerShardProgress(
                    cursor,
                    documentId,
                    bytes.byteLength,
                    options
                );
                return { documentId, shard: hydratedShard(bytes, logId) };
            }
        );
        for (const row of rows) {
            if (row.shard) result.set(row.documentId, row.shard);
        }
        return result;
    }
};
