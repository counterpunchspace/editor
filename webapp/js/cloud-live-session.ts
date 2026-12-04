import { isCollabTraceOn, recordCollabTrace } from './collab-trace';
import { subscribeDocumentLoaded } from './cloud-adapter-held-deltas';
import {
    applyUnsentRowsInOrder,
    documentInstanceOf
} from './cloud-adapter-wal-restore';
/**
 * Live cloud session: one WebSocket per Durable Object shard.
 *
 * Always connects `font-core` and `font-deps`. The only glyph WebSocket is
 * the active editor glyph. Dependent glyph shards publish over HTTP POST
 * and peers pull them with GET `/live` after font-core revision signals.
 */
import { isLayoutDocumentId } from './filesystem-plugins/cloud-room-layout';
import {
    fetchCloudDocumentStateWithLogId,
    normalizeCloudShardHttpUrl
} from './cloud-adapter-bootstrap';
import {
    EnvelopeTooLargeError,
    fitEnvelopeForWire
} from './cloud-envelope-budget';
import {
    CloudAdapter,
    catchUpCloudDocument,
    CLOUD_GLYPH_CATCH_UP_CONCURRENCY,
    CLOUD_GLYPH_PUBLISH_CONCURRENCY,
    isForbiddenCloudCredentialError,
    isSignedOutCloudCredentialError,
    subscriptionLapsedCredentialDetail,
    publishCloudDocumentUpdate,
    runCloudVisibleReconnectRebaseline,
    type CloudAdapterAccessSnapshot,
    type CloudConnectionStatus,
    type CloudTransferActivity,
    normalizeCloudShardWebSocketUrl,
    cloudReconnectDelayMs,
    unsentEditsKeptMessage
} from './cloud-adapter';
import {
    CloudDurableWal,
    CloudWalPersistError,
    walUpdateByteLength,
    walUpdateBytes,
    type CloudWalHealth,
    type CloudWalRecord
} from './cloud-durable-wal';
import {
    FONT_CORE_DOCUMENT_ID,
    FONT_DEPS_DOCUMENT_ID,
    glyphDocumentId
} from './filesystem-plugins/cloud-document-set';
import type { PatchSyncEngine } from './patch-sync-engine';
import {
    collaborationMessageKey,
    type CollaborationMessageEnvelope
} from './collaboration-message';
import { Logger } from './logger';
import { pushCollabIntegrityEvent } from './cloud-collab-integrity-debug';
import { mapPool } from './filesystem-plugins/cloud-bounded-io';
import {
    abortSignalWithTimeout,
    canReuseRoomToken,
    CLOUD_ASSET_DELETED_MESSAGE,
    CloudRefusalError,
    CloudRoomHttpError,
    isDeletedCloudCredentialError,
    collectStaleResidentGlyphIds,
    createMicrotaskRevisionLookup,
    extractRoleFromRoomToken,
    isTerminalDocumentError,
    isTransientRoomHttpAnswer,
    OUTBOUND_ACK_TIMEOUT_MS,
    rememberLoadedDocumentLogCursor,
    roomTokenExpiresAt,
    type CloudAssetRole
} from './cloud-adapter-support';
export { roomTokenExpiresAt };
import {
    CloudReadOnlyError,
    MissingEnvelopeError
} from './cloud-adapter-outbox';

const console = new Logger('CloudLiveSession');

/** `_erroredDocuments` key of the kept-edits notice. */
const WRITE_ACCESS_ERROR_KEY = 'write-access';

/** One edit in a glyph's HTTP outbox. */
export type HttpOutboxPacket = {
    clientTransactionId: string;
    update: Uint8Array;
    collaborationMessage: CollaborationMessageEnvelope;
    /**
     * Its seq, taken when it is first sent (null before), so a packet sent
     * in parts gets increasing seqs below every later packet's. A resend
     * uses the same seq.
     */
    seq: number | null;
    /** The seqs of its parts when it is sent in several, kept for resends. */
    partSeqs: number[] | null;
    walRecord: CloudWalRecord | null;
    /** Its WAL row exists (on disk, or kept in memory while storage recovers). */
    written: boolean;
    /** True once `collaborationMessage` has already passed `fitEnvelopeForWire`. */
    envelopeFitted?: boolean;
};

/** Explicit lifecycle phase of one glyph's HTTP outbox. */
export type HttpOutboxPhase =
    | {
          kind: 'idle';
          attempts: number;
          refreshed: boolean;
          lastRefreshedToken: string | null;
      }
    | {
          kind: 'sending';
          attempts: number;
          refreshed: boolean;
          lastRefreshedToken: string | null;
      }
    | {
          kind: 'retry-waiting';
          attempts: number;
          refreshed: boolean;
          lastRefreshedToken: string | null;
          timer: ReturnType<typeof setTimeout>;
      }
    | {
          kind: 'halted';
          error: Error;
          attempts: number;
          refreshed: boolean;
          lastRefreshedToken: string | null;
      };

/** The ordered HTTP outbox of one glyph without a socket. */
export type HttpDocumentOutbox = {
    packets: HttpOutboxPacket[];
    phase: HttpOutboxPhase;
    /** Compatibility projections over `phase` for existing tests & probes. */
    sending: boolean;
    halted: Error | null;
    attempts: number;
    refreshed: boolean;
    lastRefreshedToken: string | null;
    retryTimer: ReturnType<typeof setTimeout> | null;
};

function createHttpDocumentOutbox(): HttpDocumentOutbox {
    let phase: HttpOutboxPhase = {
        kind: 'idle',
        attempts: 0,
        refreshed: false,
        lastRefreshedToken: null
    };
    return {
        packets: [],
        get phase(): HttpOutboxPhase {
            return phase;
        },
        set phase(next: HttpOutboxPhase) {
            phase = next;
        },
        get sending(): boolean {
            return phase.kind === 'sending';
        },
        set sending(value: boolean) {
            if (value) {
                if (phase.kind !== 'sending' && phase.kind !== 'halted') {
                    if (phase.kind === 'retry-waiting') {
                        clearTimeout(phase.timer);
                    }
                    phase = {
                        kind: 'sending',
                        attempts: phase.attempts,
                        refreshed: phase.refreshed,
                        lastRefreshedToken: phase.lastRefreshedToken
                    };
                }
            } else if (phase.kind === 'sending') {
                phase = {
                    kind: 'idle',
                    attempts: phase.attempts,
                    refreshed: phase.refreshed,
                    lastRefreshedToken: phase.lastRefreshedToken
                };
            }
        },
        get halted(): Error | null {
            return phase.kind === 'halted' ? phase.error : null;
        },
        set halted(error: Error | null) {
            if (error) {
                if (phase.kind === 'retry-waiting') {
                    clearTimeout(phase.timer);
                }
                phase = {
                    kind: 'halted',
                    error,
                    attempts: phase.attempts,
                    refreshed: phase.refreshed,
                    lastRefreshedToken: phase.lastRefreshedToken
                };
            } else if (phase.kind === 'halted') {
                phase = {
                    kind: 'idle',
                    attempts: phase.attempts,
                    refreshed: phase.refreshed,
                    lastRefreshedToken: phase.lastRefreshedToken
                };
            }
        },
        get attempts(): number {
            return phase.attempts;
        },
        set attempts(value: number) {
            phase.attempts = value;
        },
        get refreshed(): boolean {
            return phase.refreshed;
        },
        set refreshed(value: boolean) {
            phase.refreshed = value;
        },
        get lastRefreshedToken(): string | null {
            return phase.lastRefreshedToken;
        },
        set lastRefreshedToken(value: string | null) {
            phase.lastRefreshedToken = value;
        },
        get retryTimer(): ReturnType<typeof setTimeout> | null {
            return phase.kind === 'retry-waiting' ? phase.timer : null;
        },
        set retryTimer(timer: ReturnType<typeof setTimeout> | null) {
            if (timer === null) {
                if (phase.kind === 'retry-waiting') {
                    phase = {
                        kind: 'idle',
                        attempts: phase.attempts,
                        refreshed: phase.refreshed,
                        lastRefreshedToken: phase.lastRefreshedToken
                    };
                }
                return;
            }
            if (phase.kind === 'halted') {
                clearTimeout(timer);
                return;
            }
            if (phase.kind === 'retry-waiting' && phase.timer !== timer) {
                clearTimeout(phase.timer);
            }
            phase = {
                kind: 'retry-waiting',
                attempts: phase.attempts,
                refreshed: phase.refreshed,
                lastRefreshedToken: phase.lastRefreshedToken,
                timer
            };
        }
    };
}

/**
 * Explicit session-level lifecycle state for `CloudLiveSession`.
 * Makes invalid combinations (such as resuming after `access-revoked` or
 * mutating write-access state after `disconnected`) unrepresentable.
 */
export type SessionLifecycleState =
    | {
          kind: 'active';
          writeAccess: 'writable' | 'losing-write-access' | 'read-only';
          writeAccessLostHandling?: Promise<void>;
      }
    | {
          kind: 'signed-out';
          retryAttempts: number;
          retryTimer: ReturnType<typeof setTimeout> | null;
          retryExhausted?: boolean;
      }
    | {
          kind: 'resuming-sign-in';
          promise: Promise<void>;
          roleBeforeResume: CloudAssetRole | null;
          retryAttempts: number;
      }
    | { kind: 'access-revoked'; detail: string }
    | { kind: 'disconnected' };

/**
 * Explicit ready-barrier lifecycle state for `CloudLiveSession`.
 * Replaces loose barrier promise, retry counts, and timer fields so a
 * reconnect arriving during an in-flight barrier schedules an immediate rerun
 * instead of coalescing onto the stale pass.
 */
export type ReadyBarrierState =
    | { kind: 'idle' }
    | {
          kind: 'running';
          generation: number;
          promise: Promise<void>;
          rerunRequested: boolean;
          priorRetry?: { mode: 'degraded' | 'reconnect'; retries: number };
      }
    | {
          kind: 'retry-scheduled';
          mode: 'degraded' | 'reconnect';
          retries: number;
          timer: ReturnType<typeof setTimeout>;
      };

/**
 * Explicit lifecycle state machine for initial IndexedDB WAL loading and
 * backoff retries in `CloudLiveSession`.
 * Leaving `retry-scheduled` or `loading` into `loaded`/`stopped` automatically
 * cancels any pending retry timer; once `stopped`, retries are no-ops.
 */
export type WalLoadState =
    | { kind: 'idle' }
    | {
          kind: 'loading';
          promise: Promise<void>;
          attempts: number;
          retryTimer: ReturnType<typeof setTimeout> | null;
      }
    | { kind: 'loaded' }
    | {
          kind: 'retry-scheduled';
          attempts: number;
          timer: ReturnType<typeof setTimeout>;
      }
    | { kind: 'stopped' };

/**
 * Explicit lifecycle state machine for shared room-token refreshes in
 * `CloudLiveSession`. Tracks rejected `staleTokens` while a refresh is in
 * flight so forced callers never settle with the same stale token.
 */
export type CredentialRefreshState =
    | { kind: 'idle'; fetchedAt: number }
    | {
          kind: 'refreshing';
          promise: Promise<boolean>;
          tokenAtStart: string;
          staleTokens: Set<string>;
          fetchedAt: number;
      };

/**
 * Exclusive per-document transport ownership state in `CloudLiveSession`.
 *
 * A document is in at most one transport mode at a time. A glyph that still
 * has queued WAL-backed HTTP outbox rows while a socket connects, promotes,
 * drains, or errors carries them explicitly in `pendingOutbox` so edits are
 * never dropped or double-sent.
 */
export type GlyphTransportState =
    | { kind: 'http'; outbox: HttpDocumentOutbox }
    | {
          kind: 'connecting';
          adapter: CloudAdapter | null;
          connectPromise: Promise<void> | null;
          attempt: number;
          retryTimer: ReturnType<typeof setTimeout> | null;
          pendingOutbox?: HttpDocumentOutbox;
          errorDetail?: string;
      }
    | {
          kind: 'socket';
          adapter: CloudAdapter;
          pendingOutbox?: HttpDocumentOutbox;
          errorDetail?: string;
      }
    | {
          kind: 'draining';
          adapter: CloudAdapter;
          unsubscribe: () => void;
          timer: ReturnType<typeof setTimeout> | null;
          pendingCheckTimer: ReturnType<typeof setTimeout> | null;
          pendingOutbox?: HttpDocumentOutbox;
      }
    | {
          kind: 'errored';
          detail: string;
          errorKey?: string;
          pendingOutbox?: HttpDocumentOutbox;
      };

type ProjectedMapHooks<V> = {
    get: (key: string) => V | undefined;
    entries: () => IterableIterator<[string, V]>;
    set?: (key: string, value: V) => void;
    delete?: (key: string) => boolean;
    clear?: () => void;
};

/**
 * Thin `Map`-compatible projection over `CloudLiveSession._transportStates`
 * so existing unit tests and fuzz probes inspecting `_adapters`,
 * `_httpOutboxes`, etc. stay accurate without a second source of truth.
 */
class ProjectedMap<V> {
    private readonly _hooks: ProjectedMapHooks<V>;

    constructor(hooks: ProjectedMapHooks<V>) {
        this._hooks = hooks;
    }

    get size(): number {
        let count = 0;
        for (const _ of this._hooks.entries()) {
            count += 1;
        }
        return count;
    }

    get(key: string): V | undefined {
        return this._hooks.get(key);
    }

    has(key: string): boolean {
        return this._hooks.get(key) !== undefined;
    }

    set(key: string, value: V): this {
        this._hooks.set?.(key, value);
        return this;
    }

    delete(key: string): boolean {
        return this._hooks.delete?.(key) ?? false;
    }

    clear(): void {
        this._hooks.clear?.();
    }

    entries(): IterableIterator<[string, V]> {
        return this._hooks.entries();
    }

    *keys(): IterableIterator<string> {
        for (const [key] of this._hooks.entries()) {
            yield key;
        }
    }

    *values(): IterableIterator<V> {
        for (const [, value] of this._hooks.entries()) {
            yield value;
        }
    }

    forEach(callback: (value: V, key: string, map: this) => void): void {
        for (const [key, value] of this._hooks.entries()) {
            callback(value, key, this);
        }
    }

    [Symbol.iterator](): IterableIterator<[string, V]> {
        return this.entries();
    }
}

export type CloudLiveSessionOptions = {
    assetId: string;
    websiteBaseUrl: string;
    token: string;
    roomUrl: string;
    bridge: PatchSyncEngine;
    bootstrapMode?: 'required' | 'skip';
    checkpointLogId?: number | null;
    connectedTimeoutMs?: number;
    readyBarrierTimeoutMs?: number;
    onConnectionStatus?: (
        status: CloudConnectionStatus,
        detail?: string
    ) => void;
    /**
     * Fired on every core transport disconnect/reconnect transition (even
     * after first ready, when `onConnectionStatus` stays quiet to avoid UI
     * flicker). Feeds `OfflineEditLimit` so offline detection and recovery
     * stay accurate.
     */
    onCoreTransportStatus?: (status: CloudConnectionStatus) => void;
    onPendingSyncCountChange?: (count: number) => void;
    onTransferActivityChange?: (activity: CloudTransferActivity) => void;
    refreshCredentials?: () => Promise<{ token: string; roomUrl: string }>;
    keepRequestedGlyphSockets?: boolean;
    /** Fired once the shard sockets exist, before the ready barrier. */
    onSocketsReady?: () => void;
    /**
     * This user may no longer write (the room refused an edit, or a reload
     * found the user is a viewer). Unsent edits stay in the write-ahead log
     * untouched and are neither restored nor sent; `kept` is how many.
     */
    onWriteAccessLost?: (kept: number) => void;
    /**
     * Fired synchronously the moment this window stops sending edits
     * (before `onWriteAccessLost`, which waits for the write-ahead log), so
     * the font can refuse local edits before another one is made.
     */
    onReadOnly?: () => void;
};

export type GlyphCatchUpTarget = {
    documentId: string;
    expectedRevision?: string;
    forceBody?: boolean;
};

export function activeEditorGlyphNames(
    fontManager?: {
        getActiveEditorGlyphName?: () => string | null;
    } | null
): string[] {
    const manager =
        fontManager ??
        (typeof window !== 'undefined'
            ? (
                  window as Window & {
                      fontManager?: {
                          getActiveEditorGlyphName?: () => string | null;
                      };
                  }
              ).fontManager
            : null);
    const active = manager?.getActiveEditorGlyphName?.() ?? null;
    if (active) {
        return [active];
    }
    const canvas =
        typeof window !== 'undefined'
            ? (
                  window as Window & {
                      glyphCanvas?: {
                          getCurrentGlyphName?: () => string | null;
                          textRunEditor?: { glyphNameBuffer?: string[] };
                      };
                  }
              ).glyphCanvas
            : undefined;
    const current = canvas?.getCurrentGlyphName?.() ?? null;
    if (current && current !== 'undefined') {
        return [current];
    }
    const buffer = canvas?.textRunEditor?.glyphNameBuffer || [];
    const fromBuffer = buffer.find(
        (name) => typeof name === 'string' && name && name !== 'undefined'
    );
    return fromBuffer ? [fromBuffer] : [];
}

export function liveGlyphDocumentIdsFromSubset(
    bridge: Pick<
        PatchSyncEngine,
        'glyphDocumentIdForName' | 'listLiveGlyphDocumentIds'
    >,
    glyphNames: string[]
): string[] {
    const fromNames = glyphNames.flatMap((name) => {
        const documentId = bridge.glyphDocumentIdForName?.(name);
        return documentId ? [documentId] : [];
    });
    if (fromNames.length) {
        return [...new Set(fromNames)];
    }
    return [];
}

export function textRunBufferGlyphNames(): string[] {
    if (typeof window === 'undefined') {
        return [];
    }
    const buffer =
        (
            window as Window & {
                glyphCanvas?: {
                    textRunEditor?: { glyphNameBuffer?: string[] };
                };
            }
        ).glyphCanvas?.textRunEditor?.glyphNameBuffer ?? [];
    return buffer.filter(
        (name): name is string =>
            typeof name === 'string' && !!name && name !== 'undefined'
    );
}

export function stickyLiveGlyphDocumentIds(documentIds: string[]): string[] {
    return requestedLiveGlyphDocumentIds(documentIds, false);
}

function requestedLiveGlyphDocumentIds(
    documentIds: string[],
    keepAllRequested: boolean
): string[] {
    const glyphIds = [
        ...new Set(
            documentIds.filter(
                (id) =>
                    !!id &&
                    id !== FONT_CORE_DOCUMENT_ID &&
                    id !== FONT_DEPS_DOCUMENT_ID &&
                    id.startsWith('glyph:')
            )
        )
    ];
    if (keepAllRequested) {
        return glyphIds;
    }
    return glyphIds.length ? [glyphIds[glyphIds.length - 1]] : [];
}

/**
 * Glyph and layout rooms retry a failed connect on their own. Core fails the
 * open instead, and nothing else would reconnect a layout room until the set
 * of live glyphs changes.
 */
function retriesConnect(documentId: string): boolean {
    return (
        documentId === FONT_DEPS_DOCUMENT_ID ||
        documentId.startsWith('glyph:') ||
        isLayoutDocumentId(documentId)
    );
}

/** Merged HTTP publishes stay well under the room's packet limit. */
const READY_BARRIER_ERROR_KEY = '\u0000ready-barrier';

const DEGRADED_BARRIER_RETRY_BASE_MS = 10_000;
const DEGRADED_BARRIER_RETRY_MAX_MS = 120_000;

/** How long a freshly fetched room token is reused by reconnecting sockets. */
const CREDENTIAL_REUSE_MS = 30_000;

/**
 * The envelope a WAL row keeps: fitted to the room's cap, or, when no
 * lossless step fits, the envelope as it came together with the refusal.
 * The row is written either way, so the packet is never dropped.
 */
function fitEnvelopeForWal(
    message: CollaborationMessageEnvelope,
    documentId: string
): {
    message: CollaborationMessageEnvelope;
    tooLarge: EnvelopeTooLargeError | null;
} {
    try {
        return {
            message: fitEnvelopeForWire(message, { documentId }),
            tooLarge: null
        };
    } catch (error) {
        if (!(error instanceof EnvelopeTooLargeError)) {
            throw error;
        }
        return { message, tooLarge: error };
    }
}

export type CatchUpBatchFailure = { documentId: string; error: Error };

export type CatchUpBatchOutcome = {
    /** Documents brought to the room's tail. */
    succeeded: string[];
    /** Every document that failed, with its own error. */
    failed: CatchUpBatchFailure[];
};

const catchUpBatchOutcomes = new WeakMap<Error, CatchUpBatchOutcome>();

/**
 * The per-document outcome of the `catchUpDocuments` batch that threw
 * `error`, or null when `error` did not come from one.
 */
export function catchUpBatchOutcome(
    error: unknown
): CatchUpBatchOutcome | null {
    return error instanceof Error
        ? (catchUpBatchOutcomes.get(error) ?? null)
        : null;
}

export class CloudLiveSession {
    /**
     * Single source of truth for per-document transport ownership. Each
     * document is in at most one mode (`http`, `connecting`, `socket`,
     * `draining`, or `errored`) at a time.
     */
    private readonly _transportStates = new Map<string, GlyphTransportState>();
    /**
     * Session-level errors not owned by a document transport state
     * (`READY_BARRIER_ERROR_KEY`, `WRITE_ACCESS_ERROR_KEY`, or `http:<docId>`
     * when a live socket still owns the document).
     */
    private readonly _sessionErrors = new Map<string, string>();
    /** Compatibility projection over `_transportStates` (`socket` / `draining`). */
    private readonly _adapters: ProjectedMap<CloudAdapter>;
    /** Compatibility projection over `_transportStates` (`connecting` with adapter). */
    private readonly _connectingAdapters: ProjectedMap<CloudAdapter>;
    /** Compatibility projection over `_transportStates` (`http` / `pendingOutbox`). */
    private readonly _httpOutboxes: ProjectedMap<HttpDocumentOutbox>;
    /** Compatibility projection over `_transportStates` (`draining`). */
    private readonly _glyphSocketDrains: ProjectedMap<
        Extract<GlyphTransportState, { kind: 'draining' }>
    >;
    /** Compatibility projection over `_transportStates` (`connecting` retry timers). */
    private readonly _connectRetryTimers: ProjectedMap<
        ReturnType<typeof setTimeout>
    >;
    /** Compatibility projection over `_sessionErrors` and `_transportStates`. */
    private readonly _erroredDocuments: ProjectedMap<string>;
    private readonly _options: CloudLiveSessionOptions;
    private _desiredDocumentIds = new Set<string>([FONT_CORE_DOCUMENT_ID]);
    private _reportedConnected = false;
    private _readyOnce = false;
    private _readyBarrierState: ReadyBarrierState = { kind: 'idle' };
    private _barrierGeneration = 0;
    private _browserOnlineHandler: (() => void) | null = null;
    private _httpReceivingCount = 0;
    private _coreAdapterStatus: CloudConnectionStatus | null = null;
    /**
     * One write chain per document for every device outbox write: this
     * window's own rows, staged burst rows, their drops and linked-window
     * relays. Each call takes its place synchronously, so the WAL holds a
     * document's rows in the order the calls came, whatever each write
     * awaits on the way.
     */
    private readonly _walWriteChains = new Map<string, Promise<void>>();
    /**
     * `${documentId}\0${clientTransactionId}` keys already durably acknowledged
     * over HTTP in this session. Guards `_writeOutgoingRow` against
     * resurrecting an already-acked row when `PatchSyncEngine`'s global
     * `_cloudEmitPersistChain` reaches `persistOutgoingUpdate` after
     * `_enqueueDependentPublish` has already published and acked it.
     */
    private readonly _ackedClientTxKeys = new Set<string>();
    private _sessionLifecycle: SessionLifecycleState = {
        kind: 'active',
        writeAccess: 'writable'
    };
    private _httpPublishSeq = 0;
    /**
     * This session's writer name for HTTP publishes. Every session (and
     * tab) has its own, since each starts its seqs at 1 again: the room
     * keeps a writer's refusals and holds under it, and another session's
     * must never refuse this one's rows.
     */
    readonly httpClientId: string;
    /**
     * The writer name each glyph publishes under: this session's name plus
     * a number per glyph. The room keeps a writer's holds and refusals
     * across all its rows, so a refusal of one glyph's row (its own real
     * gap) must not refuse another glyph's rows as `prior_refused` and mark
     * that glyph broken too. Glyphs' HTTP rows never depend on each other.
     */
    private readonly _httpWriterIds = new Map<string, string>();
    /** The kept-edits count reported last, so a reload reports it once. */
    private _reportedKeptEdits: number | null = null;
    private _httpPublishActive = 0;
    private readonly _httpPublishInFlight = new Set<Promise<void>>();
    private readonly _httpEnqueueInFlight = new Set<Promise<void>>();
    private readonly _httpFlushWaiters = new Set<() => void>();
    private readonly _transportSyncWaiters = new Set<() => void>();
    private _localUpdateUnsubscribe: (() => void) | null = null;
    private _documentLoadedUnsubscribe: (() => void) | null = null;
    private _lastEmittedTransferActivity: CloudTransferActivity = 'idle';
    private _syncLiveChain: Promise<void> = Promise.resolve();
    private readonly _wal = new CloudDurableWal();
    _glyphSocketDrainMs = OUTBOUND_ACK_TIMEOUT_MS;
    private _walLoadState: WalLoadState = { kind: 'idle' };
    /**
     * Unsent HTTP rows per glyph that do not fit on what the glyph holds
     * yet (it is not loaded, or lacks the room's state the row builds on),
     * in WAL order. They are sent all the same; they show once the glyph's
     * state is loaded from the room.
     */
    private readonly _walRowsAwaitingState = new Map<
        string,
        CloudWalRecord[]
    >();
    /**
     * Glyphs the running ready barrier caught up from the room. The WAL
     * replay that follows in the same barrier restores their unsent rows
     * on the room's complete state, so a row that still does not fit there
     * is a real gap, not a row to wait for. Null outside a barrier.
     */
    private _caughtUpForWalReplay: Set<string> | null = null;
    private _token: string;
    private _tokenRoleSource: string | null = null;
    private _tokenRole: CloudAssetRole | null = null;
    private _roomUrl: string;
    private _keepRequestedGlyphSockets: boolean;
    private _lifetimeAbort = new AbortController();
    private readonly _timers = new Set<ReturnType<typeof setTimeout>>();
    /** HTTP catch-up fallback for joined layout rooms whose adapter did not bootstrap `/state`. */
    private _layoutJoinCatchUp: Promise<void> = Promise.resolve();

    constructor(options: CloudLiveSessionOptions) {
        this._options = options;
        this.httpClientId = `http:${options.assetId}:${crypto.randomUUID()}`;
        this._token = options.token;
        this._roomUrl = options.roomUrl;
        this._keepRequestedGlyphSockets =
            options.keepRequestedGlyphSockets === true;
        this._adapters = new ProjectedMap<CloudAdapter>({
            get: (documentId) =>
                this._liveAdapterOfState(this._transportStates.get(documentId)),
            entries: () => this._iterLiveAdapters(),
            set: (documentId, adapter) => {
                const prev = this._transportStates.get(documentId);
                if (prev?.kind === 'draining') {
                    this._releaseDrainingResources(prev);
                } else if (prev?.kind === 'connecting') {
                    this._releaseConnectingRetryTimer(prev);
                }
                const pendingOutbox = this._outboxOfState(prev);
                const errorDetail =
                    prev?.kind === 'socket' || prev?.kind === 'connecting'
                        ? prev.errorDetail
                        : prev?.kind === 'errored' && !prev.errorKey
                          ? prev.detail
                          : undefined;
                this._transportStates.set(documentId, {
                    kind: 'socket',
                    adapter,
                    ...(pendingOutbox ? { pendingOutbox } : {}),
                    ...(errorDetail !== undefined ? { errorDetail } : {})
                });
            },
            delete: (documentId) => {
                const prev = this._transportStates.get(documentId);
                if (prev?.kind !== 'socket' && prev?.kind !== 'draining') {
                    return false;
                }
                if (prev.kind === 'draining') {
                    this._releaseDrainingResources(prev);
                }
                this._dropSocketToHttpOrIdle(documentId, prev.pendingOutbox);
                return true;
            },
            clear: () => {
                for (const [documentId, state] of [...this._transportStates]) {
                    if (state.kind === 'socket' || state.kind === 'draining') {
                        if (state.kind === 'draining') {
                            this._releaseDrainingResources(state);
                        }
                        this._dropSocketToHttpOrIdle(
                            documentId,
                            state.pendingOutbox
                        );
                    }
                }
            }
        });
        this._connectingAdapters = new ProjectedMap<CloudAdapter>({
            get: (documentId) => {
                const state = this._transportStates.get(documentId);
                return state?.kind === 'connecting' && state.adapter !== null
                    ? state.adapter
                    : undefined;
            },
            entries: () => this._iterConnectingAdapters(),
            set: (documentId, adapter) => {
                const prev = this._transportStates.get(documentId);
                if (prev?.kind === 'draining') {
                    this._releaseDrainingResources(prev);
                }
                const pendingOutbox = this._outboxOfState(prev);
                const attempt = prev?.kind === 'connecting' ? prev.attempt : 0;
                const retryTimer =
                    prev?.kind === 'connecting' ? prev.retryTimer : null;
                const errorDetail =
                    prev?.kind === 'socket' || prev?.kind === 'connecting'
                        ? prev.errorDetail
                        : undefined;
                this._transportStates.set(documentId, {
                    kind: 'connecting',
                    adapter,
                    connectPromise: null,
                    attempt,
                    retryTimer,
                    ...(pendingOutbox ? { pendingOutbox } : {}),
                    ...(errorDetail !== undefined ? { errorDetail } : {})
                });
            },
            delete: (documentId) => {
                const prev = this._transportStates.get(documentId);
                if (prev?.kind !== 'connecting' || prev.adapter === null) {
                    return false;
                }
                if (prev.retryTimer !== null) {
                    prev.adapter = null;
                    prev.connectPromise = null;
                } else {
                    this._dropSocketToHttpOrIdle(
                        documentId,
                        prev.pendingOutbox
                    );
                }
                return true;
            },
            clear: () => {
                for (const [documentId, state] of [...this._transportStates]) {
                    if (state.kind === 'connecting' && state.adapter !== null) {
                        if (state.retryTimer !== null) {
                            state.adapter = null;
                            state.connectPromise = null;
                        } else {
                            this._dropSocketToHttpOrIdle(
                                documentId,
                                state.pendingOutbox
                            );
                        }
                    }
                }
            }
        });
        this._httpOutboxes = new ProjectedMap<HttpDocumentOutbox>({
            get: (documentId) =>
                this._outboxOfState(this._transportStates.get(documentId)),
            entries: () => this._iterHttpOutboxes(),
            set: (documentId, outbox) => {
                const prev = this._transportStates.get(documentId);
                if (prev && prev.kind !== 'http') {
                    prev.pendingOutbox = outbox;
                } else {
                    this._transportStates.set(documentId, {
                        kind: 'http',
                        outbox
                    });
                }
            },
            delete: (documentId) => {
                const prev = this._transportStates.get(documentId);
                if (!prev) {
                    return false;
                }
                if (prev.kind === 'http') {
                    this._cancelOutboxRetryTimer(prev.outbox);
                    this._transportStates.delete(documentId);
                    return true;
                }
                if (prev.pendingOutbox !== undefined) {
                    this._cancelOutboxRetryTimer(prev.pendingOutbox);
                    delete prev.pendingOutbox;
                    return true;
                }
                return false;
            },
            clear: () => {
                this._clearAllHttpOutboxes();
            }
        });
        this._glyphSocketDrains = new ProjectedMap<
            Extract<GlyphTransportState, { kind: 'draining' }>
        >({
            get: (documentId) => {
                const state = this._transportStates.get(documentId);
                return state?.kind === 'draining' ? state : undefined;
            },
            entries: () => this._iterDrainingStates()
        });
        this._connectRetryTimers = new ProjectedMap<
            ReturnType<typeof setTimeout>
        >({
            get: (documentId) => {
                const state = this._transportStates.get(documentId);
                return state?.kind === 'connecting' && state.retryTimer !== null
                    ? state.retryTimer
                    : undefined;
            },
            entries: () => this._iterConnectRetryTimers()
        });
        this._erroredDocuments = new ProjectedMap<string>({
            get: (key) => this._getErrorEntry(key),
            entries: () => this._iterErrorEntries(),
            set: (key, detail) => {
                this._setErrorEntry(key, detail);
            },
            delete: (key) => this._deleteErrorEntry(key),
            clear: () => {
                this._sessionErrors.clear();
                for (const [documentId, state] of [...this._transportStates]) {
                    if (state.kind === 'errored') {
                        this._dropSocketToHttpOrIdle(
                            documentId,
                            state.pendingOutbox
                        );
                    } else if (
                        state.kind === 'socket' ||
                        state.kind === 'connecting'
                    ) {
                        delete state.errorDetail;
                    }
                }
            }
        });
        this._bindDependentPublishHook();
        this._bindDocumentLoadedHook();
        if (typeof window !== 'undefined') {
            this._browserOnlineHandler = () => {
                if (
                    this._sessionLifecycle.kind === 'signed-out' &&
                    this._sessionLifecycle.retryExhausted
                ) {
                    this._transitionSessionLifecycle({
                        kind: 'signed-out',
                        retryAttempts: 0,
                        retryTimer: null
                    });
                    void this.resumeAfterSignIn();
                }
                this._wakeRetryWaitingHttpOutboxes();
            };
            window.addEventListener('online', this._browserOnlineHandler);
        }
        void this._ensureWalLoaded();
    }

    /** Read-only view of a document's current transport ownership state. */
    getGlyphTransportState(
        documentId: string
    ): GlyphTransportState | undefined {
        return this._transportStates.get(documentId);
    }

    /** Read-only view of the session-level lifecycle state. */
    get sessionLifecycleState(): SessionLifecycleState {
        return this._sessionLifecycle;
    }

    /** Read-only view of the ready-barrier lifecycle state. */
    get readyBarrierState(): ReadyBarrierState {
        return this._readyBarrierState;
    }

    /** Read-only view of the WAL load/retry lifecycle state. */
    get walLoadState(): WalLoadState {
        return this._walLoadState;
    }

    private _transitionWalLoad(next: WalLoadState): void {
        const prev = this._walLoadState;
        if (prev === next) {
            return;
        }
        const prevTimer =
            prev.kind === 'retry-scheduled'
                ? prev.timer
                : prev.kind === 'loading'
                  ? prev.retryTimer
                  : null;
        const nextTimer =
            next.kind === 'retry-scheduled'
                ? next.timer
                : next.kind === 'loading'
                  ? next.retryTimer
                  : null;
        if (prevTimer !== null && prevTimer !== nextTimer) {
            clearTimeout(prevTimer);
            this._timers.delete(prevTimer);
        }
        this._walLoadState = next;
    }

    private get _walLoad(): Promise<void> | null {
        return this._walLoadState.kind === 'loading'
            ? this._walLoadState.promise
            : null;
    }

    private set _walLoad(promise: Promise<void> | null) {
        if (promise === null) {
            if (this._walLoadState.kind !== 'stopped') {
                this._transitionWalLoad({ kind: 'idle' });
            }
            return;
        }
        if (this._walLoadState.kind === 'stopped') {
            return;
        }
        this._transitionWalLoad({
            kind: 'loading',
            promise,
            attempts: 0,
            retryTimer: null
        });
    }

    private get _walLoadRetryTimer(): ReturnType<typeof setTimeout> | null {
        if (this._walLoadState.kind === 'retry-scheduled') {
            return this._walLoadState.timer;
        }
        if (this._walLoadState.kind === 'loading') {
            return this._walLoadState.retryTimer;
        }
        return null;
    }

    // ── Thin compatibility projections over explicit state machines ──

    private _transitionSessionLifecycle(next: SessionLifecycleState): void {
        const prev = this._sessionLifecycle;
        if (prev === next) {
            return;
        }
        if (prev.kind === 'signed-out' && prev.retryTimer != null) {
            const kept =
                next.kind === 'signed-out' &&
                next.retryTimer === prev.retryTimer;
            if (!kept) {
                clearTimeout(prev.retryTimer);
                this._timers.delete(prev.retryTimer);
                prev.retryTimer = null;
            }
        }
        this._sessionLifecycle = next;
    }

    private get _signInResumeRetryTimer(): ReturnType<
        typeof setTimeout
    > | null {
        return this._sessionLifecycle.kind === 'signed-out'
            ? (this._sessionLifecycle.retryTimer ?? null)
            : null;
    }

    private get _disconnected(): boolean {
        return this._sessionLifecycle.kind === 'disconnected';
    }

    private set _disconnected(disconnected: boolean) {
        if (disconnected) {
            this._transitionSessionLifecycle({ kind: 'disconnected' });
        } else if (this._sessionLifecycle.kind === 'disconnected') {
            this._transitionSessionLifecycle({
                kind: 'active',
                writeAccess: 'writable'
            });
        }
    }

    private get _signedOut(): boolean {
        return (
            this._sessionLifecycle.kind === 'signed-out' ||
            this._sessionLifecycle.kind === 'resuming-sign-in'
        );
    }

    private set _signedOut(signedOut: boolean) {
        if (signedOut) {
            if (
                this._sessionLifecycle.kind !== 'disconnected' &&
                this._sessionLifecycle.kind !== 'access-revoked'
            ) {
                this._transitionSessionLifecycle({
                    kind: 'signed-out',
                    retryAttempts: 0,
                    retryTimer: null
                });
            }
        } else if (
            this._sessionLifecycle.kind === 'signed-out' ||
            this._sessionLifecycle.kind === 'resuming-sign-in'
        ) {
            this._transitionSessionLifecycle({
                kind: 'active',
                writeAccess:
                    this._currentTokenRole() === 'viewer'
                        ? 'read-only'
                        : 'writable'
            });
        }
    }

    private get _accessRevoked(): boolean {
        return this._sessionLifecycle.kind === 'access-revoked';
    }

    private set _accessRevoked(revoked: boolean) {
        if (revoked) {
            if (this._sessionLifecycle.kind !== 'disconnected') {
                this._transitionSessionLifecycle({
                    kind: 'access-revoked',
                    detail: 'Access revoked'
                });
            }
        } else if (this._sessionLifecycle.kind === 'access-revoked') {
            this._transitionSessionLifecycle({
                kind: 'active',
                writeAccess: 'writable'
            });
        }
    }

    private get _writeAccessLost(): boolean {
        return (
            this._sessionLifecycle.kind === 'active' &&
            this._sessionLifecycle.writeAccess !== 'writable'
        );
    }

    private set _writeAccessLost(lost: boolean) {
        if (this._sessionLifecycle.kind !== 'active') {
            return;
        }
        if (lost) {
            if (this._sessionLifecycle.writeAccess === 'writable') {
                this._sessionLifecycle = {
                    kind: 'active',
                    writeAccess: 'read-only'
                };
            }
        } else {
            this._sessionLifecycle = {
                kind: 'active',
                writeAccess: 'writable'
            };
        }
    }

    private get _barrierPromise(): Promise<void> | null {
        return this._readyBarrierState.kind === 'running'
            ? this._readyBarrierState.promise
            : null;
    }

    private get _degradedBarrierTimer(): ReturnType<typeof setTimeout> | null {
        return this._readyBarrierState.kind === 'retry-scheduled' &&
            this._readyBarrierState.mode === 'degraded'
            ? this._readyBarrierState.timer
            : null;
    }

    private get _degradedRetries(): number {
        if (
            this._readyBarrierState.kind === 'retry-scheduled' &&
            this._readyBarrierState.mode === 'degraded'
        ) {
            return this._readyBarrierState.retries;
        }
        if (
            this._readyBarrierState.kind === 'running' &&
            this._readyBarrierState.priorRetry?.mode === 'degraded'
        ) {
            return this._readyBarrierState.priorRetry.retries;
        }
        return 0;
    }

    private get _reconnectBarrierTimer(): ReturnType<typeof setTimeout> | null {
        return this._readyBarrierState.kind === 'retry-scheduled' &&
            this._readyBarrierState.mode === 'reconnect'
            ? this._readyBarrierState.timer
            : null;
    }

    private get _reconnectBarrierRetries(): number {
        if (
            this._readyBarrierState.kind === 'retry-scheduled' &&
            this._readyBarrierState.mode === 'reconnect'
        ) {
            return this._readyBarrierState.retries;
        }
        if (
            this._readyBarrierState.kind === 'running' &&
            this._readyBarrierState.priorRetry?.mode === 'reconnect'
        ) {
            return this._readyBarrierState.priorRetry.retries;
        }
        return 0;
    }

    private *_iterLiveAdapters(): IterableIterator<[string, CloudAdapter]> {
        for (const [documentId, state] of this._transportStates) {
            const adapter = this._liveAdapterOfState(state);
            if (adapter) {
                yield [documentId, adapter];
            }
        }
    }

    private *_iterConnectingAdapters(): IterableIterator<
        [string, CloudAdapter]
    > {
        for (const [documentId, state] of this._transportStates) {
            if (state.kind === 'connecting' && state.adapter !== null) {
                yield [documentId, state.adapter];
            }
        }
    }

    private *_iterHttpOutboxes(): IterableIterator<
        [string, HttpDocumentOutbox]
    > {
        for (const [documentId, state] of this._transportStates) {
            const outbox = this._outboxOfState(state);
            if (outbox) {
                yield [documentId, outbox];
            }
        }
    }

    private *_iterDrainingStates(): IterableIterator<
        [string, Extract<GlyphTransportState, { kind: 'draining' }>]
    > {
        for (const [documentId, state] of this._transportStates) {
            if (state.kind === 'draining') {
                yield [documentId, state];
            }
        }
    }

    private *_iterConnectRetryTimers(): IterableIterator<
        [string, ReturnType<typeof setTimeout>]
    > {
        for (const [documentId, state] of this._transportStates) {
            if (state.kind === 'connecting' && state.retryTimer !== null) {
                yield [documentId, state.retryTimer];
            }
        }
    }

    private *_iterErrorEntries(): IterableIterator<[string, string]> {
        for (const entry of this._sessionErrors) {
            yield entry;
        }
        for (const [documentId, state] of this._transportStates) {
            if (state.kind === 'errored') {
                yield [state.errorKey ?? documentId, state.detail];
            } else if (
                (state.kind === 'socket' || state.kind === 'connecting') &&
                state.errorDetail !== undefined
            ) {
                yield [documentId, state.errorDetail];
            }
        }
    }

    private _outboxOfState(
        state: GlyphTransportState | undefined
    ): HttpDocumentOutbox | undefined {
        if (!state) {
            return undefined;
        }
        return state.kind === 'http' ? state.outbox : state.pendingOutbox;
    }

    private _hasActiveOutbox(
        outbox: HttpDocumentOutbox | undefined
    ): outbox is HttpDocumentOutbox {
        return (
            !!outbox &&
            (outbox.packets.length > 0 || !!outbox.halted || outbox.sending)
        );
    }

    private _liveAdapterOfState(
        state: GlyphTransportState | undefined
    ): CloudAdapter | undefined {
        if (!state) {
            return undefined;
        }
        return state.kind === 'socket' || state.kind === 'draining'
            ? state.adapter
            : undefined;
    }

    private _liveOrConnectingAdapter(
        documentId: string
    ): CloudAdapter | undefined {
        const state = this._transportStates.get(documentId);
        if (!state) {
            return undefined;
        }
        if (state.kind === 'socket' || state.kind === 'draining') {
            return state.adapter;
        }
        if (state.kind === 'connecting') {
            return state.adapter ?? undefined;
        }
        return undefined;
    }

    private _releaseDrainingResources(
        state: Extract<GlyphTransportState, { kind: 'draining' }>
    ): void {
        state.unsubscribe();
        state.unsubscribe = () => {};
        if (state.timer !== null) {
            clearTimeout(state.timer);
            this._timers.delete(state.timer);
            state.timer = null;
        }
        if (state.pendingCheckTimer !== null) {
            clearTimeout(state.pendingCheckTimer);
            this._timers.delete(state.pendingCheckTimer);
            state.pendingCheckTimer = null;
        }
    }

    private _releaseConnectingRetryTimer(
        state: Extract<GlyphTransportState, { kind: 'connecting' }>
    ): void {
        if (state.retryTimer !== null) {
            clearTimeout(state.retryTimer);
            this._timers.delete(state.retryTimer);
            state.retryTimer = null;
        }
    }

    private _retireEmptyOutbox(
        documentId: string,
        outbox: HttpDocumentOutbox
    ): void {
        if (outbox.packets.length > 0 || outbox.halted) {
            return;
        }
        const state = this._transportStates.get(documentId);
        if (state?.kind === 'http' && state.outbox === outbox) {
            this._transportStates.delete(documentId);
        } else if (
            state &&
            state.kind !== 'http' &&
            state.pendingOutbox === outbox
        ) {
            delete state.pendingOutbox;
        }
    }

    private _dropSocketToHttpOrIdle(
        documentId: string,
        pendingOutbox?: HttpDocumentOutbox
    ): void {
        if (this._hasActiveOutbox(pendingOutbox)) {
            this._transportStates.set(documentId, {
                kind: 'http',
                outbox: pendingOutbox
            });
        } else {
            this._transportStates.delete(documentId);
        }
    }

    private _transitionHttpOutboxPhase(
        outbox: HttpDocumentOutbox,
        next: HttpOutboxPhase
    ): void {
        const prev = outbox.phase;
        if (prev === next) {
            return;
        }
        if (prev.kind === 'retry-waiting') {
            const keptTimer =
                next.kind === 'retry-waiting' && next.timer === prev.timer;
            if (!keptTimer) {
                clearTimeout(prev.timer);
                this._timers.delete(prev.timer);
            }
        }
        outbox.phase = next;
    }

    private _cancelOutboxRetryTimer(
        outbox: HttpDocumentOutbox | undefined
    ): void {
        if (outbox?.phase.kind === 'retry-waiting') {
            this._transitionHttpOutboxPhase(outbox, {
                kind: 'idle',
                attempts: outbox.phase.attempts,
                refreshed: outbox.phase.refreshed,
                lastRefreshedToken: outbox.phase.lastRefreshedToken
            });
        }
    }

    private _clearAllHttpOutboxes(): void {
        for (const [documentId, state] of [...this._transportStates]) {
            if (state.kind === 'http') {
                this._cancelOutboxRetryTimer(state.outbox);
                this._transportStates.delete(documentId);
            } else if (state.pendingOutbox !== undefined) {
                this._cancelOutboxRetryTimer(state.pendingOutbox);
                delete state.pendingOutbox;
            }
        }
    }

    private _hasErroredDocuments(): boolean {
        if (this._sessionErrors.size > 0) {
            return true;
        }
        for (const state of this._transportStates.values()) {
            if (state.kind === 'errored') {
                return true;
            }
            if (
                (state.kind === 'socket' || state.kind === 'connecting') &&
                state.errorDetail !== undefined
            ) {
                return true;
            }
        }
        return false;
    }

    private _getErrorEntry(key: string): string | undefined {
        const sessionError = this._sessionErrors.get(key);
        if (sessionError !== undefined) {
            return sessionError;
        }
        if (key.startsWith('http:')) {
            const state = this._transportStates.get(key.slice(5));
            if (state?.kind === 'errored' && state.errorKey === key) {
                return state.detail;
            }
            return undefined;
        }
        const state = this._transportStates.get(key);
        if (!state) {
            return undefined;
        }
        if (state.kind === 'errored' && (state.errorKey ?? key) === key) {
            return state.detail;
        }
        if (
            (state.kind === 'socket' || state.kind === 'connecting') &&
            state.errorDetail !== undefined
        ) {
            return state.errorDetail;
        }
        return undefined;
    }

    private _allErrorEntries(): Array<[string, string]> {
        const entries: Array<[string, string]> = [...this._sessionErrors];
        for (const [documentId, state] of this._transportStates) {
            if (state.kind === 'errored') {
                entries.push([state.errorKey ?? documentId, state.detail]);
            } else if (
                (state.kind === 'socket' || state.kind === 'connecting') &&
                state.errorDetail !== undefined
            ) {
                entries.push([documentId, state.errorDetail]);
            }
        }
        return entries;
    }

    private _setErrorEntry(key: string, detail: string): void {
        if (key === READY_BARRIER_ERROR_KEY || key === WRITE_ACCESS_ERROR_KEY) {
            this._sessionErrors.set(key, detail);
            return;
        }
        if (key.startsWith('http:')) {
            const documentId = key.slice(5);
            const state = this._transportStates.get(documentId);
            if (!state || state.kind === 'http' || state.kind === 'errored') {
                const pendingOutbox = this._outboxOfState(state);
                this._transportStates.set(documentId, {
                    kind: 'errored',
                    detail,
                    errorKey: key,
                    ...(pendingOutbox ? { pendingOutbox } : {})
                });
                this._sessionErrors.delete(key);
            } else {
                this._sessionErrors.set(key, detail);
            }
            return;
        }
        const state = this._transportStates.get(key);
        if (state?.kind === 'socket' || state?.kind === 'connecting') {
            state.errorDetail = detail;
            return;
        }
        if (state?.kind === 'draining') {
            this._sessionErrors.set(key, detail);
            return;
        }
        const pendingOutbox = this._outboxOfState(state);
        this._transportStates.set(key, {
            kind: 'errored',
            detail,
            ...(pendingOutbox ? { pendingOutbox } : {})
        });
    }

    private _deleteErrorEntry(key: string): boolean {
        let deleted = this._sessionErrors.delete(key);
        if (key.startsWith('http:')) {
            const documentId = key.slice(5);
            const state = this._transportStates.get(documentId);
            if (state?.kind === 'errored' && state.errorKey === key) {
                this._dropSocketToHttpOrIdle(documentId, state.pendingOutbox);
                deleted = true;
            }
            return deleted;
        }
        const state = this._transportStates.get(key);
        if (state?.kind === 'errored' && (state.errorKey ?? key) === key) {
            this._dropSocketToHttpOrIdle(key, state.pendingOutbox);
            deleted = true;
        } else if (
            (state?.kind === 'socket' || state?.kind === 'connecting') &&
            state.errorDetail !== undefined
        ) {
            delete state.errorDetail;
            deleted = true;
        }
        return deleted;
    }

    private _scheduleTimer(
        callback: () => void,
        delayMs: number
    ): ReturnType<typeof setTimeout> | null {
        if (this._disconnected) {
            return null;
        }
        const timer = setTimeout(() => {
            this._timers.delete(timer);
            if (!this._disconnected) {
                callback();
            }
        }, delayMs);
        this._timers.add(timer);
        return timer;
    }

    /** Abortable sleep that resolves `false` immediately on `disconnect()`. */
    private _sleep(delayMs: number): Promise<boolean> {
        if (this._disconnected || this._lifetimeAbort.signal.aborted) {
            return Promise.resolve(false);
        }
        return new Promise<boolean>((resolve) => {
            const signal = this._lifetimeAbort.signal;
            const onAbort = () => {
                if (timer !== null) {
                    clearTimeout(timer);
                    this._timers.delete(timer);
                }
                resolve(false);
            };
            const timer = this._scheduleTimer(() => {
                signal.removeEventListener('abort', onAbort);
                resolve(true);
            }, delayMs);
            if (timer === null) {
                resolve(false);
                return;
            }
            signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    private get _abortSignal(): AbortSignal {
        return this._lifetimeAbort.signal;
    }

    get walHealth(): CloudWalHealth {
        return this._wal.health;
    }

    get coreAdapter(): CloudAdapter | null {
        return this._adapters.get(FONT_CORE_DOCUMENT_ID) ?? null;
    }

    get status(): CloudConnectionStatus {
        if (this._reportedConnected) {
            return this.pendingSyncCount > 0 ? 'syncing' : 'connected';
        }
        const coreStatus = this.coreAdapter?.status ?? 'disconnected';
        if (coreStatus === 'connected' || coreStatus === 'syncing') {
            return 'syncing';
        }
        return coreStatus;
    }

    get pendingSyncCount(): number {
        return this._wal.pendingCount;
    }

    get transferActivity(): CloudTransferActivity {
        let receiving = this._httpReceivingCount > 0;
        let sending = this._httpPublishActive > 0;
        const canSendHttp =
            !this._signedOut && !this._accessRevoked && !this._writeAccessLost;
        for (const state of this._transportStates.values()) {
            if (!sending && canSendHttp) {
                const outbox = this._outboxOfState(state);
                if (outbox && !outbox.halted && outbox.packets.length > 0) {
                    sending = true;
                }
            }
            if (state.kind === 'socket' || state.kind === 'draining') {
                const activity = state.adapter.transferActivity;
                if (activity === 'sending') {
                    sending = true;
                } else if (activity === 'receiving') {
                    receiving = true;
                }
            }
            if (receiving) {
                return 'receiving';
            }
        }
        if (receiving) {
            return 'receiving';
        }
        if (sending) {
            return 'sending';
        }
        return 'idle';
    }

    getConnectionHealth(): ReturnType<
        CloudAdapter['getConnectionHealth']
    > | null {
        return this.coreAdapter?.getConnectionHealth() ?? null;
    }

    liveDocumentIds(): string[] {
        return [...this._adapters.keys()];
    }

    /**
     * Glyph ids that this live session still retains (pending WAL rows,
     * non-empty HTTP outboxes, unsent rows awaiting room state, or live/
     * draining/connecting glyph sockets) so sparse unloading never evicts
     * their resident documents prematurely.
     */
    getRetainedGlyphIds(): string[] {
        const retained = new Set<string>();
        const addDocId = (documentId: string): void => {
            if (documentId.startsWith('glyph:')) {
                const glyphId = documentId.slice('glyph:'.length);
                if (glyphId) {
                    retained.add(glyphId);
                }
            }
        };
        for (const record of this._wal.recordsFor()) {
            if (
                record.state !== 'acknowledged' &&
                walUpdateByteLength(record) > 0
            ) {
                addDocId(record.documentId);
            }
        }
        for (const [documentId, rows] of this._walRowsAwaitingState) {
            if (rows.length > 0) {
                addDocId(documentId);
            }
        }
        for (const [documentId, state] of this._transportStates) {
            if (
                state.kind === 'socket' ||
                state.kind === 'draining' ||
                state.kind === 'connecting'
            ) {
                addDocId(documentId);
                continue;
            }
            const outbox = this._outboxOfState(state);
            if (outbox && outbox.packets.length > 0) {
                addDocId(documentId);
            }
        }
        return [...retained];
    }

    /** Live shard sockets that are connecting or open. */
    activeWebSocketCount(): number {
        let countedFromReadyState = 0;
        let sawReadyState = false;
        let liveAdapterCount = 0;
        for (const state of this._transportStates.values()) {
            if (state.kind !== 'socket' && state.kind !== 'draining') {
                continue;
            }
            liveAdapterCount += 1;
            const adapter = state.adapter;
            const snapshot =
                typeof adapter.getAccessSnapshot === 'function'
                    ? adapter.getAccessSnapshot()
                    : typeof adapter.getConnectionHealth === 'function'
                      ? adapter.getConnectionHealth()
                      : null;
            const readyState = snapshot?.wsReadyState;
            if (typeof readyState !== 'number') {
                continue;
            }
            sawReadyState = true;
            if (
                readyState === WebSocket.CONNECTING ||
                readyState === WebSocket.OPEN
            ) {
                countedFromReadyState += 1;
            }
        }
        if (sawReadyState) {
            return countedFromReadyState;
        }
        return liveAdapterCount;
    }

    get accessRevoked(): boolean {
        if (this._accessRevoked) {
            return true;
        }
        for (const state of this._transportStates.values()) {
            if (
                (state.kind === 'socket' || state.kind === 'draining') &&
                state.adapter.accessRevoked
            ) {
                return true;
            }
        }
        return false;
    }

    get reconnectForbidden(): boolean {
        for (const state of this._transportStates.values()) {
            if (
                (state.kind === 'socket' || state.kind === 'draining') &&
                state.adapter.reconnectForbidden
            ) {
                return true;
            }
        }
        return false;
    }

    getAccessSnapshot(): {
        adapters: CloudAdapterAccessSnapshot[];
        accessRevoked: boolean;
        reconnectForbidden: boolean;
        lastClose: CloudAdapterAccessSnapshot['lastClose'];
        lastServerError: CloudAdapterAccessSnapshot['lastServerError'];
        roomToken?: string | null;
        roomUrl: string | null;
        openSocketCount: number;
    } {
        const adapters = [...this._adapters.values()].map((adapter) =>
            adapter.getAccessSnapshot()
        );
        const withClose = [...adapters]
            .reverse()
            .find((snapshot) => snapshot.lastClose);
        const withError = [...adapters]
            .reverse()
            .find((snapshot) => snapshot.lastServerError);
        const core = adapters.find(
            (snapshot) => snapshot.documentId === FONT_CORE_DOCUMENT_ID
        );
        return {
            adapters,
            accessRevoked:
                this._accessRevoked ||
                adapters.some((snapshot) => snapshot.accessRevoked),
            reconnectForbidden:
                this._accessRevoked ||
                this._signedOut ||
                adapters.some((snapshot) => snapshot.reconnectForbidden),
            lastClose: withClose?.lastClose ?? null,
            lastServerError: withError?.lastServerError ?? null,
            roomToken: core?.roomToken ?? adapters[0]?.roomToken ?? null,
            roomUrl:
                core?.roomUrl ?? adapters[0]?.roomUrl ?? this._options.roomUrl,
            openSocketCount: adapters.filter(
                (snapshot) => snapshot.wsReadyState === WebSocket.OPEN
            ).length
        };
    }

    /**
     * Current room credentials when the session is live and its token has at
     * least `minTtlMs` left, so auxiliary fetches (such as sparse overview
     * hydration) do not need an extra website `/room-token` round-trip.
     */
    getReusableCredentials(
        minTtlMs = 120_000
    ): { token: string; roomUrl: string } | null {
        if (
            this._disconnected ||
            this._signedOut ||
            this._accessRevoked ||
            !this._token ||
            !this._roomUrl
        ) {
            return null;
        }
        if (!canReuseRoomToken(this._token, minTtlMs)) {
            return null;
        }
        return { token: this._token, roomUrl: this._roomUrl };
    }

    /**
     * Force-refresh the session's shared room credentials when an auxiliary
     * fetch (such as sparse `/pack` hydration) gets a 401/403 on a reused
     * token, keeping the live session's token, role demotion, and sign-out /
     * revocation state in sync.
     */
    async refreshReusableCredentials(
        staleToken?: string
    ): Promise<{ token: string; roomUrl: string } | null> {
        if (this._disconnected || this._signedOut || this._accessRevoked) {
            return null;
        }
        const refreshed = await this._refreshCredentialsOnce({
            force: true,
            ...(staleToken ? { staleToken } : {})
        });
        if (
            !refreshed ||
            this._disconnected ||
            this._signedOut ||
            this._accessRevoked ||
            !this._token ||
            !this._roomUrl
        ) {
            return null;
        }
        return { token: this._token, roomUrl: this._roomUrl };
    }

    /**
     * True while this window may not send edits: the room refused an edit
     * for lack of write access, or the room token says viewer. Write access
     * lost this way comes back only with a new session.
     */
    get readOnly(): boolean {
        return this._isReadOnly();
    }

    private _currentTokenRole(): CloudAssetRole | null {
        if (this._tokenRoleSource !== this._token) {
            this._tokenRoleSource = this._token;
            this._tokenRole = extractRoleFromRoomToken(this._token);
        }
        return this._tokenRole;
    }

    /** True while this window may not send edits. */
    private _isReadOnly(): boolean {
        return this._writeAccessLost || this._currentTokenRole() === 'viewer';
    }

    /**
     * Unsent edits were found while this window is read-only: they stay in
     * the write-ahead log untouched. Say so once per count.
     */
    private _reportKeptEdits(count: number): void {
        if (count <= 0 || this._reportedKeptEdits === count) {
            return;
        }
        this._reportedKeptEdits = count;
        const detail = unsentEditsKeptMessage(count);
        this._erroredDocuments.set(WRITE_ACCESS_ERROR_KEY, detail);
        pushCollabIntegrityEvent('write-access-lost', {
            assetId: this._options.assetId,
            kept: count
        });
        this._options.onWriteAccessLost?.(count);
        this._options.onConnectionStatus?.('error', detail);
    }

    private _keptEditCount(): number {
        return this._wal.replayableRecords({ includeHeld: true }).length;
    }

    /**
     * The room refused edits from this user, who is now a viewer. Those edits
     * can never be sent while that lasts, so nothing more is sent; they stay
     * in the write-ahead log untouched and are not restored on reload while
     * the user is a viewer. The documents holding them are not broken: the
     * read-only flag stops local edits and sending, and peer rows (which
     * build on the room’s state, not on the kept clocks) keep applying
     * through the integrity gate.
     */
    keepUnsentEditsAfterWriteAccessLost(): Promise<void> {
        if (this._sessionLifecycle.kind !== 'active') {
            return Promise.resolve();
        }
        if (
            this._sessionLifecycle.writeAccess === 'losing-write-access' &&
            this._sessionLifecycle.writeAccessLostHandling
        ) {
            return this._sessionLifecycle.writeAccessLostHandling;
        }
        const losingState: Extract<SessionLifecycleState, { kind: 'active' }> =
            {
                kind: 'active',
                writeAccess: 'losing-write-access'
            };
        this._sessionLifecycle = losingState;
        this._options.onReadOnly?.();
        const handling = (async () => {
            // The queued packets stay in the write-ahead log; only the
            // in-memory sending stops.
            this._clearHttpOutboxRetryTimers();
            for (const adapter of this._allAdapters()) {
                adapter.keepUnsentEditsWhileReadOnly?.();
            }
            // Packets still being written finish their WAL rows first.
            await Promise.allSettled([...this._httpEnqueueInFlight]);
            if (this._sessionLifecycle.kind !== 'active') {
                return;
            }
            await this._ensureWalLoaded();
            if (this._sessionLifecycle.kind !== 'active') {
                return;
            }
            const kept = this._keptEditCount();
            this._httpOutboxes.clear();
            this._notifyHttpFlushWaiters();
            this._emitPendingSyncCount();
            this._emitTransferActivity();
            if (kept > 0) {
                this._reportKeptEdits(kept);
            } else {
                pushCollabIntegrityEvent('write-access-lost', {
                    assetId: this._options.assetId,
                    kept: 0
                });
                this._options.onWriteAccessLost?.(0);
            }
        })().finally(() => {
            if (
                this._sessionLifecycle.kind === 'active' &&
                this._sessionLifecycle.writeAccessLostHandling === handling
            ) {
                this._sessionLifecycle = {
                    kind: 'active',
                    writeAccess: 'read-only'
                };
            }
        });
        losingState.writeAccessLostHandling = handling;
        return handling;
    }

    private _allAdapters(): CloudAdapter[] {
        const adapters: CloudAdapter[] = [];
        for (const state of this._transportStates.values()) {
            if (state.kind === 'socket' || state.kind === 'draining') {
                adapters.push(state.adapter);
            } else if (state.kind === 'connecting' && state.adapter !== null) {
                adapters.push(state.adapter);
            }
        }
        return [...new Set(adapters)];
    }

    private _clearHttpOutboxRetryTimers(): void {
        for (const state of this._transportStates.values()) {
            this._cancelOutboxRetryTimer(this._outboxOfState(state));
        }
    }

    /**
     * Wake non-halted HTTP outboxes waiting on offline backoff timers when
     * connectivity or core transport returns so the ready barrier does not
     * stall behind a stale 60s retry delay.
     */
    private _wakeRetryWaitingHttpOutboxes(): void {
        if (
            this._disconnected ||
            this._signedOut ||
            this._accessRevoked ||
            this._isReadOnly()
        ) {
            return;
        }
        let wokeAny = false;
        for (const state of this._transportStates.values()) {
            const outbox = this._outboxOfState(state);
            if (
                !outbox ||
                outbox.phase.kind !== 'retry-waiting' ||
                outbox.packets.length === 0
            ) {
                continue;
            }
            this._transitionHttpOutboxPhase(outbox, {
                kind: 'idle',
                attempts: 0,
                refreshed: false,
                lastRefreshedToken: null
            });
            wokeAny = true;
        }
        if (wokeAny) {
            this._pumpHttpPublishQueue();
            this._notifyHttpFlushWaiters();
        }
    }

    private _haltSessionOnAuthStop(): void {
        this._clearHttpOutboxRetryTimers();
        this._clearReadyBarrierRetryTimer();
        for (const [documentId, state] of [...this._transportStates]) {
            if (state.kind === 'connecting' && state.retryTimer !== null) {
                this._cancelConnectRetryTimer(documentId);
            }
        }
        this._notifyHttpFlushWaiters();
        this._notifyTransportSyncWaiters();
        this._emitTransferActivity();
    }

    markAccessRevoked(detail = 'Access revoked'): void {
        if (this._sessionLifecycle.kind === 'disconnected') {
            return;
        }
        this._transitionSessionLifecycle({ kind: 'access-revoked', detail });
        this._haltSessionOnAuthStop();
        for (const adapter of this._allAdapters()) {
            adapter.markAccessRevoked?.(detail);
        }
    }

    /** The user signed in again: reconnect what a 401 had stopped. */
    resumeAfterSignIn(): Promise<void> {
        if (
            this._sessionLifecycle.kind === 'disconnected' ||
            this._sessionLifecycle.kind === 'access-revoked'
        ) {
            return Promise.resolve();
        }
        if (this._sessionLifecycle.kind === 'resuming-sign-in') {
            return this._sessionLifecycle.promise;
        }
        const wasSignedOut = this._sessionLifecycle.kind === 'signed-out';
        const priorRetryAttempts =
            this._sessionLifecycle.kind === 'signed-out'
                ? (this._sessionLifecycle.retryAttempts ?? 0)
                : 0;
        const roleBeforeResume = this._currentTokenRole();
        const needsRefresh =
            Boolean(this._options.refreshCredentials) &&
            (wasSignedOut || this._credentialsFetchedAt === 0);
        const staleToken = this._token;
        this._credentialsFetchedAt = 0;
        for (const state of this._transportStates.values()) {
            const outbox = this._outboxOfState(state);
            if (!outbox || outbox.phase.kind === 'halted') {
                continue;
            }
            if (outbox.phase.kind === 'retry-waiting') {
                this._transitionHttpOutboxPhase(outbox, {
                    kind: 'idle',
                    attempts: 0,
                    refreshed: false,
                    lastRefreshedToken: null
                });
            } else {
                outbox.phase.attempts = 0;
                outbox.phase.refreshed = false;
                outbox.phase.lastRefreshedToken = null;
            }
        }
        const finishResume = (): void => {
            if (
                this._sessionLifecycle.kind === 'disconnected' ||
                this._sessionLifecycle.kind === 'access-revoked' ||
                (!wasSignedOut &&
                    (this._sessionLifecycle.kind === 'signed-out' ||
                        this._sessionLifecycle.kind === 'resuming-sign-in'))
            ) {
                return;
            }
            const nextWriteAccess: 'writable' | 'read-only' =
                this._currentTokenRole() === 'viewer'
                    ? 'read-only'
                    : 'writable';
            if (wasSignedOut) {
                if (
                    nextWriteAccess === 'read-only' &&
                    roleBeforeResume !== 'viewer'
                ) {
                    this._transitionSessionLifecycle({
                        kind: 'active',
                        writeAccess: 'writable'
                    });
                    void this.keepUnsentEditsAfterWriteAccessLost();
                } else {
                    this._transitionSessionLifecycle({
                        kind: 'active',
                        writeAccess: nextWriteAccess
                    });
                    if (nextWriteAccess === 'read-only') {
                        this._options.onReadOnly?.();
                    }
                }
            } else if (
                this._sessionLifecycle.kind === 'active' &&
                nextWriteAccess === 'read-only' &&
                this._sessionLifecycle.writeAccess === 'writable'
            ) {
                void this.keepUnsentEditsAfterWriteAccessLost();
            }
            for (const adapter of this._allAdapters()) {
                adapter.resumeAfterSignIn?.();
            }
            for (const documentId of this._desiredDocumentIds) {
                if (
                    documentId !== FONT_CORE_DOCUMENT_ID &&
                    !this._liveOrConnectingAdapter(documentId)
                ) {
                    void this._connectDocument(documentId, {
                        loadRoomState: isLayoutDocumentId(documentId)
                    });
                }
            }
            this._pumpHttpPublishQueue();
            void this._replayPendingHttpWal({
                includeLiveAdapters: false
            }).catch(() => undefined);
            if (
                wasSignedOut &&
                this.coreAdapter?.status === 'connected' &&
                (!this._readyOnce ||
                    this._erroredDocuments.has(READY_BARRIER_ERROR_KEY))
            ) {
                void this._runSessionReadyBarrier().catch(() => undefined);
            }
        };
        if (!needsRefresh) {
            finishResume();
            return Promise.resolve();
        }
        let resumingState: Extract<
            SessionLifecycleState,
            { kind: 'resuming-sign-in' }
        > | null = null;
        const run = (async () => {
            let refreshed = false;
            try {
                refreshed = await this._refreshCredentialsOnce({
                    force: true,
                    staleToken
                });
            } catch {
                // `_fetchFreshCredentials` already transitioned the session to
                // `signed-out` or `access-revoked` on 401/403/404; do not resume.
                if (resumingState && this._sessionLifecycle === resumingState) {
                    this._transitionSessionLifecycle({
                        kind: 'signed-out',
                        retryAttempts: 0,
                        retryTimer: null
                    });
                }
                return;
            }
            if (
                this._sessionLifecycle.kind === 'disconnected' ||
                this._sessionLifecycle.kind === 'access-revoked' ||
                (resumingState && this._sessionLifecycle !== resumingState)
            ) {
                return;
            }
            if (wasSignedOut && !refreshed) {
                // Transient refresh failure (e.g. 503 or offline) while signed
                // out: stay signed-out rather than assuming `writable` with the
                // stale pre-signout token, and schedule a bounded retry.
                if (priorRetryAttempts < 6) {
                    const delayMs = cloudReconnectDelayMs(priorRetryAttempts);
                    const nextSignedOut: Extract<
                        SessionLifecycleState,
                        { kind: 'signed-out' }
                    > = {
                        kind: 'signed-out',
                        retryAttempts: priorRetryAttempts + 1,
                        retryTimer: null
                    };
                    nextSignedOut.retryTimer = this._scheduleTimer(() => {
                        if (this._sessionLifecycle === nextSignedOut) {
                            nextSignedOut.retryTimer = null;
                            void this.resumeAfterSignIn();
                        }
                    }, delayMs);
                    this._transitionSessionLifecycle(nextSignedOut);
                } else {
                    this._transitionSessionLifecycle({
                        kind: 'signed-out',
                        retryAttempts: priorRetryAttempts,
                        retryTimer: null,
                        retryExhausted: true
                    });
                }
                return;
            }
            finishResume();
        })();
        if (wasSignedOut) {
            resumingState = {
                kind: 'resuming-sign-in',
                promise: run,
                roleBeforeResume,
                retryAttempts: priorRetryAttempts
            };
            this._transitionSessionLifecycle(resumingState);
        }
        return run;
    }

    captureIntegritySnapshot(): Record<string, unknown> {
        return {
            status: this.status,
            pendingSyncCount: this.pendingSyncCount,
            liveDocumentIds: this.liveDocumentIds(),
            walHealth: this._wal.health,
            walRecords: this._wal.recordsFor().map((record) => ({
                documentId: record.documentId,
                hasUpdate: walUpdateByteLength(record) > 0,
                updateBytes: walUpdateByteLength(record),
                source: record.collaborationMessage?.source ?? null,
                createdAt: record.createdAt
            })),
            adapters: [...this._adapters.values()].map((adapter) =>
                adapter.captureIntegritySnapshot()
            )
        };
    }

    probeUnauthorizedLiveWrite(): boolean {
        return this.coreAdapter?.probeUnauthorizedLiveWrite() === true;
    }

    hasLiveDocument(documentId: string): boolean {
        return this._adapters.has(documentId);
    }

    /**
     * A live socket for this document that finished its initial sync. The
     * room sends it every update, also those published over HTTP, so the
     * document needs no HTTP catch-up.
     */
    hasSyncedLiveDocument(documentId: string): boolean {
        const adapter = this._adapters.get(documentId);
        if (!adapter) {
            return false;
        }
        return (
            typeof adapter.getAccessSnapshot === 'function' &&
            adapter.getAccessSnapshot().status === 'connected'
        );
    }

    /**
     * Wait for pending room membership changes, then list the rooms this window
     * wants live but has no synced socket for.
     */
    async settleLiveDocuments(): Promise<string[]> {
        await this._syncLiveChain;
        await this._layoutJoinCatchUp;
        return [...this._desiredDocumentIds].filter(
            (documentId) => !this.hasSyncedLiveDocument(documentId)
        );
    }

    async catchUpDocuments(
        targets: Array<string | GlyphCatchUpTarget>,
        options?: {
            includeLiveDocuments?: boolean;
            matchCoreRevision?: boolean;
        }
    ): Promise<string[]> {
        const unique = new Map<string, GlyphCatchUpTarget>();
        for (const target of targets) {
            const normalized =
                typeof target === 'string' ? { documentId: target } : target;
            if (
                !normalized.documentId ||
                normalized.documentId === FONT_CORE_DOCUMENT_ID ||
                normalized.documentId === FONT_DEPS_DOCUMENT_ID ||
                (!options?.includeLiveDocuments &&
                    this._adapters.has(normalized.documentId))
            ) {
                continue;
            }
            unique.set(normalized.documentId, normalized);
        }
        const pending = [...unique.values()];
        if (!pending.length) {
            return [];
        }
        this._httpReceivingCount += 1;
        this._emitTransferActivity();
        this._options.bridge.beginDeferredAfterSync?.();
        try {
            const { assetId, websiteBaseUrl, bridge } = this._options;
            const succeeded: string[] = [];
            const failures: Error[] = [];
            const failed: CatchUpBatchFailure[] = [];
            const resolveGlyphRevision = createMicrotaskRevisionLookup(bridge);
            const runCatchUp = async (
                target: GlyphCatchUpTarget
            ): Promise<boolean> =>
                catchUpCloudDocument({
                    bridge,
                    token: this._token,
                    roomUrl: this._roomUrl,
                    websiteBaseUrl,
                    assetId,
                    documentId: target.documentId,
                    expectedRevision: target.expectedRevision,
                    ...(target.forceBody ? { forceBody: true } : {}),
                    signal: this._abortSignal,
                    resolveExpectedRevision:
                        options?.matchCoreRevision === false
                            ? undefined
                            : () => {
                                  const glyphId = target.documentId.startsWith(
                                      'glyph:'
                                  )
                                      ? target.documentId.slice('glyph:'.length)
                                      : '';
                                  if (
                                      !glyphId ||
                                      typeof bridge.listGlyphRevisionTokens !==
                                          'function'
                                  ) {
                                      return target.expectedRevision;
                                  }
                                  return resolveGlyphRevision(glyphId);
                              }
                });
            await mapPool(
                pending,
                CLOUD_GLYPH_CATCH_UP_CONCURRENCY,
                async (target) => {
                    if (this._disconnected) {
                        return;
                    }
                    try {
                        const ok = await this._withAuthRetry(() =>
                            runCatchUp(target)
                        );
                        if (ok && !this._disconnected) {
                            succeeded.push(target.documentId);
                        }
                    } catch (error) {
                        if (this._disconnected) {
                            return;
                        }
                        const failure =
                            error instanceof Error
                                ? error
                                : new Error(String(error));
                        failures.push(failure);
                        failed.push({
                            documentId: target.documentId,
                            error: failure
                        });
                    }
                }
            );
            if (this._disconnected) {
                return [];
            }
            // A glyph loaded by this catch-up applies the socket rows that
            // waited for it, in order, and the unsent rows of this window
            // that waited for its state. One of those that still does not
            // fit on the room's complete state is a real gap.
            for (const documentId of [...succeeded]) {
                this._adapters.get(documentId)?.drainDeltasHeldUntilLoaded?.();
                this._adapters
                    .get(documentId)
                    ?.applyUnsentRowsAwaitingRoomState?.();
                try {
                    this._applyWalRowsAwaitingState(documentId, {
                        final: true,
                        stage: 'catch-up'
                    });
                    this._caughtUpForWalReplay?.add(documentId);
                } catch (error) {
                    const failure =
                        error instanceof Error
                            ? error
                            : new Error(String(error));
                    succeeded.splice(succeeded.indexOf(documentId), 1);
                    failures.push(failure);
                    failed.push({ documentId, error: failure });
                }
            }
            if (failures.length) {
                // A terminal failure (gap, broken document, bad drawing)
                // wins over a transient one, so it is never retried away.
                // The error carries every target's outcome, so the caller
                // settles the others and stops only the failed documents.
                const thrown =
                    failures.find(isTerminalDocumentError) ?? failures[0];
                catchUpBatchOutcomes.set(thrown, {
                    succeeded: [...succeeded],
                    failed: [...failed]
                });
                throw thrown;
            }
            return succeeded;
        } finally {
            this._options.bridge.endDeferredAfterSync?.();
            this._httpReceivingCount = Math.max(
                0,
                this._httpReceivingCount - 1
            );
            this._emitTransferActivity();
        }
    }

    sendForwardedUpdate(
        update: Uint8Array,
        collaborationMessage?: CollaborationMessageEnvelope | null,
        documentId?: string
    ): void {
        this._sendForwarded(update, collaborationMessage, documentId);
    }

    /**
     * `sendForwardedUpdate`, returning the HTTP outbox row write when the
     * edit queued in a glyph's HTTP outbox (true once that row is durable
     * on this device), or null when it went to a socket's queue (or waits
     * for one) and its row is written by the caller.
     */
    private _sendForwarded(
        update: Uint8Array,
        collaborationMessage?: CollaborationMessageEnvelope | null,
        documentId?: string
    ): Promise<boolean> | null {
        const resolvedId = documentId || FONT_CORE_DOCUMENT_ID;
        const adapter = this._liveOrConnectingAdapter(resolvedId);
        // A glyph that still has HTTP rows keeps sending over HTTP until
        // they are out, so no edit overtakes an earlier one.
        if (adapter && !this._hasHttpBacklog(resolvedId)) {
            adapter.sendForwardedUpdate(update, collaborationMessage);
            return null;
        }
        if (resolvedId.startsWith('glyph:')) {
            if (adapter) {
                this._handSocketEditsToHttp(resolvedId);
            }
            const written = this._enqueueDependentPublish(
                resolvedId,
                update,
                collaborationMessage
            );
            this._trackDependentPublish(written);
            return written;
        }
        // No socket for this document yet: its WAL row (written by
        // `relayForwardedUpdate`) takes its place in the queue when the
        // socket's first sync requeues the WAL. Never another room's socket.
        return null;
    }

    /**
     * Send an edit made in a linked window of this font. Its place in the
     * document's queue is taken now, in the order main received it, among
     * this window's own edits; the queue sends only a prefix whose WAL rows
     * exist, so the row written next releases it.
     * Resolves false when the row is kept only in memory (storage failed).
     */
    relayForwardedUpdate(
        update: Uint8Array,
        collaborationMessage?: CollaborationMessageEnvelope | null,
        documentId?: string,
        dependsOn?: string[]
    ): Promise<boolean> {
        const resolvedId = documentId || FONT_CORE_DOCUMENT_ID;
        if (!collaborationMessage) {
            return Promise.reject(new MissingEnvelopeError(resolvedId));
        }
        if (this._isReadOnly()) {
            // A linked window's edit crossed the lock (it was made before
            // main's read-only verdict reached that window). It can't be
            // sent, so it is kept in the write-ahead log with this window's
            // own unsent edits, in arrival order: never sent, never dropped,
            // and no broken mark.
            return this._inWalOrder(resolvedId, dependsOn, async () => {
                let durable = true;
                try {
                    durable = await this._writeOutgoingRow(
                        update,
                        collaborationMessage,
                        resolvedId,
                        dependsOn
                    );
                } catch (error) {
                    if (!(error instanceof CloudWalPersistError)) {
                        throw error;
                    }
                    durable = false;
                }
                this._reportKeptEdits(this._keptEditCount());
                return durable;
            });
        }
        let httpRow: Promise<boolean> | null;
        try {
            httpRow = this._sendForwarded(
                update,
                collaborationMessage,
                documentId
            );
        } catch (error) {
            return Promise.reject(error);
        }
        if (httpRow !== null) {
            // The glyph's HTTP outbox writes its row; the relay is durable
            // only once that row is, never when it is merely queued.
            return httpRow.then((durable) => {
                recordCollabTrace('relay-sent', [], {
                    document: resolvedId,
                    socket: false,
                    durable
                });
                return durable;
            });
        }
        // The row takes its place in the document's write chain now, among
        // this window's own rows, so the WAL keeps arrival order.
        return this._inWalOrder(resolvedId, dependsOn, async () => {
            let durable = true;
            try {
                durable = await this._writeOutgoingRow(
                    update,
                    collaborationMessage,
                    resolvedId,
                    dependsOn,
                    { handToHttpIfSocketClosed: true }
                );
            } catch (error) {
                if (!(error instanceof CloudWalPersistError)) {
                    throw error;
                }
                // The WAL keeps the row in memory and retries the write; it
                // is sendable in its place. Only durability is reported.
                durable = false;
            }
            recordCollabTrace('relay-sent', [], {
                document: resolvedId,
                socket: true,
                durable
            });
            return durable;
        });
    }

    /**
     * Run `write` in `documentId`'s write chain: after every outbox write
     * of that document called before it. A row that depends on others
     * (`dependsOn`, rows of other documents) also waits for every other
     * document's writes called before it, so its dependencies are written
     * first. The place is taken synchronously, when this is called.
     */
    private _rememberAckedClientTx(
        documentId: string,
        clientTransactionId: string
    ): void {
        const key = `${documentId}\0${clientTransactionId}`;
        this._ackedClientTxKeys.add(key);
        if (this._ackedClientTxKeys.size > 2000) {
            const oldest = this._ackedClientTxKeys.values().next().value;
            if (oldest !== undefined) {
                this._ackedClientTxKeys.delete(oldest);
            }
        }
    }

    private _inWalOrder<T>(
        documentId: string,
        dependsOn: readonly string[] | undefined,
        write: () => Promise<T>
    ): Promise<T> {
        const before = dependsOn?.length
            ? Promise.all([...this._walWriteChains.values()])
            : (this._walWriteChains.get(documentId) ?? Promise.resolve());
        const turn = before.then(write);
        const tail = turn.then(
            () => undefined,
            () => undefined
        );
        this._walWriteChains.set(documentId, tail);
        void tail.then(() => {
            if (this._walWriteChains.get(documentId) === tail) {
                this._walWriteChains.delete(documentId);
            }
        });
        return turn;
    }

    disconnect(): void {
        this._disconnected = true;
        this._lifetimeAbort.abort();
        for (const timer of this._timers) {
            clearTimeout(timer);
        }
        this._timers.clear();
        this._localUpdateUnsubscribe?.();
        this._localUpdateUnsubscribe = null;
        this._documentLoadedUnsubscribe?.();
        this._documentLoadedUnsubscribe = null;
        if (this._browserOnlineHandler && typeof window !== 'undefined') {
            window.removeEventListener('online', this._browserOnlineHandler);
            this._browserOnlineHandler = null;
        }
        for (const state of [...this._transportStates.values()]) {
            if (state.kind === 'draining') {
                this._releaseDrainingResources(state);
                state.adapter.disconnect();
            } else if (state.kind === 'socket') {
                state.adapter.disconnect();
            } else if (state.kind === 'connecting') {
                this._releaseConnectingRetryTimer(state);
                state.adapter?.disconnect?.();
            }
            const outbox = this._outboxOfState(state);
            this._cancelOutboxRetryTimer(outbox);
        }
        // Unsent HTTP rows stay in the WAL and go out with the next session.
        this._transportStates.clear();
        this._sessionErrors.clear();
        this._layoutJoinCatchUp = Promise.resolve();
        // They stay in the WAL; the next session replays them.
        this._walRowsAwaitingState.clear();
        this._desiredDocumentIds.clear();
        this._reportedConnected = false;
        this._readyOnce = false;
        this._readyBarrierState = { kind: 'idle' };
        this._transitionWalLoad({ kind: 'stopped' });
        this._httpReceivingCount = 0;
        this._httpPublishActive = 0;
        this._httpPublishInFlight.clear();
        this._httpEnqueueInFlight.clear();
        this._notifyHttpFlushWaiters();
        this._notifyTransportSyncWaiters();
        this._lastEmittedTransferActivity = 'idle';
        const pendingWalWrites = [...this._walWriteChains.values()];
        if (pendingWalWrites.length) {
            void Promise.allSettled(pendingWalWrites).then(() => {
                this._wal.close?.();
            });
        } else {
            this._wal.close?.();
        }
    }

    destroy(): void {
        this.disconnect();
    }

    async replayPendingOfflinePublishes(): Promise<void> {
        await this._replayPendingHttpWal({ includeLiveAdapters: true });
        await this.flushPendingHttpPublishes();
    }

    private _notifyHttpFlushWaiters(): void {
        if (!this._httpFlushWaiters.size) {
            return;
        }
        const waiters = [...this._httpFlushWaiters];
        this._httpFlushWaiters.clear();
        for (const wake of waiters) {
            wake();
        }
    }

    private _notifyTransportSyncWaiters(): void {
        if (!this._transportSyncWaiters.size) {
            return;
        }
        const waiters = [...this._transportSyncWaiters];
        this._transportSyncWaiters.clear();
        for (const wake of waiters) {
            wake();
        }
    }

    /**
     * Resolves once every glyph's HTTP outbox is empty, or stopped at a
     * refused row (that error is on the status). A head waiting for its
     * retry still counts as pending.
     */
    async flushPendingHttpPublishes(): Promise<void> {
        while (
            !this._disconnected &&
            !this._signedOut &&
            !this._accessRevoked &&
            !this._isReadOnly()
        ) {
            const inFlight = [
                ...this._httpEnqueueInFlight,
                ...this._httpPublishInFlight
            ];
            if (inFlight.length) {
                await Promise.all(
                    inFlight.map((p) => p.catch(() => undefined))
                );
                continue;
            }
            let waiting = false;
            for (const state of this._transportStates.values()) {
                const outbox = this._outboxOfState(state);
                if (outbox && outbox.packets.length > 0 && !outbox.halted) {
                    waiting = true;
                    break;
                }
            }
            if (!waiting) {
                return;
            }
            await new Promise<void>((resolve) => {
                this._httpFlushWaiters.add(resolve);
            });
        }
    }

    private _trackDependentPublish(pending: Promise<unknown>): void {
        const tracked = pending.then(
            () => undefined,
            () => undefined
        );
        this._httpEnqueueInFlight.add(tracked);
        void tracked.then(() => {
            this._httpEnqueueInFlight.delete(tracked);
        });
    }

    /**
     * Keep a held burst (not sent yet) in the device outbox, replacing the
     * burst's earlier row `replaceId`. A tab closed mid-burst sends it on
     * the next open, like any unsent edit.
     */
    stageHeldUpdate(
        update: Uint8Array,
        collaborationMessage: CollaborationMessageEnvelope,
        documentId: string,
        replaceId?: string | null
    ): Promise<boolean> {
        return this._inWalOrder(documentId, undefined, async () => {
            try {
                const ok = await this._writeOutgoingRow(
                    update,
                    collaborationMessage,
                    documentId,
                    undefined,
                    { staged: true }
                );
                if (ok && replaceId) {
                    await this._dropStagedRow(documentId, replaceId);
                }
                return ok;
            } catch (error) {
                if (error instanceof CloudWalPersistError && replaceId) {
                    // The new merged row is already held in WAL memory; drop
                    // the superseded row so both do not stay queued/recovered.
                    await this._dropStagedRow(documentId, replaceId).catch(
                        () => undefined
                    );
                }
                throw error;
            }
        });
    }

    /** Drop a held burst's row once its merged row is in the outbox. */
    dropStagedUpdate(
        documentId: string,
        clientTransactionId: string
    ): Promise<void> {
        return this._inWalOrder(documentId, undefined, () =>
            this._dropStagedRow(documentId, clientTransactionId)
        );
    }

    private async _dropStagedRow(
        documentId: string,
        clientTransactionId: string
    ): Promise<void> {
        await this._ensureWalLoaded();
        await this._wal.acknowledgeMany(this._options.assetId, documentId, [
            clientTransactionId
        ]);
        this._emitPendingSyncCount();
    }

    /**
     * Write an outgoing row into the device outbox, in its document's write
     * chain (see `_walWriteChains`).
     */
    persistOutgoingUpdate(
        update: Uint8Array,
        collaborationMessage?: CollaborationMessageEnvelope | null,
        documentId?: string,
        dependsOn?: string[]
    ): Promise<boolean> {
        const resolvedId = documentId || FONT_CORE_DOCUMENT_ID;
        const hadSocket =
            this._liveOrConnectingAdapter(resolvedId) !== undefined;
        return this._inWalOrder(resolvedId, dependsOn, () =>
            this._writeOutgoingRow(
                update,
                collaborationMessage,
                documentId,
                dependsOn,
                { handToHttpIfSocketClosed: hadSocket }
            )
        );
    }

    private _findWalRecord(
        documentId: string,
        clientTransactionId: string
    ): CloudWalRecord | undefined {
        if (typeof this._wal.getRecord === 'function') {
            return this._wal.getRecord({
                assetId: this._options.assetId,
                documentId,
                clientTransactionId
            });
        }
        return this._wal
            .recordsFor(documentId)
            .find(
                (record) => record.clientTransactionId === clientTransactionId
            );
    }

    /** One outbox row write; callers hold the document's chain turn. */
    private async _writeOutgoingRow(
        update: Uint8Array,
        collaborationMessage?: CollaborationMessageEnvelope | null,
        documentId?: string,
        dependsOn?: string[],
        options: { staged?: boolean; handToHttpIfSocketClosed?: boolean } = {}
    ): Promise<boolean> {
        if (!update?.length) {
            return false;
        }
        if (!collaborationMessage) {
            // A row without an envelope could never be sent in order.
            throw new MissingEnvelopeError(documentId || FONT_CORE_DOCUMENT_ID);
        }
        // The packet waits in its queue for this row. A WAL that could not
        // open still takes it: the row is kept in memory, sendable in its
        // place, and written again when storage recovers; never skipped.
        // A session closed meanwhile (the font closed right after the edit)
        // still writes it: the WAL is this device's copy, the next session
        // sends it.
        await this._ensureWalLoaded();
        const messageKey = collaborationMessageKey(collaborationMessage);
        // An envelope no lossless step fits still gets its row, with the
        // envelope as it came: the packet is never dropped. The document is
        // marked broken and the caller gets the error.
        const { message: walMessage, tooLarge } = fitEnvelopeForWal(
            collaborationMessage,
            documentId || FONT_CORE_DOCUMENT_ID
        );
        try {
            const resolvedDocumentId = documentId || FONT_CORE_DOCUMENT_ID;
            if (
                !options.staged &&
                (this._ackedClientTxKeys.has(
                    `${resolvedDocumentId}\0${messageKey}`
                ) ||
                    this._wal.isAcknowledged?.({
                        assetId: this._options.assetId,
                        documentId: resolvedDocumentId,
                        clientTransactionId: messageKey
                    }))
            ) {
                return true;
            }
            const existing = this._findWalRecord(
                resolvedDocumentId,
                messageKey
            );
            const clientTransactionId =
                existing?.clientTransactionId || messageKey;
            const walKey = {
                assetId: this._options.assetId,
                documentId: existing?.documentId || resolvedDocumentId,
                clientTransactionId
            };
            // Mark staged BEFORE `wal.append()` so `append()`'s synchronous
            // `_records.set()` + `_emitChange()` cannot expose an unmerged
            // burst row to outbound flushers or reconnect replays.
            if (options.staged) {
                this._wal.holdStaged(walKey);
            }
            try {
                await this._wal.append({
                    assetId: this._options.assetId,
                    documentId: walKey.documentId,
                    clientTransactionId,
                    dependsOn: dependsOn || existing?.dependsOn || [],
                    updateBytes: update,
                    collaborationMessage: walMessage,
                    collaborationMetadata: collaborationMessage.metadata,
                    revisionObligations: existing?.revisionObligations || [],
                    state: 'applied',
                    createdAt: existing?.createdAt || Date.now(),
                    attempts: existing?.attempts || 0
                });
            } catch (appendError) {
                if (
                    options.staged &&
                    !(appendError instanceof CloudWalPersistError)
                ) {
                    this._wal.releaseStaged(walKey);
                }
                throw appendError;
            }
            if (!options.staged) {
                this._wal.releaseStaged(walKey);
            }
            this._emitPendingSyncCount();
            if (tooLarge) {
                this._options.bridge.markDocumentBroken?.(
                    resolvedDocumentId,
                    tooLarge
                );
                throw tooLarge;
            }
            this._notifyOutgoingRowWritten(resolvedDocumentId, options);
            pushCollabIntegrityEvent('persist-outgoing', {
                documentId: documentId || FONT_CORE_DOCUMENT_ID,
                bytes: update.length,
                clientTransactionId,
                dependsOn: dependsOn || []
            });
            return true;
        } catch (error) {
            if (error === tooLarge) {
                throw error;
            }
            console.warn(
                'CloudLiveSession: write-ahead persist failed before send:',
                error
            );
            if (error instanceof CloudWalPersistError) {
                // The WAL kept the row in memory and retries the write, so
                // the packet stays sendable; the caller still reports it.
                const resolvedDocumentId = documentId || FONT_CORE_DOCUMENT_ID;
                if (!options.staged) {
                    this._wal.releaseStaged({
                        assetId: this._options.assetId,
                        documentId: resolvedDocumentId,
                        clientTransactionId: messageKey
                    });
                }
                this._emitPendingSyncCount();
                if (tooLarge) {
                    this._options.bridge.markDocumentBroken?.(
                        resolvedDocumentId,
                        tooLarge
                    );
                    throw tooLarge;
                }
                this._notifyOutgoingRowWritten(resolvedDocumentId, options);
                throw error;
            }
            throw error;
        }
    }

    private _notifyOutgoingRowWritten(
        resolvedDocumentId: string,
        options: { staged?: boolean; handToHttpIfSocketClosed?: boolean }
    ): void {
        if (options.staged) {
            // A staged row waits for its burst; nothing is sent yet.
            return;
        }
        const state = this._transportStates.get(resolvedDocumentId);
        const adapter = this._liveAdapterOfState(state);
        if (adapter) {
            adapter.noteOutboundWalReady?.();
        } else if (
            options.handToHttpIfSocketClosed &&
            !this._disconnected &&
            resolvedDocumentId.startsWith('glyph:') &&
            !(state?.kind === 'connecting' && state.adapter !== null)
        ) {
            // The glyph's socket closed while this WAL write was in flight:
            // hand its unsent rows to HTTP so none strand.
            this._queueWalRowsForHttp(new Set([resolvedDocumentId]));
        }
    }

    async persistMutationIntents(
        documentIds: string[],
        _intentBytes?: Uint8Array | null
    ): Promise<boolean> {
        if (!documentIds.length) {
            return false;
        }
        try {
            await this._wal.verifyWritable();
            return true;
        } catch (error) {
            console.warn(
                'CloudLiveSession: mutation intent WAL probe failed:',
                error
            );
            return false;
        }
    }

    async waitForGlyphAndDepsDurability(): Promise<{
        durable: boolean;
        reason?: string;
        pendingCount: number;
    }> {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            return {
                durable: false,
                reason: 'offline',
                pendingCount: this.pendingSyncCount
            };
        }
        await this.flushPendingHttpPublishes();
        for (const [documentId, adapter] of this._adapters) {
            if (documentId === FONT_CORE_DOCUMENT_ID) {
                continue;
            }
            if (typeof adapter.waitUntilDurable === 'function') {
                await adapter.waitUntilDurable();
            }
        }
        return {
            durable: this.pendingSyncCount === 0,
            reason: this.pendingSyncCount === 0 ? undefined : 'pending-ack',
            pendingCount: this.pendingSyncCount
        };
    }

    async syncLiveDocumentIds(documentIds: string[]): Promise<void> {
        const run = this._syncLiveChain.then(() =>
            this._applyLiveDocumentIds(documentIds)
        );
        this._syncLiveChain = run.then(
            () => undefined,
            () => undefined
        );
        return run;
    }

    private _hasLiveCoreAndDeps(): boolean {
        return (
            this._adapters.has(FONT_CORE_DOCUMENT_ID) &&
            this._adapters.has(FONT_DEPS_DOCUMENT_ID)
        );
    }

    private async _applyLiveDocumentIds(documentIds: string[]): Promise<void> {
        if (this._disconnected) {
            return;
        }
        const desired = new Set<string>([
            FONT_CORE_DOCUMENT_ID,
            FONT_DEPS_DOCUMENT_ID,
            // Room layout 2: features, catalog and kerning rooms stay live
            // like core and deps.
            ...(this._options.bridge.layoutDocumentIds?.() ?? []),
            // Old rooms of a rebase stay live while held, so edits that
            // reach them late are carried over.
            ...(this._options.bridge.retiredLayoutDocumentIds?.() ?? []),
            ...requestedLiveGlyphDocumentIds(
                documentIds,
                this._keepRequestedGlyphSockets
            )
        ]);
        const membershipUnchanged =
            desired.size === this._desiredDocumentIds.size &&
            [...desired].every((documentId) =>
                this._desiredDocumentIds.has(documentId)
            ) &&
            [...desired].every((documentId) => this._adapters.has(documentId));
        if (membershipUnchanged) {
            return;
        }
        const infrastructureAlreadyLive = this._hasLiveCoreAndDeps();
        this._desiredDocumentIds = desired;
        for (const documentId of desired) {
            // Wanted again while it waited for its acknowledgements: it
            // simply stays open.
            this._cancelGlyphSocketDrain(documentId);
        }
        const droppedGlyphIds = new Set<string>();
        for (const [documentId, state] of [...this._transportStates]) {
            if (desired.has(documentId)) {
                continue;
            }
            if (state.kind === 'socket') {
                if (
                    this._drainGlyphSocketBeforeClose(documentId, state.adapter)
                ) {
                    continue;
                }
                state.adapter.disconnect();
                const hadError = state.errorDetail !== undefined;
                this._dropSocketToHttpOrIdle(documentId, state.pendingOutbox);
                if (hadError || this._sessionErrors.has(documentId)) {
                    this._sessionErrors.delete(documentId);
                    this._notifyAfterErrorCleared();
                }
                if (documentId.startsWith('glyph:')) {
                    droppedGlyphIds.add(documentId);
                }
            } else if (state.kind === 'connecting') {
                this._releaseConnectingRetryTimer(state);
                if (state.adapter === null) {
                    const hadError = state.errorDetail !== undefined;
                    this._dropSocketToHttpOrIdle(
                        documentId,
                        state.pendingOutbox
                    );
                    if (hadError || this._sessionErrors.has(documentId)) {
                        this._sessionErrors.delete(documentId);
                        this._notifyAfterErrorCleared();
                    }
                }
            } else if (state.kind === 'errored' && !state.errorKey) {
                this._clearDocumentError(documentId);
            }
        }
        for (const key of [...this._sessionErrors.keys()]) {
            if (
                key !== READY_BARRIER_ERROR_KEY &&
                key !== WRITE_ACCESS_ERROR_KEY &&
                !key.startsWith('http:') &&
                !desired.has(key)
            ) {
                this._clearDocumentError(key);
            }
        }
        if (droppedGlyphIds.size) {
            // Edits the closed socket had not confirmed go out over HTTP,
            // queued now so no later edit of that glyph overtakes them.
            this._queueWalRowsForHttp(droppedGlyphIds);
        }
        this._notifyTransportSyncWaiters();
        if (!this._adapters.has(FONT_CORE_DOCUMENT_ID)) {
            await this._connectDocument(FONT_CORE_DOCUMENT_ID);
            if (this._disconnected) {
                return;
            }
        }
        const pending: Promise<void>[] = [];
        const joinedLayoutRooms: string[] = [];
        for (const documentId of desired) {
            if (
                documentId === FONT_CORE_DOCUMENT_ID ||
                this._adapters.has(documentId)
            ) {
                continue;
            }
            const joinedLayoutRoom =
                infrastructureAlreadyLive && isLayoutDocumentId(documentId);
            if (joinedLayoutRoom) {
                joinedLayoutRooms.push(documentId);
            }
            pending.push(
                this._connectDocument(documentId, {
                    loadRoomState: joinedLayoutRoom
                })
            );
        }
        await Promise.all(pending);
        if (this._disconnected) {
            return;
        }
        this._options.onSocketsReady?.();
        if (infrastructureAlreadyLive) {
            this._clearNonCoreRebaselineFlags();
            // `_connectDocument(..., { loadRoomState: true })` already fetched
            // `/state` via `bootstrapMode: 'if-present'`. Only fall back to
            // HTTP catch-up when an adapter did not bootstrap its room state.
            const unbootstrappedLayoutRooms = joinedLayoutRooms.filter((id) => {
                const adapter = this._adapters.get(id);
                return !!adapter && adapter.didBootstrapRoomState?.() !== true;
            });
            if (unbootstrappedLayoutRooms.length) {
                this._catchUpJoinedLayoutRooms(unbootstrappedLayoutRooms);
            }
            return;
        }
        this._options.onConnectionStatus?.(
            'syncing',
            'Live catch-up after HTTP hydrate'
        );
        await this._runSessionReadyBarrier();
    }

    private _clearNonCoreRebaselineFlags(): void {
        for (const [documentId, adapter] of this._adapters) {
            if (documentId === FONT_CORE_DOCUMENT_ID) {
                continue;
            }
            adapter.clearVisibleRebaselineNeeded?.();
        }
    }

    private _bindDependentPublishHook(): void {
        const bridge = this._options.bridge;
        if (typeof bridge?.onLocalUpdate !== 'function') {
            return;
        }
        const handler = (
            update: Uint8Array,
            collaborationMessage?: CollaborationMessageEnvelope | null,
            _entries?: unknown,
            documentId?: string
        ): void => {
            if (!documentId || !documentId.startsWith('glyph:')) {
                return;
            }
            // A glyph with a socket sends over it, unless it still has HTTP
            // rows: then this edit queues behind them, so the room gets the
            // glyph's edits over one channel, in order (the socket leaves
            // it to this outbox, see `routesOutboundOverHttp`).
            if (this._liveOrConnectingAdapter(documentId)) {
                if (!this._hasHttpBacklog(documentId)) {
                    return;
                }
                const backlog =
                    this._outboxOfState(this._transportStates.get(documentId))
                        ?.packets.length ?? 0;
                const handedOver = this._handSocketEditsToHttp(documentId);
                recordCollabTrace('http-backlog-routes-local-edit', [], {
                    document: documentId,
                    backlog,
                    handedOver
                });
            }
            // Every update of this glyph's document goes out, whatever its
            // envelope names: its bytes changed the document.
            this._trackDependentPublish(
                this._enqueueDependentPublish(
                    documentId,
                    update,
                    collaborationMessage
                )
            );
        };
        bridge.onLocalUpdate(handler, { cloud: true });
        this._localUpdateUnsubscribe = () => {
            bridge.offLocalUpdate?.(handler);
        };
    }

    /**
     * A glyph that becomes loaded here, by any path (a catch-up, a sparse
     * hydrate, a residency change), applies this window's unsent rows that
     * waited for its state, in WAL order, at once. The load may predate the
     * room's newest rows, so a row that still does not fit keeps waiting.
     */
    private _bindDocumentLoadedHook(): void {
        this._documentLoadedUnsubscribe = subscribeDocumentLoaded(
            this._options.bridge,
            (documentId) => {
                if (
                    this._disconnected ||
                    !this._walRowsAwaitingState.has(documentId)
                ) {
                    return;
                }
                this._applyWalRowsAwaitingState(documentId, {
                    final: false,
                    stage: 'document-loaded'
                });
            }
        );
    }

    /**
     * True while `documentId` still has HTTP rows to send: every edit of it,
     * this window's included, queues behind them in its HTTP outbox. Its
     * socket sends nothing new until they are out.
     */
    routesOutboundOverHttp(documentId: string): boolean {
        return (
            documentId.startsWith('glyph:') && this._hasHttpBacklog(documentId)
        );
    }

    /**
     * Before an edit of a glyph with a socket queues in its HTTP outbox, the
     * edits the socket still holds unacknowledged queue there first, in send
     * order (rows the outbox has are skipped). A replay builds the backlog
     * from WAL rows already written; an older edit whose row was still
     * being written, or that waits on a closed socket, would otherwise
     * reach the room after the newer one sent over HTTP. The socket keeps
     * its copies; the room takes the second one as a duplicate.
     */
    private _handSocketEditsToHttp(documentId: string): number {
        const state = this._transportStates.get(documentId);
        const adapter = this._liveOrConnectingAdapter(documentId);
        const outbox = this._outboxOfState(state);
        if (!adapter || !outbox) {
            return 0;
        }
        const queued = new Set(
            outbox.packets.map((packet) => packet.clientTransactionId)
        );
        let handedOver = 0;
        for (const packet of adapter.unacknowledgedOutboundPackets?.() ?? []) {
            if (!packet.update?.length) {
                continue;
            }
            if (!packet.collaborationMessage) {
                throw new MissingEnvelopeError(documentId);
            }
            const id = collaborationMessageKey(packet.collaborationMessage);
            if (queued.has(id)) {
                continue;
            }
            queued.add(id);
            handedOver += 1;
            this._trackDependentPublish(
                this._enqueueDependentPublish(
                    documentId,
                    packet.update,
                    packet.collaborationMessage
                )
            );
        }
        return handedOver;
    }

    private async _ensureWalLoaded(retryAttempts?: number): Promise<void> {
        const current = this._walLoadState;
        if (current.kind === 'loaded' || current.kind === 'stopped') {
            return;
        }
        if (current.kind === 'loading') {
            await current.promise;
            return;
        }
        const attempts =
            retryAttempts ??
            (current.kind === 'retry-scheduled' ? current.attempts : 0);
        const existingTimer =
            current.kind === 'retry-scheduled' ? current.timer : null;
        let loadPromise: Promise<void>;
        loadPromise = this._wal
            .load(this._options.assetId)
            .then(() => {
                if (
                    this._walLoadState.kind === 'loading' &&
                    this._walLoadState.promise === loadPromise
                ) {
                    this._transitionWalLoad({ kind: 'loaded' });
                }
            })
            .catch((error) => {
                console.warn(
                    'CloudLiveSession: write-ahead log is unavailable:',
                    error
                );
                if (
                    this._disconnected ||
                    this._walLoadState.kind === 'stopped'
                ) {
                    return;
                }
                if (
                    this._walLoadState.kind !== 'loading' ||
                    this._walLoadState.promise !== loadPromise
                ) {
                    return;
                }
                // A failed open must not lock editing for the session.
                if (existingTimer !== null) {
                    this._transitionWalLoad({
                        kind: 'retry-scheduled',
                        attempts,
                        timer: existingTimer
                    });
                    return;
                }
                const delay = Math.min(
                    60_000,
                    1_000 * 2 ** Math.min(attempts, 6)
                );
                const nextAttempts = attempts + 1;
                const timer = this._scheduleTimer(() => {
                    if (
                        this._walLoadState.kind !== 'retry-scheduled' ||
                        this._walLoadState.timer !== timer
                    ) {
                        return;
                    }
                    const nextRetryAttempts = this._walLoadState.attempts;
                    this._transitionWalLoad({ kind: 'idle' });
                    void this._ensureWalLoaded(nextRetryAttempts).then(
                        async () => {
                            if (this._disconnected || !this._wal.isLoaded) {
                                return;
                            }
                            this._emitPendingSyncCount();
                            if (this._wal.pendingCount > 0) {
                                if (this._isReadOnly()) {
                                    this._reportKeptEdits(
                                        this._keptEditCount()
                                    );
                                    return;
                                }
                                for (const adapter of this._allAdapters()) {
                                    if (
                                        typeof adapter.restoreLoadedWalOutbox ===
                                        'function'
                                    ) {
                                        await adapter
                                            .restoreLoadedWalOutbox()
                                            .catch(() => undefined);
                                    } else {
                                        adapter.noteOutboundWalReady?.();
                                    }
                                }
                                if (this._disconnected) {
                                    return;
                                }
                                void this._replayPendingHttpWal({
                                    includeLiveAdapters: false
                                }).catch(() => undefined);
                            }
                        }
                    );
                }, delay);
                if (timer !== null) {
                    this._transitionWalLoad({
                        kind: 'retry-scheduled',
                        attempts: nextAttempts,
                        timer
                    });
                } else {
                    this._transitionWalLoad({ kind: 'idle' });
                }
            });
        this._transitionWalLoad({
            kind: 'loading',
            promise: loadPromise,
            attempts,
            retryTimer: existingTimer
        });
        await loadPromise;
    }

    /** Explicit lifecycle state for shared room-token refreshes. */
    private _credentialRefreshState: CredentialRefreshState = {
        kind: 'idle',
        fetchedAt: 0
    };

    /** Read-only view of the room-token credential refresh lifecycle. */
    get credentialRefreshState(): CredentialRefreshState {
        return this._credentialRefreshState;
    }

    /** Compatibility projections over `_credentialRefreshState` for tests/probes. */
    private get _credentialsFetchedAt(): number {
        return this._credentialRefreshState.fetchedAt;
    }

    private set _credentialsFetchedAt(fetchedAt: number) {
        this._credentialRefreshState.fetchedAt = fetchedAt;
    }

    /**
     * A fresh room token for the session. Every socket asks when it
     * reconnects, and all of them reconnect at once (their shared token
     * expires, or the network drops): they share one request, and a token
     * fetched in the last 30 seconds that has not expired is reused, so a
     * reconnect costs one website request instead of one per room. `force`
     * (the room refused the current token) never reuses it, and if an
     * in-flight request resolves with the same rejected `staleToken`, one
     * bounded follow-up fetch runs so callers do not halt on the stale token.
     */
    private async _refreshCredentialsOnce(
        options: { force?: boolean; staleToken?: string } = {}
    ): Promise<boolean> {
        if (this._disconnected || !this._options.refreshCredentials) {
            return false;
        }
        if (this._credentialRefreshState.kind === 'refreshing') {
            const inFlight = this._credentialRefreshState;
            if (options.force && options.staleToken) {
                inFlight.staleTokens.add(options.staleToken);
            }
            const result = await inFlight.promise;
            if (
                options.force &&
                options.staleToken &&
                result &&
                this._token === options.staleToken &&
                !this._disconnected &&
                !this._signedOut &&
                !this._accessRevoked
            ) {
                return await this._startCredentialRefresh(options.staleToken);
            }
            return result;
        }
        if (
            options.staleToken &&
            this._token !== options.staleToken &&
            canReuseRoomToken(this._token)
        ) {
            return true;
        }
        const now = Date.now();
        if (
            !options.force &&
            this._credentialRefreshState.fetchedAt > 0 &&
            now - this._credentialRefreshState.fetchedAt <
                CREDENTIAL_REUSE_MS &&
            roomTokenExpiresAt(this._token) > now + CREDENTIAL_REUSE_MS
        ) {
            return true;
        }
        return await this._startCredentialRefresh(options.staleToken);
    }

    private _startCredentialRefresh(staleToken?: string): Promise<boolean> {
        if (this._credentialRefreshState.kind === 'refreshing') {
            if (staleToken) {
                this._credentialRefreshState.staleTokens.add(staleToken);
            }
            return this._credentialRefreshState.promise;
        }
        const priorFetchedAt = this._credentialRefreshState.fetchedAt;
        const staleTokens = new Set<string>();
        if (staleToken) {
            staleTokens.add(staleToken);
        }
        const refreshingState: Extract<
            CredentialRefreshState,
            { kind: 'refreshing' }
        > = {
            kind: 'refreshing',
            promise: null as unknown as Promise<boolean>,
            tokenAtStart: this._token,
            staleTokens,
            fetchedAt: priorFetchedAt
        };
        const run = this._fetchFreshCredentials().finally(() => {
            if (this._credentialRefreshState === refreshingState) {
                this._credentialRefreshState = {
                    kind: 'idle',
                    fetchedAt: refreshingState.fetchedAt
                };
            }
        });
        refreshingState.promise = run;
        this._credentialRefreshState = refreshingState;
        return run;
    }

    private async _fetchFreshCredentials(): Promise<boolean> {
        if (this._disconnected || !this._options.refreshCredentials) {
            return false;
        }
        try {
            const next = await this._options.refreshCredentials();
            if (this._disconnected || !next?.token || !next?.roomUrl) {
                return false;
            }
            const previousRole = this._currentTokenRole();
            this._token = next.token;
            this._roomUrl = next.roomUrl;
            this._credentialsFetchedAt = Date.now();
            this._notifyHttpFlushWaiters();
            if (
                previousRole !== 'viewer' &&
                this._currentTokenRole() === 'viewer' &&
                !this._writeAccessLost
            ) {
                void this.keepUnsentEditsAfterWriteAccessLost();
            }
            return true;
        } catch (error) {
            if (this._disconnected) {
                return false;
            }
            console.warn('CloudLiveSession: credential refresh failed:', error);
            if (isSignedOutCloudCredentialError(error)) {
                if (
                    this._sessionLifecycle.kind !== 'disconnected' &&
                    this._sessionLifecycle.kind !== 'access-revoked'
                ) {
                    this._transitionSessionLifecycle({
                        kind: 'signed-out',
                        retryAttempts: 0,
                        retryTimer: null
                    });
                }
                this._haltSessionOnAuthStop();
                for (const adapter of this._allAdapters()) {
                    adapter.markSignedOut?.();
                }
                throw error;
            }
            if (isForbiddenCloudCredentialError(error)) {
                this.markAccessRevoked(
                    subscriptionLapsedCredentialDetail(error) ?? undefined
                );
                throw error;
            }
            if (isDeletedCloudCredentialError(error)) {
                this.markAccessRevoked(CLOUD_ASSET_DELETED_MESSAGE);
                throw error;
            }
            return false;
        }
    }

    /** This document's HTTP outbox, created on first use. */
    private _httpOutbox(documentId: string): HttpDocumentOutbox {
        const state = this._transportStates.get(documentId);
        const existing = this._outboxOfState(state);
        if (existing) {
            return existing;
        }
        const outbox = createHttpDocumentOutbox();
        if (state && state.kind !== 'http') {
            state.pendingOutbox = outbox;
        } else {
            this._transportStates.set(documentId, { kind: 'http', outbox });
        }
        return outbox;
    }

    /** True while this glyph still has HTTP rows to send; new ones queue behind. */
    private _hasHttpBacklog(documentId: string): boolean {
        return (
            (this._outboxOfState(this._transportStates.get(documentId))?.packets
                .length ?? 0) > 0
        );
    }

    /**
     * Queue one edit of a glyph without a socket. Its place in the glyph's
     * ordered outbox is taken synchronously, before any await, so edits keep
     * the order they were made in; the WAL row is written next, and the
     * outbox sends only a written head. The row is written in the
     * document's write chain (`_walWriteChains`), so it keeps call order
     * with every other outbox write of that document. Resolves true once
     * the row is durable on this device, false when it is kept only in the
     * WAL's memory or another call of the same transaction writes it.
     */
    private async _enqueueDependentPublish(
        documentId: string,
        update: Uint8Array,
        collaborationMessage?: CollaborationMessageEnvelope | null
    ): Promise<boolean> {
        if (!update?.length) {
            return false;
        }
        if (!collaborationMessage) {
            throw new MissingEnvelopeError(documentId);
        }
        const packet = this._queueHttpPacket(
            documentId,
            update,
            collaborationMessage,
            null
        );
        if (!packet) {
            return false;
        }
        let durable: boolean;
        try {
            durable = await this._inWalOrder(documentId, undefined, () =>
                this._writeHttpOutboxRow(documentId, packet)
            );
        } catch (error) {
            if (!packet.written && !this._disconnected) {
                const outbox = this._httpOutboxes.get(documentId);
                if (outbox && !outbox.halted) {
                    this._haltHttpOutbox(
                        documentId,
                        outbox,
                        error instanceof Error
                            ? error
                            : new Error(String(error))
                    );
                }
            }
            throw error;
        }
        this._pumpHttpPublishQueue();
        return durable;
    }

    /** Append to the glyph's outbox; null when that transaction is queued. */
    private _queueHttpPacket(
        documentId: string,
        update: Uint8Array,
        collaborationMessage: CollaborationMessageEnvelope,
        walRecord: CloudWalRecord | null
    ): HttpOutboxPacket | null {
        if (this._isReadOnly()) {
            throw new CloudReadOnlyError(documentId);
        }
        const clientTransactionId =
            collaborationMessageKey(collaborationMessage);
        const outbox = this._httpOutbox(documentId);
        if (
            outbox.packets.some(
                (packet) => packet.clientTransactionId === clientTransactionId
            )
        ) {
            return null;
        }
        // When `walRecord` is null (live edit via `_enqueueDependentPublish`),
        // keep `written: false` until `_writeHttpOutboxRow` runs inside
        // `_inWalOrder(documentId, ...)` so `_pumpHttpPublishQueue` cannot
        // publish and acknowledge a pre-existing staged row while
        // `persistOutgoingUpdate`'s `_writeOutgoingRow` is still pending and
        // would otherwise re-append the row after ack.
        const packet: HttpOutboxPacket = {
            clientTransactionId,
            update,
            collaborationMessage,
            seq: null,
            partSeqs: null,
            walRecord,
            written: !!walRecord
        };
        outbox.packets.push(packet);
        this._emitTransferActivity();
        return packet;
    }

    /**
     * Write the packet's WAL row. A row the store refused (or a WAL that
     * could not open) stays in the WAL's memory and is written again when
     * storage recovers, so the packet may be sent in its place; everything
     * queued after it waits until this row exists.
     */
    private async _writeHttpOutboxRow(
        documentId: string,
        packet: HttpOutboxPacket
    ): Promise<boolean> {
        if (!packet.written) {
            // Written even when the session closed meanwhile; the next
            // session sends it.
            await this._ensureWalLoaded();
            if (
                this._ackedClientTxKeys.has(
                    `${documentId}\0${packet.clientTransactionId}`
                ) ||
                this._wal.isAcknowledged?.({
                    assetId: this._options.assetId,
                    documentId,
                    clientTransactionId: packet.clientTransactionId
                })
            ) {
                const outbox = this._outboxOfState(
                    this._transportStates.get(documentId)
                );
                if (outbox) {
                    const index = outbox.packets.indexOf(packet);
                    if (index >= 0) {
                        outbox.packets.splice(index, 1);
                        this._retireEmptyOutbox(documentId, outbox);
                        this._notifyHttpFlushWaiters();
                        this._emitTransferActivity();
                    }
                }
                return true;
            }
            const existing = this._findWalRecord(
                documentId,
                packet.clientTransactionId
            );
            if (existing) {
                this._wal.releaseStaged({
                    assetId: this._options.assetId,
                    documentId,
                    clientTransactionId: packet.clientTransactionId
                });
                packet.walRecord = existing;
                packet.written = true;
                this._notifyHttpFlushWaiters();
                return this._wal.health === 'ready';
            }
            const { message: fittedMessage, tooLarge } = fitEnvelopeForWal(
                packet.collaborationMessage,
                documentId
            );
            if (!tooLarge) {
                packet.collaborationMessage = fittedMessage;
                packet.envelopeFitted = true;
            }
            const record: CloudWalRecord = {
                assetId: this._options.assetId,
                documentId,
                clientTransactionId: packet.clientTransactionId,
                updateBytes: packet.update,
                // Oversized envelopes keep their row as they came; the
                // publish refuses them and halts this document's outbox.
                collaborationMessage: fittedMessage,
                createdAt: Date.now(),
                attempts: 0,
                state: 'applied'
            };
            let durable = true;
            try {
                await this._wal.append(record);
            } catch (error) {
                if (!(error instanceof CloudWalPersistError)) {
                    throw error;
                }
                console.warn(
                    'CloudLiveSession: HTTP WAL row kept in memory until storage recovers:',
                    error
                );
                durable = false;
            }
            packet.walRecord = record;
            packet.written = true;
            this._notifyHttpFlushWaiters();
            this._emitPendingSyncCount();
            return durable;
        }
        // Its row came from the WAL: durable unless rows wait in memory.
        return this._wal.health === 'ready';
    }

    /**
     * Each glyph sends one publish at a time: always the head of its outbox,
     * so the room gets its rows in order and never a later one first.
     * Different glyphs publish side by side.
     */
    private _pumpHttpPublishQueue(): void {
        if (
            this._disconnected ||
            this._isReadOnly() ||
            this._signedOut ||
            this._accessRevoked
        ) {
            return;
        }
        for (const [documentId, state] of this._transportStates) {
            if (this._httpPublishActive >= CLOUD_GLYPH_PUBLISH_CONCURRENCY) {
                break;
            }
            const outbox = this._outboxOfState(state);
            if (
                !outbox ||
                outbox.phase.kind !== 'idle' ||
                !outbox.packets.length ||
                !outbox.packets[0].written
            ) {
                continue;
            }
            this._transitionHttpOutboxPhase(outbox, {
                kind: 'sending',
                attempts: outbox.phase.attempts,
                refreshed: outbox.phase.refreshed,
                lastRefreshedToken: outbox.phase.lastRefreshedToken
            });
            this._httpPublishActive += 1;
            let running: Promise<void>;
            running = this._publishHttpHead(documentId, outbox)
                .catch((error) => {
                    this._haltHttpOutbox(
                        documentId,
                        outbox,
                        error instanceof Error
                            ? error
                            : new Error(String(error))
                    );
                })
                .finally(() => {
                    if (outbox.phase.kind === 'sending') {
                        this._transitionHttpOutboxPhase(outbox, {
                            kind: 'idle',
                            attempts: outbox.phase.attempts,
                            refreshed: outbox.phase.refreshed,
                            lastRefreshedToken: outbox.phase.lastRefreshedToken
                        });
                    }
                    this._httpPublishInFlight.delete(running);
                    if (this._disconnected) {
                        return;
                    }
                    this._httpPublishActive = Math.max(
                        0,
                        this._httpPublishActive - 1
                    );
                    this._retireEmptyOutbox(documentId, outbox);
                    this._notifyHttpFlushWaiters();
                    this._emitTransferActivity();
                    this._pumpHttpPublishQueue();
                });
            this._httpPublishInFlight.add(running);
            this._notifyHttpFlushWaiters();
        }
    }

    private async _publishHttpHead(
        documentId: string,
        outbox: HttpDocumentOutbox
    ): Promise<void> {
        const head = outbox.packets[0];
        const { assetId, websiteBaseUrl } = this._options;
        // Throws EnvelopeTooLargeError before anything is sent; the pump
        // halts this outbox on it, the head stays queued and in the WAL, and
        // the document is marked broken.
        let collaborationMessage = head.collaborationMessage;
        if (!head.envelopeFitted) {
            collaborationMessage = fitEnvelopeForWire(
                head.collaborationMessage,
                { documentId }
            );
            head.collaborationMessage = collaborationMessage;
            head.envelopeFitted = true;
        }
        // Taken on the first send and kept: every resend carries the same.
        if (head.seq === null) {
            head.seq = ++this._httpPublishSeq;
        }
        const seq = head.seq;
        const usedToken = this._token;
        try {
            const durable = await publishCloudDocumentUpdate({
                token: usedToken,
                roomUrl: this._roomUrl,
                websiteBaseUrl,
                assetId,
                documentId,
                update: head.update,
                collaborationMessage,
                seq,
                partSeqs: (count) => this._partSeqsFor(head, seq, count),
                clientId: this.httpWriterIdFor(documentId),
                clientTransactionId: head.clientTransactionId,
                envelopeFitted: head.envelopeFitted,
                signal: this._abortSignal
            });
            if (!durable) {
                const error = new Error(
                    `Live glyph publish was not durable for ${documentId}`
                ) as Error & { status?: number };
                error.status = 503;
                throw error;
            }
            // The room has the row: it leaves the queue now. A WAL that
            // cannot drop it keeps it, and a later session sends it again
            // (the room answers that as a duplicate).
            outbox.packets.shift();
            if (head.walRecord) {
                const recordToAck = head.walRecord;
                this._rememberAckedClientTx(
                    documentId,
                    recordToAck.clientTransactionId
                );
                await this._inWalOrder(documentId, undefined, () =>
                    this._wal.acknowledge(recordToAck)
                ).catch((error) => {
                    console.warn(
                        `CloudLiveSession: ${documentId} row stays in the WAL after its ack:`,
                        error
                    );
                });
            }
            outbox.attempts = 0;
            outbox.refreshed = false;
            outbox.lastRefreshedToken = null;
            if (!this._disconnected) {
                this._emitPendingSyncCount();
            }
        } catch (error) {
            if (this._disconnected) {
                return;
            }
            const status = (error as { status?: number }).status;
            let justRefreshed = false;
            const roleBeforeRefresh = this._currentTokenRole();
            const shouldForceRefresh =
                !outbox.refreshed ||
                outbox.lastRefreshedToken !== this._token ||
                !canReuseRoomToken(this._token);
            if ((status === 401 || status === 403) && shouldForceRefresh) {
                try {
                    const refreshed = await this._refreshCredentialsOnce({
                        force: true,
                        staleToken: usedToken
                    });
                    outbox.refreshed = refreshed;
                    outbox.lastRefreshedToken = refreshed ? this._token : null;
                    justRefreshed = refreshed;
                } catch (refreshError) {
                    // Signed out, or access removed: not a refusal of this
                    // row. It stays at the head (and in the WAL); signing in
                    // again resumes the queue. Never a broken document.
                    recordCollabTrace('http-publish-paused', [], {
                        document: documentId,
                        seq: head.seq,
                        signedOut: this._signedOut,
                        reason: String(
                            (refreshError as Error)?.message ?? refreshError
                        )
                    });
                    outbox.refreshed = false;
                    outbox.lastRefreshedToken = null;
                    if (
                        this._signedOut ||
                        this._accessRevoked ||
                        isForbiddenCloudCredentialError(refreshError)
                    ) {
                        return;
                    }
                }
            }
            if (
                (status === 401 || status === 403) &&
                outbox.refreshed &&
                this._currentTokenRole() === 'viewer'
            ) {
                // A fresh token says viewer: the room will refuse this edit
                // every time. It stays in the write-ahead log. `_fetchFreshCredentials`
                // already triggered `keepUnsentEditsAfterWriteAccessLost` on an
                // `editor -> viewer` demotion; call it here only if it did not.
                if (
                    !(justRefreshed && roleBeforeRefresh !== 'viewer') &&
                    !this._writeAccessLost
                ) {
                    void this.keepUnsentEditsAfterWriteAccessLost();
                }
                return;
            }
            if (justRefreshed) {
                return;
            }
            // The room refused the content (or is missing a row it builds
            // on): the same bytes fail again, and later rows depend on it.
            // An answer that says “not now” (`retryable: true`, a busy or
            // full room: `tail_full`, `spool_busy`, `incomplete_limit`,
            // `asset_migrating`, `commit_unacknowledged`) is retried below.
            const transientAnswer =
                error instanceof CloudRoomHttpError &&
                isTransientRoomHttpAnswer(error);
            if (
                !transientAnswer &&
                (error instanceof CloudRefusalError ||
                    status === 400 ||
                    status === 413 ||
                    status === 422)
            ) {
                throw error instanceof CloudRefusalError
                    ? error
                    : new CloudRefusalError(documentId, {
                          code: `http_${String(status)}`,
                          message: (error as Error)?.message,
                          seq: head.seq
                      });
            }
            // Anything else is transient: the head is sent again, later,
            // and nothing behind it moves first.
            if (status !== 401 && status !== 403) {
                outbox.refreshed = false;
                outbox.lastRefreshedToken = null;
            }
            outbox.attempts += 1;
            if (head.walRecord) {
                head.walRecord.attempts =
                    Number(head.walRecord.attempts || 0) + 1;
                head.walRecord.lastError = String(
                    (error as Error)?.message || error
                );
            }
            const delay = Math.max(
                Math.min(60_000, 250 * 2 ** Math.min(outbox.attempts, 8)),
                error instanceof CloudRoomHttpError
                    ? (error.retryAfterMs ?? 0)
                    : 0
            );
            recordCollabTrace('http-publish-retry', [], {
                document: documentId,
                seq: head.seq,
                status: status ?? null,
                code: error instanceof CloudRoomHttpError ? error.code : null,
                // A held row: the earlier row the room waits for. It is the
                // head (or one of its parts), sent again with its seqs.
                refusedSeq:
                    error instanceof CloudRoomHttpError
                        ? error.refusedSeq
                        : null,
                attempt: outbox.attempts,
                delayMs: delay
            });
            const retryTimer = this._scheduleTimer(() => {
                if (
                    outbox.phase.kind !== 'retry-waiting' ||
                    outbox.phase.timer !== retryTimer
                ) {
                    return;
                }
                this._transitionHttpOutboxPhase(outbox, {
                    kind: 'idle',
                    attempts: outbox.phase.attempts,
                    refreshed: false,
                    lastRefreshedToken: outbox.phase.lastRefreshedToken
                });
                this._pumpHttpPublishQueue();
                this._notifyHttpFlushWaiters();
            }, delay);
            if (retryTimer !== null && outbox.phase.kind !== 'halted') {
                this._transitionHttpOutboxPhase(outbox, {
                    kind: 'retry-waiting',
                    attempts: outbox.phase.attempts,
                    refreshed: outbox.phase.refreshed,
                    lastRefreshedToken: outbox.phase.lastRefreshedToken,
                    timer: retryTimer
                });
            }
        }
    }

    /** The writer name `documentId`'s HTTP publishes carry in this session. */
    httpWriterIdFor(documentId: string): string {
        let writerId = this._httpWriterIds.get(documentId);
        if (!writerId) {
            writerId = `${this.httpClientId}:${String(this._httpWriterIds.size + 1)}`;
            this._httpWriterIds.set(documentId, writerId);
        }
        return writerId;
    }

    /**
     * One increasing seq per part of a packet sent in parts: the first is
     * the packet's own seq, the rest are taken now, above it. Kept on the
     * packet, so a resend uses the same seqs. Later packets of the glyph
     * take theirs only when they are sent, so they are always higher.
     */
    private _partSeqsFor(
        packet: HttpOutboxPacket,
        seq: number,
        count: number
    ): number[] {
        if (packet.partSeqs) {
            if (packet.partSeqs.length !== count) {
                throw new Error(
                    `The update ${packet.clientTransactionId} was split into ${packet.partSeqs.length} parts before and ${count} now.`
                );
            }
            return packet.partSeqs;
        }
        const seqs = [seq];
        for (let index = 1; index < count; index += 1) {
            seqs.push(++this._httpPublishSeq);
        }
        packet.partSeqs = seqs;
        return seqs;
    }

    /** Stop a glyph's outbox at a refused row; its rows stay in the WAL. */
    private _haltHttpOutbox(
        documentId: string,
        outbox: HttpDocumentOutbox,
        error: Error
    ): void {
        this._transitionHttpOutboxPhase(outbox, {
            kind: 'halted',
            error,
            attempts: outbox.phase.attempts,
            refreshed: outbox.phase.refreshed,
            lastRefreshedToken: outbox.phase.lastRefreshedToken
        });
        this._notifyHttpFlushWaiters();
        this._emitTransferActivity();
        console.error(
            `CloudLiveSession: ${documentId} stopped at a refused publish:`,
            error
        );
        pushCollabIntegrityEvent('http-publish-refused', {
            documentId,
            error: error.message
        });
        this._options.bridge.markDocumentBroken?.(documentId, error);
        const detail = `Cloud collaboration could not sync an edit of ${documentId}: ${error.message} Unsent edits are kept on this device.`;
        this._erroredDocuments.set(`http:${documentId}`, detail);
        this._options.onConnectionStatus?.('error', detail);
    }

    private _emitPendingSyncCount(): void {
        this._options.onPendingSyncCountChange?.(this.pendingSyncCount);
    }

    private _emitTransferActivity(): void {
        const next = this.transferActivity;
        if (next === this._lastEmittedTransferActivity) {
            return;
        }
        this._lastEmittedTransferActivity = next;
        this._options.onTransferActivityChange?.(next);
    }

    private _cancelConnectRetryTimer(documentId: string): void {
        const state = this._transportStates.get(documentId);
        if (state?.kind !== 'connecting' || state.retryTimer === null) {
            return;
        }
        this._releaseConnectingRetryTimer(state);
    }

    private _clearConnectRetry(documentId: string): void {
        const state = this._transportStates.get(documentId);
        if (state?.kind !== 'connecting') {
            return;
        }
        this._releaseConnectingRetryTimer(state);
        state.attempt = 0;
        if (
            state.adapter === null &&
            state.connectPromise === null &&
            state.errorDetail === undefined
        ) {
            this._dropSocketToHttpOrIdle(documentId, state.pendingOutbox);
        }
    }

    private _scheduleConnectRetry(documentId: string): void {
        const current = this._transportStates.get(documentId);
        if (
            this._disconnected ||
            this._signedOut ||
            this._accessRevoked ||
            !retriesConnect(documentId) ||
            !this._desiredDocumentIds.has(documentId) ||
            current?.kind === 'socket' ||
            current?.kind === 'draining' ||
            (current?.kind === 'connecting' && current.retryTimer !== null)
        ) {
            return;
        }
        const attempt = current?.kind === 'connecting' ? current.attempt : 0;
        const pendingOutbox = this._outboxOfState(current);
        const errorDetail =
            current?.kind === 'connecting'
                ? current.errorDetail
                : current?.kind === 'errored' && !current.errorKey
                  ? current.detail
                  : undefined;
        const retryState: Extract<GlyphTransportState, { kind: 'connecting' }> =
            {
                kind: 'connecting',
                adapter: null,
                connectPromise: null,
                attempt: attempt + 1,
                retryTimer: null,
                ...(pendingOutbox ? { pendingOutbox } : {}),
                ...(errorDetail !== undefined ? { errorDetail } : {})
            };
        const timer = this._scheduleTimer(() => {
            if (this._transportStates.get(documentId) === retryState) {
                retryState.retryTimer = null;
            }
            const latest = this._transportStates.get(documentId);
            if (
                this._disconnected ||
                !this._desiredDocumentIds.has(documentId) ||
                latest?.kind === 'socket' ||
                latest?.kind === 'draining'
            ) {
                return;
            }
            void this._connectDocument(documentId, {
                loadRoomState: isLayoutDocumentId(documentId)
            }).then(() => {
                const adapter = this._liveAdapterOfState(
                    this._transportStates.get(documentId)
                );
                if (
                    isLayoutDocumentId(documentId) &&
                    adapter &&
                    adapter.didBootstrapRoomState?.() !== true
                ) {
                    this._catchUpJoinedLayoutRooms([documentId]);
                }
            });
        }, cloudReconnectDelayMs(attempt));
        if (timer) {
            retryState.retryTimer = timer;
            this._transportStates.set(documentId, retryState);
        }
    }

    /**
     * Open `documentId`'s room socket. `loadRoomState` loads the room's own
     * checkpoint first, when it has one: a layout room joined mid-session
     * has nothing of it yet, and its socket replays only the rows after the
     * room's checkpoint. A room without a checkpoint replays every row.
     */
    private _connectDocument(
        documentId: string,
        { loadRoomState = false }: { loadRoomState?: boolean } = {}
    ): Promise<void> {
        const retries = retriesConnect(documentId);
        const existingState = this._transportStates.get(documentId);
        if (
            retries &&
            existingState?.kind === 'connecting' &&
            existingState.connectPromise !== null
        ) {
            return Promise.resolve();
        }
        if (retries) {
            this._cancelConnectRetryTimer(documentId);
        }
        const {
            assetId,
            websiteBaseUrl,
            bridge,
            bootstrapMode,
            checkpointLogId,
            connectedTimeoutMs
        } = this._options;
        let resolveConnected: (() => void) | null = null;
        let rejectConnected: ((err: Error) => void) | null = null;
        const isCore = documentId === FONT_CORE_DOCUMENT_ID;
        if (isCore) {
            // A new core adapter starts unconnected.
            this._coreAdapterStatus = null;
        }
        const connectedPromise = isCore
            ? new Promise<void>((res, rej) => {
                  resolveConnected = res;
                  rejectConnected = rej;
              })
            : null;
        // Guard against an unhandled rejection if `connectWithCredentials`
        // emits an error status before `Promise.race` attaches below.
        connectedPromise?.catch(() => undefined);
        const adapter = new CloudAdapter({
            assetId,
            websiteBaseUrl,
            documentId,
            deferVisibleRebaseline: true,
            wal: this._wal,
            onConnectionStatus: (status, detail) => {
                const recoverableAuthRetry =
                    status === 'error' &&
                    adapter.hasRecoverableAuthRetryPending;
                if (isCore) {
                    this._onCoreAdapterStatus(
                        recoverableAuthRetry ? 'connecting' : status,
                        detail
                    );
                } else {
                    this._onGlyphAdapterStatus(
                        recoverableAuthRetry ? 'connecting' : status,
                        detail,
                        documentId
                    );
                }
                if (status === 'connected') {
                    resolveConnected?.();
                }
                if (status === 'error' && !recoverableAuthRetry) {
                    rejectConnected?.(
                        new Error(detail ?? 'cloud connection error')
                    );
                }
            },
            onPendingSyncCountChange: () => {
                this._emitPendingSyncCount();
            },
            onTransferActivityChange: () => {
                this._emitTransferActivity();
            },
            onWriteAccessLost: () => {
                void this.keepUnsentEditsAfterWriteAccessLost();
            },
            isReadOnly: () => this._isReadOnly(),
            routesOutboundElsewhere: () =>
                this.routesOutboundOverHttp(documentId),
            onUnsentEditsKept: () => {
                this._reportKeptEdits(this._keptEditCount());
            },
            refreshCredentials: async (options) => {
                const refreshed = await this._refreshCredentialsOnce(options);
                if (!refreshed) {
                    throw new Error('Cloud credential refresh failed');
                }
                return {
                    token: this._token,
                    roomUrl: normalizeCloudShardWebSocketUrl(
                        this._roomUrl,
                        websiteBaseUrl,
                        assetId,
                        documentId
                    )
                };
            }
        });
        const wsUrl = normalizeCloudShardWebSocketUrl(
            this._roomUrl,
            websiteBaseUrl,
            assetId,
            documentId
        );
        const shardBootstrap = isCore
            ? (bootstrapMode ?? 'skip')
            : loadRoomState
              ? 'if-present'
              : 'skip';
        const connectOptions: {
            bootstrapMode: 'required' | 'if-present' | 'skip';
            checkpointLogId?: number | null;
        } = {
            bootstrapMode: shardBootstrap
        };
        if (isCore && checkpointLogId !== undefined) {
            connectOptions.checkpointLogId = checkpointLogId;
        }
        const prevState = this._transportStates.get(documentId);
        if (prevState?.kind === 'draining') {
            this._releaseDrainingResources(prevState);
            if (prevState.adapter !== adapter) {
                prevState.adapter.disconnect();
            }
        } else if (prevState?.kind === 'socket') {
            if (prevState.adapter !== adapter) {
                prevState.adapter.disconnect();
            }
        } else if (prevState?.kind === 'connecting') {
            this._releaseConnectingRetryTimer(prevState);
            if (prevState.adapter && prevState.adapter !== adapter) {
                prevState.adapter.disconnect?.();
            }
        }
        const pendingOutbox = this._outboxOfState(prevState);
        const prevAttempt =
            prevState?.kind === 'connecting' ? prevState.attempt : 0;
        if (
            prevState?.kind === 'errored' &&
            prevState.errorKey?.startsWith('http:')
        ) {
            this._sessionErrors.set(prevState.errorKey, prevState.detail);
        }
        const prevErrorDetail =
            prevState?.kind === 'connecting' || prevState?.kind === 'socket'
                ? prevState.errorDetail
                : undefined;
        const connectingState: Extract<
            GlyphTransportState,
            { kind: 'connecting' }
        > = {
            kind: 'connecting',
            adapter,
            connectPromise: null,
            attempt: prevAttempt,
            retryTimer: null,
            ...(pendingOutbox ? { pendingOutbox } : {}),
            ...(prevErrorDetail !== undefined
                ? { errorDetail: prevErrorDetail }
                : {})
        };
        this._transportStates.set(documentId, connectingState);
        const connectPromise = (async () => {
            let connectTimer: ReturnType<typeof setTimeout> | null = null;
            let handOffToHttp = false;
            try {
                await adapter.connectWithCredentials(
                    bridge,
                    this._token,
                    wsUrl,
                    connectOptions
                );
                if (connectedPromise) {
                    const signal = this._lifetimeAbort.signal;
                    let onAbort: (() => void) | null = null;
                    const timeout = new Promise<never>((_, rej) => {
                        if (this._disconnected || signal.aborted) {
                            rej(new Error('cloud session disconnected'));
                            return;
                        }
                        onAbort = () =>
                            rej(new Error('cloud session disconnected'));
                        signal.addEventListener('abort', onAbort, {
                            once: true
                        });
                        connectTimer = this._scheduleTimer(
                            () => rej(new Error('cloud sync timed out')),
                            connectedTimeoutMs ?? 30_000
                        );
                    });
                    try {
                        await Promise.race([connectedPromise, timeout]);
                    } finally {
                        if (onAbort) {
                            signal.removeEventListener('abort', onAbort);
                        }
                    }
                }
                const current = this._transportStates.get(documentId);
                const isCurrentAttempt = current === connectingState;
                if (
                    !this._disconnected &&
                    !this._accessRevoked &&
                    isCurrentAttempt &&
                    this._desiredDocumentIds.has(documentId)
                ) {
                    if (this._signedOut) {
                        adapter.markSignedOut?.();
                    }
                    if (this._writeAccessLost) {
                        adapter.keepUnsentEditsWhileReadOnly?.();
                    }
                    const retainedOutbox = this._hasActiveOutbox(
                        connectingState.pendingOutbox
                    )
                        ? connectingState.pendingOutbox
                        : undefined;
                    this._transportStates.set(documentId, {
                        kind: 'socket',
                        adapter,
                        ...(retainedOutbox
                            ? { pendingOutbox: retainedOutbox }
                            : {}),
                        ...(connectingState.errorDetail !== undefined
                            ? { errorDetail: connectingState.errorDetail }
                            : {})
                    });
                    this._notifyTransportSyncWaiters();
                    this._emitPendingSyncCount();
                    this._emitTransferActivity();
                } else {
                    adapter.disconnect();
                    if (isCurrentAttempt) {
                        this._dropSocketToHttpOrIdle(
                            documentId,
                            connectingState.pendingOutbox
                        );
                    }
                    if (
                        !this._disconnected &&
                        !this._accessRevoked &&
                        isCurrentAttempt &&
                        documentId.startsWith('glyph:')
                    ) {
                        handOffToHttp = true;
                    }
                }
            } catch (error) {
                adapter.disconnect();
                if (this._transportStates.get(documentId) === connectingState) {
                    connectingState.adapter = null;
                    connectingState.connectPromise = null;
                }
                if (isCore) {
                    if (
                        this._transportStates.get(documentId) ===
                        connectingState
                    ) {
                        this._dropSocketToHttpOrIdle(
                            documentId,
                            connectingState.pendingOutbox
                        );
                    }
                    throw error;
                }
                console.warn(
                    `CloudLiveSession: failed to connect room ${documentId}:`,
                    error
                );
                if (isTerminalDocumentError(error)) {
                    if (!this._disconnected) {
                        const detail =
                            error instanceof Error
                                ? error.message
                                : String(error);
                        this._transportStates.set(documentId, {
                            kind: 'errored',
                            detail,
                            ...(this._hasActiveOutbox(
                                connectingState.pendingOutbox
                            )
                                ? {
                                      pendingOutbox:
                                          connectingState.pendingOutbox
                                  }
                                : {})
                        });
                        this._options.onConnectionStatus?.('error', detail);
                    }
                } else if (
                    retries &&
                    !isForbiddenCloudCredentialError(error) &&
                    this._desiredDocumentIds.has(documentId)
                ) {
                    this._scheduleConnectRetry(documentId);
                } else {
                    if (
                        this._transportStates.get(documentId) ===
                        connectingState
                    ) {
                        this._dropSocketToHttpOrIdle(
                            documentId,
                            connectingState.pendingOutbox
                        );
                    }
                    if (
                        !this._disconnected &&
                        documentId.startsWith('glyph:')
                    ) {
                        handOffToHttp = true;
                    }
                }
            } finally {
                if (connectTimer !== null) {
                    clearTimeout(connectTimer);
                    this._timers.delete(connectTimer);
                }
                if (this._transportStates.get(documentId) === connectingState) {
                    if (connectingState.retryTimer === null) {
                        this._dropSocketToHttpOrIdle(
                            documentId,
                            connectingState.pendingOutbox
                        );
                    } else {
                        connectingState.adapter = null;
                        connectingState.connectPromise = null;
                    }
                }
                if (
                    handOffToHttp &&
                    !this._disconnected &&
                    !this._liveOrConnectingAdapter(documentId)
                ) {
                    this._queueWalRowsForHttp(new Set([documentId]));
                }
            }
        })();
        connectingState.connectPromise = connectPromise;
        return connectPromise;
    }

    private _onCoreAdapterStatus(
        status: CloudConnectionStatus,
        detail?: string
    ): void {
        const previousStatus = this._coreAdapterStatus;
        this._coreAdapterStatus = status;
        this._notifyTransportSyncWaiters();
        if (status === 'connected') {
            // Only a change into `connected` (first open or reconnect) needs
            // the barrier; a repeated report (a `tail_full` detail) does not.
            if (previousStatus === 'connected') {
                return;
            }
            if (!this._readyOnce) {
                this._options.onConnectionStatus?.('syncing', 'Catching up');
            }
            // First open connects core before deps/glyphs exist in
            // `_adapters`. That path awaits the barrier after membership
            // is complete. Reconnect reuses the live adapter set.
            if (this._adapters.has(FONT_CORE_DOCUMENT_ID)) {
                void this._runSessionReadyBarrier().catch((error) => {
                    const message =
                        error instanceof Error ? error.message : String(error);
                    if (!this._readyOnce) {
                        this._options.onConnectionStatus?.('error', message);
                    }
                });
            }
            return;
        }
        if (
            status === 'connecting' ||
            status === 'syncing' ||
            status === 'authenticating' ||
            status === 'disconnected'
        ) {
            this._options.onCoreTransportStatus?.(status);
            if (this._readyOnce) {
                return;
            }
            this._reportedConnected = false;
        }
        if (status === 'error') {
            this._options.onCoreTransportStatus?.(status);
            this._erroredDocuments.set(
                FONT_CORE_DOCUMENT_ID,
                detail || 'cloud connection error'
            );
        }
        this._options.onConnectionStatus?.(status, detail);
    }

    private _onGlyphAdapterStatus(
        status: CloudConnectionStatus,
        detail?: string,
        documentId?: string
    ): void {
        // Glyph (and deps) sockets must not flip the session into
        // "Catching up" / visible rebaseline. That path recompiles the
        // editing font and redraws the overview, which freezes the UI.
        this._clearNonCoreRebaselineFlags();
        this._notifyTransportSyncWaiters();
        if (!documentId || this._disconnected) {
            return;
        }
        // A dead glyph or dependency socket still loses edits, so it shows.
        if (status === 'error') {
            if (this._desiredDocumentIds.has(documentId)) {
                this._erroredDocuments.set(
                    documentId,
                    detail || 'cloud connection error'
                );
                this._options.onConnectionStatus?.('error', detail);
            }
        } else if (status === 'connected') {
            this._clearDocumentError(documentId);
        }
    }

    private _notifyAfterErrorCleared(): void {
        const remaining = this._allErrorEntries();
        if (remaining.length) {
            this._options.onConnectionStatus?.('error', remaining[0][1]);
            return;
        }
        if (this._readyOnce && this._reportedConnected) {
            this._options.onConnectionStatus?.('connected');
        }
    }

    private _clearDocumentError(documentId: string): void {
        if (!this._deleteErrorEntry(documentId)) {
            return;
        }
        this._notifyAfterErrorCleared();
    }

    private _runSessionReadyBarrier(): Promise<void> {
        if (this._readyBarrierState.kind === 'running') {
            this._readyBarrierState.rerunRequested = true;
            return this._readyBarrierState.promise;
        }
        const priorRetry =
            this._readyBarrierState.kind === 'retry-scheduled'
                ? {
                      mode: this._readyBarrierState.mode,
                      retries: this._readyBarrierState.retries
                  }
                : undefined;
        this._clearReadyBarrierRetryTimer();
        const runningState: Extract<ReadyBarrierState, { kind: 'running' }> = {
            kind: 'running',
            generation: ++this._barrierGeneration,
            promise: Promise.resolve(),
            rerunRequested: false,
            ...(priorRetry ? { priorRetry } : {})
        };
        this._readyBarrierState = runningState;
        const promise = (async () => {
            for (;;) {
                runningState.rerunRequested = false;
                await this._completeSessionReadyBarrier(runningState);
                if (
                    !runningState.rerunRequested ||
                    this._disconnected ||
                    this._signedOut ||
                    this._accessRevoked
                ) {
                    break;
                }
                runningState.generation = ++this._barrierGeneration;
                delete runningState.priorRetry;
            }
        })().finally(() => {
            if (this._readyBarrierState === runningState) {
                this._readyBarrierState = { kind: 'idle' };
            }
        });
        runningState.promise = promise;
        return promise;
    }

    private async _completeSessionReadyBarrier(
        runningState?: Extract<ReadyBarrierState, { kind: 'running' }>
    ): Promise<void> {
        const stayConnected = this._readyOnce;
        if (isCollabTraceOn()) {
            recordCollabTrace('session-ready-barrier', [], {
                reconnect: stayConnected,
                caller: new Error().stack?.split('\n').slice(2, 6) ?? []
            });
        }
        if (!stayConnected) {
            this._options.onConnectionStatus?.('syncing', 'Catching up');
        }
        try {
            await this._waitForLiveTransportSynced(
                this._options.readyBarrierTimeoutMs ?? 30_000
            );
            const caughtUp = new Set<string>();
            this._caughtUpForWalReplay = caughtUp;
            try {
                await this._catchUpLiveSubsetAndDeps();
                await this._replayPendingHttpWal({ includeLiveAdapters: true });
            } finally {
                if (this._caughtUpForWalReplay === caughtUp) {
                    this._caughtUpForWalReplay = null;
                }
            }
            this._wakeRetryWaitingHttpOutboxes();
            await this.flushPendingHttpPublishes();
            if (this._disconnected || this._signedOut || this._accessRevoked) {
                return;
            }
            if (runningState?.rerunRequested) {
                // A newer reconnect arrived while this pass was finishing:
                // loop immediately without clearing the new reconnect's
                // rebaseline flag or falsely reporting connected.
                return;
            }
            const needsRebaseline = this.coreAdapter?.needsVisibleRebaseline;
            this._reportedConnected = true;
            this._readyOnce = true;
            // A barrier that completes ends an earlier core failure.
            const recovered =
                [
                    this._erroredDocuments.delete(FONT_CORE_DOCUMENT_ID),
                    this._erroredDocuments.delete(READY_BARRIER_ERROR_KEY)
                ].some(Boolean) && !this._hasErroredDocuments();
            const wasDegraded = runningState?.priorRetry?.mode === 'degraded';
            const priorReconnectRetries =
                runningState?.priorRetry?.mode === 'reconnect'
                    ? runningState.priorRetry.retries
                    : 0;
            const wasRetryingReconnectBarrier = priorReconnectRetries > 0;
            if (runningState) {
                delete runningState.priorRetry;
            }
            this._options.onCoreTransportStatus?.('connected');
            if (needsRebaseline) {
                if (
                    !stayConnected ||
                    recovered ||
                    wasDegraded ||
                    wasRetryingReconnectBarrier
                ) {
                    this._options.onConnectionStatus?.('connected');
                }
                try {
                    await runCloudVisibleReconnectRebaseline();
                    if (
                        runningState?.rerunRequested ||
                        this._disconnected ||
                        this._signedOut ||
                        this._accessRevoked
                    ) {
                        return;
                    }
                    this.coreAdapter?.clearVisibleRebaselineNeeded?.();
                    this._clearNonCoreRebaselineFlags();
                } catch (error) {
                    if (
                        this._disconnected ||
                        this._signedOut ||
                        this._accessRevoked
                    ) {
                        return;
                    }
                    if (runningState?.rerunRequested) {
                        return;
                    }
                    console.warn(
                        'CloudLiveSession: visible reconnect rebaseline failed:',
                        error
                    );
                    this._options.onConnectionStatus?.(
                        'syncing',
                        'Visible cloud rebaseline failed'
                    );
                    this._scheduleReadyBarrierRetry(
                        'reconnect',
                        priorReconnectRetries
                    );
                }
            } else {
                if (
                    !stayConnected ||
                    recovered ||
                    wasDegraded ||
                    wasRetryingReconnectBarrier
                ) {
                    this._options.onConnectionStatus?.('connected');
                }
            }
        } catch (error) {
            if (this._disconnected || this._signedOut || this._accessRevoked) {
                return;
            }
            if (runningState?.rerunRequested) {
                return;
            }
            const detail =
                error instanceof Error ? error.message : String(error);
            if (
                !isTerminalDocumentError(error) &&
                (!this._readyOnce ||
                    runningState?.priorRetry?.mode === 'degraded')
            ) {
                // First open may stay degraded so a large hydrate is not
                // fail-closed. After the first ready, reconnect barriers fail
                // closed, and a gap or broken document always does.
                console.warn(
                    `CloudLiveSession: first-open ready barrier degraded (${detail})`
                );
                this._reportedConnected = true;
                this._readyOnce = true;
                this._options.onCoreTransportStatus?.('connected');
                this._options.onConnectionStatus?.(
                    'connected',
                    `Degraded: ${detail}`
                );
                this._scheduleReadyBarrierRetry(
                    'degraded',
                    runningState?.priorRetry?.mode === 'degraded'
                        ? runningState.priorRetry.retries
                        : 0
                );
                return;
            }
            this._erroredDocuments.set(READY_BARRIER_ERROR_KEY, detail);
            this._options.onConnectionStatus?.('error', detail);
            if (!isTerminalDocumentError(error)) {
                this._scheduleReadyBarrierRetry(
                    'reconnect',
                    runningState?.priorRetry?.mode === 'reconnect'
                        ? runningState.priorRetry.retries
                        : 0
                );
            }
            throw error;
        }
    }

    private _clearReadyBarrierRetryTimer(): void {
        if (this._readyBarrierState.kind === 'retry-scheduled') {
            clearTimeout(this._readyBarrierState.timer);
            this._timers.delete(this._readyBarrierState.timer);
            this._readyBarrierState = { kind: 'idle' };
        }
    }

    /**
     * Schedule a degraded first-open retry or a fail-closed reconnect barrier
     * retry while the core socket stays open.
     */
    private _scheduleReadyBarrierRetry(
        mode: 'degraded' | 'reconnect',
        previousRetries: number
    ): void {
        if (this._disconnected || this._signedOut || this._accessRevoked) {
            return;
        }
        this._clearReadyBarrierRetryTimer();
        const retries = previousRetries + 1;
        const delayMs = Math.min(
            DEGRADED_BARRIER_RETRY_BASE_MS * 2 ** (retries - 1),
            DEGRADED_BARRIER_RETRY_MAX_MS
        );
        let scheduled: Extract<ReadyBarrierState, { kind: 'retry-scheduled' }>;
        const timer = this._scheduleTimer(() => {
            if (this._readyBarrierState !== scheduled) {
                return;
            }
            void this._runSessionReadyBarrier().catch(() => undefined);
        }, delayMs);
        if (!timer) {
            return;
        }
        scheduled = {
            kind: 'retry-scheduled',
            mode,
            retries,
            timer
        };
        this._readyBarrierState = scheduled;
    }

    private async _replayPendingHttpWal(options?: {
        includeLiveAdapters?: boolean;
        documentIds?: Set<string>;
    }): Promise<void> {
        await this._ensureWalLoaded();
        if (!this._wal.isLoaded && this._wal.pendingCount === 0) {
            return;
        }
        if (this._isReadOnly()) {
            // Unsent edits stay in the write-ahead log untouched: not
            // restored into the font, not sent.
            this._reportKeptEdits(this._keptEditCount());
            return;
        }
        const includeLiveAdapters = options?.includeLiveAdapters !== false;
        const records = this._wal.replayableRecords();
        pushCollabIntegrityEvent('replay-http-wal', {
            includeLiveAdapters,
            records: records.map((record) => ({
                documentId: record.documentId,
                hasUpdate: walUpdateByteLength(record) > 0,
                state: record.state
            }))
        });
        const restoredDocuments = new Set<string>();
        for (const record of records) {
            if (!record.documentId.startsWith('glyph:')) {
                continue;
            }
            if (!includeLiveAdapters && this._adapters.has(record.documentId)) {
                continue;
            }
            if (
                options?.documentIds &&
                (!options.documentIds.has(record.documentId) ||
                    this._adapters.has(record.documentId))
            ) {
                continue;
            }
            if (!record.collaborationMessage) {
                throw new MissingEnvelopeError(record.documentId);
            }
            const update = walUpdateBytes(record);
            if (!update.length) {
                continue;
            }
            if (this._queueWalRecordForBridgeRestore(record, update)) {
                restoredDocuments.add(record.documentId);
            }
            this._queueHttpPacket(
                record.documentId,
                update,
                record.collaborationMessage,
                record
            );
        }
        for (const documentId of restoredDocuments) {
            this._flushWalRowsAwaitingStateForReplay(documentId);
        }
        this._pumpHttpPublishQueue();
    }

    /**
     * A glyph socket this window no longer wants, with edits it sent that
     * the room has not acknowledged yet: keep it open until they are
     * acknowledged (bounded by `_glyphSocketDrainMs`), then close it. Its
     * edits go to the room over this one channel; closing it at once would
     * hand the same rows to HTTP while the room is still applying them from
     * the socket. Returns false when the socket can close now.
     */
    private _drainGlyphSocketBeforeClose(
        documentId: string,
        adapter: CloudAdapter
    ): boolean {
        if (!documentId.startsWith('glyph:')) {
            return false;
        }
        const current = this._transportStates.get(documentId);
        if (current?.kind === 'draining') {
            return true;
        }
        const hasUnackedSocketEdits =
            this._wal.pendingCountFor(documentId) > 0 ||
            (adapter.unacknowledgedOutboundPackets?.().length ?? 0) > 0 ||
            this._walWriteChains.has(documentId);
        if (
            this._disconnected ||
            this._isReadOnly() ||
            !this._wal.isLoaded ||
            this._hasHttpBacklog(documentId) ||
            !hasUnackedSocketEdits ||
            adapter.isTransportSynced?.() !== true
        ) {
            return false;
        }
        const pendingOutbox = this._outboxOfState(current);
        const drain: Extract<GlyphTransportState, { kind: 'draining' }> = {
            kind: 'draining',
            adapter,
            unsubscribe: () => {},
            timer: null,
            pendingCheckTimer: null,
            ...(pendingOutbox ? { pendingOutbox } : {})
        };
        let settled = false;
        const settle = (outcome: 'acknowledged' | 'timeout'): void => {
            if (settled || this._transportStates.get(documentId) !== drain) {
                return;
            }
            settled = true;
            this._releaseDrainingResources(drain);
            this._closeDrainedGlyphSocket(documentId, drain, outcome);
        };
        const checkSettled = (): void => {
            drain.pendingCheckTimer = null;
            if (settled || this._transportStates.get(documentId) !== drain) {
                return;
            }
            if (adapter.isTransportSynced?.() !== true) {
                settle('timeout');
                return;
            }
            const chain = this._walWriteChains.get(documentId);
            if (chain) {
                void chain.then(checkSettled);
                return;
            }
            if (
                this._wal.pendingCountFor(documentId) === 0 &&
                (adapter.unacknowledgedOutboundPackets?.().length ?? 0) === 0
            ) {
                settle('acknowledged');
            }
        };
        const scheduleCheckSettled = (): void => {
            if (settled || drain.pendingCheckTimer !== null) {
                return;
            }
            // Defer past CloudAdapter._commitDurableTransactionDrop's
            // post-acknowledgeMany pruning of _pendingOutboundPackets and
            // _walWriteChains cleanup.
            drain.pendingCheckTimer = this._scheduleTimer(checkSettled, 0);
        };
        drain.unsubscribe = this._wal.onChange(scheduleCheckSettled);
        drain.timer = this._scheduleTimer(
            () => settle('timeout'),
            this._glyphSocketDrainMs
        );
        this._transportStates.set(documentId, drain);
        if (
            this._walWriteChains.has(documentId) ||
            this._wal.pendingCountFor(documentId) === 0
        ) {
            scheduleCheckSettled();
        }
        recordCollabTrace('glyph-socket-drain', [], {
            document: documentId,
            pending: this._wal.pendingCountFor(documentId)
        });
        return true;
    }

    private _cancelGlyphSocketDrain(documentId: string): void {
        const state = this._transportStates.get(documentId);
        if (state?.kind !== 'draining') {
            return;
        }
        this._releaseDrainingResources(state);
        this._transportStates.set(documentId, {
            kind: 'socket',
            adapter: state.adapter,
            ...(state.pendingOutbox
                ? { pendingOutbox: state.pendingOutbox }
                : {})
        });
    }

    private _closeDrainedGlyphSocket(
        documentId: string,
        drain: Extract<GlyphTransportState, { kind: 'draining' }>,
        outcome: 'acknowledged' | 'timeout'
    ): void {
        if (
            this._disconnected ||
            this._transportStates.get(documentId) !== drain
        ) {
            return;
        }
        if (this._desiredDocumentIds.has(documentId)) {
            // Re-desired before close ran: `settle()` already released the
            // drain timers and WAL listener, so restore live socket ownership.
            this._transportStates.set(documentId, {
                kind: 'socket',
                adapter: drain.adapter,
                ...(drain.pendingOutbox
                    ? { pendingOutbox: drain.pendingOutbox }
                    : {})
            });
            return;
        }
        const pending = this._wal.pendingCountFor(documentId);
        recordCollabTrace('glyph-socket-drained', [], {
            document: documentId,
            outcome,
            pending
        });
        drain.adapter.disconnect();
        this._dropSocketToHttpOrIdle(documentId, drain.pendingOutbox);
        this._clearDocumentError(documentId);
        if (pending > 0) {
            // Not acknowledged in time: the rows go out over HTTP, never
            // dropped (the room keeps one copy of a transaction).
            this._queueWalRowsForHttp(new Set([documentId]));
        }
        this._emitPendingSyncCount();
        this._emitTransferActivity();
    }

    /** Queue these glyphs' unsent WAL rows for HTTP, in WAL order. */
    private _queueWalRowsForHttp(documentIds: Set<string>): void {
        if (this._isReadOnly()) {
            // Kept, not sent, while read-only.
            return;
        }
        if (!this._wal.isLoaded) {
            // Not open yet: the replay that follows the load queues them.
            void this._replayPendingHttpWal({ documentIds }).catch((error) => {
                console.warn(
                    'CloudLiveSession: deferred HTTP WAL handoff failed:',
                    error
                );
            });
            return;
        }
        const singleDocumentId =
            documentIds.size === 1 ? [...documentIds][0] : undefined;
        for (const record of this._wal.replayableRecords(
            singleDocumentId ? { documentId: singleDocumentId } : undefined
        )) {
            if (!documentIds.has(record.documentId)) {
                continue;
            }
            const update = walUpdateBytes(record);
            if (!update.length) {
                continue;
            }
            if (!record.collaborationMessage) {
                throw new MissingEnvelopeError(record.documentId);
            }
            this._queueHttpPacket(
                record.documentId,
                update,
                record.collaborationMessage,
                record
            );
        }
        this._pumpHttpPublishQueue();
    }

    /**
     * After a reload the font comes from the room, which does not have the
     * unsent edits yet. Glyphs with a socket restore theirs in the adapter;
     * this queues a glyph's HTTP WAL row so `_flushWalRowsAwaitingStateForReplay`
     * applies all of that glyph's rows in one pass.
     */
    private _queueWalRecordForBridgeRestore(
        record: CloudWalRecord,
        update: Uint8Array
    ): boolean {
        const bridge = this._options.bridge;
        if (
            this._adapters.has(record.documentId) ||
            typeof bridge.applyRemoteUpdate !== 'function' ||
            !update.byteLength
        ) {
            return false;
        }
        // The glyph may lack the room's state this row builds on (this
        // window's own acknowledged edit, say): the row waits behind any
        // earlier waiting row of the glyph, never dropped, never a gap.
        const waiting = this._walRowsAwaitingState.get(record.documentId) ?? [];
        if (
            !waiting.some(
                (row) => row.clientTransactionId === record.clientTransactionId
            )
        ) {
            waiting.push(record);
        }
        this._walRowsAwaitingState.set(record.documentId, waiting);
        return true;
    }

    private _flushWalRowsAwaitingStateForReplay(documentId: string): void {
        // Caught up from the room moments ago in this barrier: the glyph
        // holds the room's complete state, so a row that still does not fit
        // is a real gap (the gate marks the glyph broken). Otherwise the
        // row waits for the glyph's next catch-up.
        const final = this._caughtUpForWalReplay?.has(documentId) === true;
        try {
            this._applyWalRowsAwaitingState(documentId, {
                final,
                stage: final ? 'replay-after-catch-up' : 'replay'
            });
        } catch (error) {
            if (!final) {
                throw error;
            }
            // The gate refused the row and marked the glyph broken; the row
            // stays in the WAL and is still sent. The other glyphs' rows
            // replay on.
            console.error(
                `CloudLiveSession: unsent edit of ${documentId} does not fit on the room’s state:`,
                error
            );
        }
    }

    /** Unsent HTTP rows per glyph waiting for the glyph's room state. */
    walRowsAwaitingState(): Map<string, number> {
        return new Map(
            [...this._walRowsAwaitingState].map(([id, rows]) => [
                id,
                rows.length
            ])
        );
    }

    /**
     * Apply a glyph's waiting unsent rows, in WAL order, while each fits;
     * rows it already holds are skipped. With `final` the glyph holds the
     * room's complete state, so a row that still does not fit is a real
     * gap: the gate refuses it, marks the glyph broken and this throws.
     */
    private _applyWalRowsAwaitingState(
        documentId: string,
        options: { final: boolean; stage: string }
    ): void {
        const rows = this._walRowsAwaitingState.get(documentId);
        if (!rows?.length) {
            return;
        }
        const bridge = this._options.bridge;
        if (typeof bridge.applyRemoteUpdate !== 'function') {
            return;
        }
        const inspectable = typeof bridge.getDocumentInstance === 'function';
        if (
            !inspectable &&
            bridge.hasResidentGlyphDocument?.(documentId) !== true
        ) {
            return;
        }
        // Always pass the record's collaboration envelope so `applyRemoteUpdate`
        // has the semantic metadata it requires for non-noop updates;
        // `PatchSyncEngine._appendCollaborationLogItems` deduplicates by id.
        const apply = (record: CloudWalRecord, update?: Uint8Array): void => {
            bridge.applyRemoteUpdate(
                update ?? walUpdateBytes(record),
                undefined,
                record.collaborationMessage
                    ? [record.collaborationMessage]
                    : [],
                documentId,
                { captureInUndo: false }
            );
        };
        const result = applyUnsentRowsInOrder(rows, {
            documentId,
            doc: () =>
                bridge.hasResidentGlyphDocument?.(documentId) === false
                    ? null
                    : documentInstanceOf(bridge, documentId),
            inspectable,
            update: (record) => walUpdateBytes(record),
            apply
        });
        if (result.waiting.length) {
            this._walRowsAwaitingState.set(documentId, result.waiting);
        } else {
            this._walRowsAwaitingState.delete(documentId);
        }
        if (result.waiting.length || options.final) {
            recordCollabTrace('unsent-rows-await-room-state', [], {
                document: documentId,
                stage: options.stage,
                final: options.final,
                applied: result.applied.length,
                skipped: result.skipped.length,
                waiting: result.waiting.length,
                gap: result.gap?.message ?? null
            });
        }
        if (options.final && result.gap && result.waiting.length) {
            apply(result.waiting[0]);
        }
    }

    /**
     * Load the room layout 2 rooms over HTTP. A room joined mid-session (a
     * peer upgraded the font) syncs its socket from the session's checkpoint
     * position, which is font-core's, so it needs its own catch-up.
     */
    async catchUpLayoutRooms(): Promise<void> {
        await this._catchUpDocumentsOverHttp(
            this._options.bridge.layoutDocumentIds?.() ?? []
        );
    }

    /**
     * Load the old rooms of a rebase over HTTP, so every edit that reached
     * them is here to be carried over.
     */
    async catchUpRetiredLayoutRooms(): Promise<void> {
        await this._catchUpDocumentsOverHttp(
            this._options.bridge.retiredLayoutDocumentIds?.() ?? []
        );
    }

    private _catchUpJoinedLayoutRooms(documentIds: string[]): void {
        const run = this._catchUpDocumentsOverHttp(documentIds).catch(
            (error) => {
                console.warn(
                    'CloudLiveSession: catching up joined layout rooms failed:',
                    error
                );
                if (isTerminalDocumentError(error)) {
                    const detail =
                        error instanceof Error ? error.message : String(error);
                    this._erroredDocuments.set(READY_BARRIER_ERROR_KEY, detail);
                    this._options.onConnectionStatus?.('error', detail);
                }
            }
        );
        this._layoutJoinCatchUp = Promise.all([
            this._layoutJoinCatchUp,
            run
        ]).then(() => undefined);
    }

    /** Retry an HTTP catch-up once after forcing a room-token refresh on 401/403. */
    private async _withAuthRetry<T>(run: () => Promise<T>): Promise<T> {
        const usedToken = this._token;
        try {
            return await run();
        } catch (error) {
            const status = (error as { status?: number } | null)?.status;
            const isAuthError =
                status === 401 ||
                status === 403 ||
                (error instanceof Error &&
                    /Live glyph catch-up failed \(40[13]\)/.test(
                        error.message
                    ));
            if (
                !this._disconnected &&
                !this._signedOut &&
                !this._accessRevoked &&
                isAuthError &&
                (await this._refreshCredentialsOnce({
                    force: true,
                    staleToken: usedToken
                }).catch(() => false))
            ) {
                return await run();
            }
            throw error;
        }
    }

    private async _catchUpDocumentsOverHttp(
        documentIds: string[]
    ): Promise<void> {
        if (!documentIds.length || this._disconnected) {
            return;
        }
        const fetched = await mapPool(
            documentIds,
            CLOUD_GLYPH_CATCH_UP_CONCURRENCY,
            async (documentId) => {
                if (this._disconnected) {
                    return null;
                }
                const state = await this._withAuthRetry(() =>
                    fetchCloudDocumentStateWithLogId({
                        token: this._token,
                        roomUrl: this._roomUrl,
                        websiteBaseUrl: this._options.websiteBaseUrl,
                        assetId: this._options.assetId,
                        documentId,
                        signal: this._abortSignal
                    })
                );
                return state ? { documentId, state } : null;
            }
        );
        if (this._disconnected) {
            return;
        }
        for (const entry of fetched) {
            if (!entry) {
                continue;
            }
            const { documentId, state } = entry;
            const applied = this._options.bridge.applyDocumentCatchUp?.(
                documentId,
                state.bytes
            );
            // The document holds the state through this log id. A
            // state the bridge refused (or could not take) moves no
            // cursor: its rows were never applied.
            if (applied === true) {
                rememberLoadedDocumentLogCursor(
                    this._options.bridge,
                    documentId,
                    state.logId,
                    'joined-layout-state'
                );
            }
            this._adapters
                .get(documentId)
                ?.applyUnsentRowsAwaitingRoomState?.();
        }
    }

    /**
     * Wait until every layout room this window has content for is stored in
     * the cloud (its seed landed). An upgrade sends the core change that
     * points peers at the rooms only then, or peers load them empty.
     */
    async waitForLayoutRoomsStored(timeoutMs = 60_000): Promise<void> {
        const bridge = this._options.bridge;
        const deadline = Date.now() + timeoutMs;
        const roomsToWait: string[] = [];
        for (const documentId of bridge.layoutDocumentIds?.() ?? []) {
            const local = bridge.encodeDocumentState?.(documentId);
            if (local && local.length > 2) {
                roomsToWait.push(documentId);
            }
        }
        if (!roomsToWait.length) {
            return;
        }
        await mapPool(
            roomsToWait,
            CLOUD_GLYPH_CATCH_UP_CONCURRENCY,
            async (documentId) => {
                let lastRefreshedToken: string | null = null;
                for (;;) {
                    if (this._disconnected) {
                        throw new Error('cloud session disconnected');
                    }
                    const url = normalizeCloudShardHttpUrl(
                        this._roomUrl,
                        this._options.websiteBaseUrl,
                        this._options.assetId,
                        documentId
                    );
                    const usedToken = this._token;
                    const response = await fetch(url, {
                        cache: 'no-store',
                        headers: { Authorization: `Bearer ${usedToken}` },
                        signal: abortSignalWithTimeout(
                            this._abortSignal,
                            Math.min(
                                15_000,
                                Math.max(1_000, deadline - Date.now())
                            )
                        )
                    }).catch(() => null);
                    if (response?.status === 401 || response?.status === 403) {
                        if (
                            lastRefreshedToken === null ||
                            lastRefreshedToken !== this._token ||
                            !canReuseRoomToken(this._token)
                        ) {
                            const refreshed =
                                await this._refreshCredentialsOnce({
                                    force: true,
                                    staleToken: usedToken
                                });
                            if (this._disconnected) {
                                throw new Error('cloud session disconnected');
                            }
                            if (refreshed) {
                                lastRefreshedToken = this._token;
                                continue;
                            }
                        }
                        if (this._signedOut || this._accessRevoked) {
                            throw new Error(
                                `layout room ${documentId} authorization failed (${response.status})`
                            );
                        }
                    } else if (response) {
                        lastRefreshedToken = null;
                    }
                    if (response?.ok) {
                        let bytes: Uint8Array | null = null;
                        try {
                            bytes = new Uint8Array(
                                await response.arrayBuffer()
                            );
                        } catch {
                            if (
                                this._disconnected ||
                                this._abortSignal.aborted
                            ) {
                                throw new Error('cloud session disconnected');
                            }
                        }
                        if (bytes && bytes.length > 2) {
                            break;
                        }
                    }
                    if (Date.now() > deadline) {
                        throw new Error(
                            `layout room ${documentId} was not stored in time`
                        );
                    }
                    if (!(await this._sleep(500))) {
                        throw new Error('cloud session disconnected');
                    }
                }
            }
        );
    }

    /**
     * Wait until core, deps and the room layout 2 rooms are connected and
     * synced (an empty room is seeded from this window's state first).
     */
    async waitForLiveRoomsSynced(timeoutMs = 30_000): Promise<void> {
        await this._waitForLiveTransportSynced(timeoutMs);
    }

    private _pendingLiveTransportDocumentIds(): string[] {
        return [
            FONT_CORE_DOCUMENT_ID,
            FONT_DEPS_DOCUMENT_ID,
            ...(this._options.bridge.layoutDocumentIds?.() ?? [])
        ].filter((documentId) => {
            if (!this._desiredDocumentIds.has(documentId)) {
                return false;
            }
            const adapter = this._adapters.get(documentId);
            if (!adapter) {
                return true;
            }
            if (typeof adapter.isTransportSynced === 'function') {
                return !adapter.isTransportSynced();
            }
            return adapter.status !== 'connected';
        });
    }

    private async _waitForLiveTransportSynced(
        timeoutMs = 30_000
    ): Promise<void> {
        if (this._disconnected) {
            throw new Error('cloud session disconnected');
        }
        if (this._accessRevoked) {
            throw new Error('cloud access revoked');
        }
        if (this._signedOut) {
            throw new Error('cloud session signed out');
        }
        if (!this._pendingLiveTransportDocumentIds().length) {
            return;
        }
        const deadline = Date.now() + timeoutMs;
        while (
            !this._disconnected &&
            !this._signedOut &&
            !this._accessRevoked
        ) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                break;
            }
            await new Promise<void>((resolve) => {
                let settled = false;
                let timer: ReturnType<typeof setTimeout> | null = null;
                const wake = () => {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    this._transportSyncWaiters.delete(wake);
                    if (timer !== null) {
                        clearTimeout(timer);
                        this._timers.delete(timer);
                        timer = null;
                    }
                    resolve();
                };
                this._transportSyncWaiters.add(wake);
                timer = this._scheduleTimer(wake, remaining);
                if (timer === null) {
                    wake();
                }
            });
            if (
                !this._disconnected &&
                !this._signedOut &&
                !this._accessRevoked &&
                !this._pendingLiveTransportDocumentIds().length
            ) {
                return;
            }
        }
        if (this._disconnected) {
            throw new Error('cloud session disconnected');
        }
        if (this._accessRevoked) {
            throw new Error('cloud access revoked');
        }
        if (this._signedOut) {
            throw new Error('cloud session signed out');
        }
        console.warn(
            'CloudLiveSession: live shard sync timed out; continuing with HTTP catch-up'
        );
        throw new Error('live shard sync timed out');
    }

    private async _catchUpLiveSubsetAndDeps(): Promise<void> {
        const buffer = textRunBufferGlyphNames();
        const fromNames = liveGlyphDocumentIdsFromSubset(this._options.bridge, [
            ...activeEditorGlyphNames(),
            ...buffer
        ]);
        const liveGlyphs = [
            ...new Set([...this._desiredDocumentIds, ...fromNames])
        ].filter(
            (documentId) =>
                documentId !== FONT_CORE_DOCUMENT_ID &&
                documentId !== FONT_DEPS_DOCUMENT_ID &&
                documentId.startsWith('glyph:')
        );
        const liveGlyphSet = new Set(liveGlyphs);
        const staleResident = collectStaleResidentGlyphIds(
            this._options.bridge,
            {
                excludeDocumentIds: liveGlyphSet,
                residentOnly: true
            }
        ).map(glyphDocumentId);
        const glyphTargets = [
            ...new Set([...liveGlyphs, ...staleResident])
        ].map((documentId) => ({
            documentId
        }));
        try {
            if (glyphTargets.length) {
                // Reconnect must pull the room's glyph bytes. A matching
                // local revision token can still sit on a stale outline
                // when the peer missed the live update while offline.
                await this.catchUpDocuments(glyphTargets, {
                    includeLiveDocuments: true,
                    matchCoreRevision: false
                });
            }
            if (
                this._adapters
                    .get(FONT_DEPS_DOCUMENT_ID)
                    ?.isTransportSynced?.() !== true
            ) {
                await this._withAuthRetry(() =>
                    catchUpCloudDocument({
                        bridge: this._options.bridge,
                        token: this._token,
                        roomUrl: this._roomUrl,
                        websiteBaseUrl: this._options.websiteBaseUrl,
                        assetId: this._options.assetId,
                        documentId: FONT_DEPS_DOCUMENT_ID,
                        signal: this._abortSignal
                    })
                );
            }
            // A layout room's /state is its checkpoint alone, which a synced
            // socket already has (bootstrap or replay from its cursor);
            // only a room without a synced socket is loaded over HTTP.
            await this._catchUpDocumentsOverHttp(
                [
                    ...(this._options.bridge.layoutDocumentIds?.() ?? []),
                    ...(this._options.bridge.retiredLayoutDocumentIds?.() ?? [])
                ].filter(
                    (documentId) =>
                        this._adapters
                            .get(documentId)
                            ?.isTransportSynced?.() !== true
                )
            );
        } catch (error) {
            console.warn('CloudLiveSession: reconnect catch-up failed:', error);
            throw error;
        }
    }
}
