/**
 * WindowSync — BroadcastChannel management for cross-window font syncing.
 *
 * Each editor window creates a WindowSync, which bridges the local
 * PatchSyncEngine ↔ BroadcastChannel. When a new window opens it requests
 * the full Y.Doc state; existing windows respond.
 */

import type { PatchSyncEngine } from './patch-sync-engine';
import type { ChangeLogEntry } from './change-log';
import { assertEncodableDocumentState } from './cloud-document-encode-gate';
import {
    documentIsLoaded,
    HeldDocumentDeltas,
    subscribeDocumentLoaded
} from './cloud-adapter-held-deltas';
import { isCompleteDocumentState } from './yjs-update-integrity';
import {
    documentInstanceOf,
    unsentRowIsIntegrated
} from './cloud-adapter-wal-restore';
import {
    isReadOnlyFontError,
    noticeReadOnlyRefusal
} from './glyph-canvas/edit-refusal-notice';
import { recordCollabTrace } from './collab-trace';
import { Logger } from './logger';
import APP_SETTINGS from './settings';
import {
    LivePreviewThrottle,
    type LinkedLivePreviewReceiver,
    type LivePreviewPayload
} from './linked-live-preview';
import type {
    CollaborationLogItem,
    CollaboratorTouchSnapshot
} from './patch-sync-engine';
import {
    createLinkedWindowCatchUpEnvelope,
    isCollaborationMessageEnvelope,
    toWireReplayValues,
    withFullReplayValues,
    type CollaborationMessageEnvelope
} from './collaboration-message';
import {
    FONT_CORE_DOCUMENT_ID,
    FONT_DEPS_DOCUMENT_ID,
    glyphDocumentId
} from './filesystem-plugins/cloud-document-set';
import {
    catalogFromCoreJson,
    listGlyphRecords
} from './filesystem-plugins/cloud-glyph-catalog';

/**
 * True when this URL should take the main window's resident font, not reopen
 * the source. A linked window (`?linked=N`) always does, also after a reload:
 * reopening the source would give it a second, diverging document.
 */
export function isLinkedPeerSnapshotSearch(search: string): boolean {
    try {
        const params = new URLSearchParams(search);
        return params.has('sync') || params.has('linked');
    } catch {
        return false;
    }
}

/** URL parameter that carries the main window's channel to its linked windows. */
export const SYNC_CHANNEL_QUERY_PARAM = 'syncChannel';

/**
 * A fresh BroadcastChannel name for a main window's document. It does not
 * depend on the font path, so Save As keeps linked windows connected and
 * another window that opens the old path never joins this document.
 */
export function createWindowSyncChannelName(): string {
    const id =
        typeof crypto !== 'undefined' && crypto.randomUUID
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return `counterpunch-font:${id}`;
}

/** The main window's channel for a linked window, from its URL. */
export function linkedWindowSyncChannel(search: string): string | null {
    try {
        return new URLSearchParams(search).get(SYNC_CHANNEL_QUERY_PARAM);
    } catch {
        return null;
    }
}

function mainWindowLockName(sessionId: string, channelName: string): string {
    return `counterpunch-main:${sessionId}:${channelName}`;
}

function lockManager(): LockManager | null {
    if (typeof navigator === 'undefined') {
        return null;
    }
    const locks = (navigator as Navigator & { locks?: LockManager }).locks;
    return locks && typeof locks.request === 'function' ? locks : null;
}

function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError';
}

/**
 * The linked-window bootstrap history: the last `limit` entries, extended
 * back so no history item is split (a partial item would undo partially).
 */
export function linkedWindowChangeLogSlice(
    changeLog: ChangeLogEntry[],
    limit: number
): ChangeLogEntry[] {
    let start = Math.max(0, changeLog.length - limit);
    while (
        start > 0 &&
        changeLog[start].historyItemId === changeLog[start - 1].historyItemId
    ) {
        start -= 1;
    }
    return changeLog.slice(start);
}

/** Glyph shards per BroadcastChannel message while seeding a linked window. */
const LINKED_WINDOW_GLYPH_BATCH = 32;
const FULL_STATE_TRANSFER_TIMEOUT_MS = 60000;
const MISSING_GLYPH_HYDRATION_DELAY_MS = 200;
const MISSING_GLYPH_HYDRATION_RETRY_BASE_MS = 500;
const MISSING_GLYPH_HYDRATION_RETRY_MAX_MS = 16000;

export type MissingGlyphHydrationState =
    | { kind: 'idle' }
    | {
          kind: 'scheduled';
          timer: ReturnType<typeof setTimeout>;
          pendingGlyphIds: Set<string>;
      }
    | {
          kind: 'in-flight';
          inFlightGlyphIds: Set<string>;
          pendingGlyphIds: Set<string>;
          attempt: number;
      }
    | {
          kind: 'retry-waiting';
          timer: ReturnType<typeof setTimeout>;
          pendingGlyphIds: Set<string>;
          attempt: number;
          delayMs: number;
      };

export type SparseResidencyRelay = {
    sparse: boolean;
    workingGlyphIds: string[];
    residentGlyphIds: string[];
    previewOnly: boolean;
};

export type CloudBootstrapGateState =
    { kind: 'ready' } | { kind: 'holding'; pendingRequests: number };

export type FullStateBootstrapState =
    | { kind: 'idle' }
    | {
          kind: 'requested';
          resolve: (() => void) | null;
          reject: ((error: unknown) => void) | null;
          timer: ReturnType<typeof setTimeout> | null;
      }
    | {
          kind: 'receiving';
          transferId: string;
          residency: SparseResidencyRelay | null;
          seedDocuments: Array<{ documentId: string; bytes: Uint8Array }>;
          glyphCount: number;
          resolve: (() => void) | null;
          reject: ((error: unknown) => void) | null;
          timer: ReturnType<typeof setTimeout> | null;
      }
    | {
          kind: 'seeding';
          seedDocuments: Array<{ documentId: string; bytes: Uint8Array }>;
          resolve: (() => void) | null;
          reject: ((error: unknown) => void) | null;
      }
    | { kind: 'applied' }
    | { kind: 'failed'; error: unknown };

export type MainLivenessState =
    | { kind: 'main'; lockRelease: (() => void) | null }
    | {
          kind: 'linked-alive';
          misses: number;
          awaitingReply: boolean;
          lockWatch: AbortController | null;
          pingTimer: ReturnType<typeof setInterval> | null;
      }
    | {
          kind: 'linked-missing';
          lockWatch: AbortController | null;
          pingTimer: ReturnType<typeof setInterval> | null;
      }
    | { kind: 'linked-detached' }
    | {
          kind: 'claiming-main';
          probeTimer: ReturnType<typeof setTimeout> | null;
      };

export type LivePreviewSenderState =
    | { kind: 'idle' }
    | {
          kind: 'active';
          previewId: string;
          lastAt: number;
          committed: boolean;
      };

export type SnapshotSendState =
    { kind: 'idle' } | { kind: 'sending'; tail: Promise<void> };

export type MicrotaskFlushQueueState<T> =
    { kind: 'idle'; queue: T[] } | { kind: 'scheduled'; queue: T[] };

export type LinkedWindowHydrationRequest = {
    text?: string;
    glyphNames?: string[];
    purpose?: 'ui' | 'compile';
};

const console = new Logger('WindowSync');

type BinaryPayload = number[] | Uint8Array | ArrayBuffer;

type YjsUpdatePacket = {
    update: BinaryPayload;
    collaborationMessage?: CollaborationMessageEnvelope;
    documentId?: string;
    /** Edit burst the packet belongs to; main relays it to the room merged. */
    burstKey?: string;
    /** Main relays another person’s cloud edit; linked undo must respect it. */
    fromCollaborator?: boolean;
    /** Glyph rows a glyph-revision stamp announces; main holds it for them. */
    dependsOn?: string[];
};

type CloudConnectionRelayState = {
    assetId: string | null;
    status: string;
    detail?: string;
    pendingSyncCount?: number;
    transferActivity?: 'idle' | 'sending' | 'receiving';
    /** Main's verdict on writes: role, access, sign-in, outbox health. */
    canMutate?: boolean;
    /** A lasting message about this font (role change, billing). */
    notice?: { kind: string; title: string; tone: 'warning' | 'error' };
    /** The offline strip’s level (offline-edit-limit.ts). */
    offlineLevel?: 'none' | 'offline' | 'paused';
    /**
     * Why main's engine refuses local edits to this font (the user may only
     * view it), or null when it accepts them. Linked windows' engines follow
     * it; absent when the message is about another font.
     */
    readOnlyReason?: string | null;
};

// ── Protocol message types ──────────────────────────────────────────

interface YjsUpdateMsg {
    type: 'yjs-update';
    updates: YjsUpdatePacket[];
    windowId: string;
    sessionId: string;
}

interface FullStateRequestMsg {
    type: 'full-state-request';
    windowId: string;
    sessionId: string;
}

type SnapshotDocument = { documentId: string; state: BinaryPayload };

interface FullStateBeginMsg {
    type: 'full-state-begin';
    documents: SnapshotDocument[];
    changeLog: ChangeLogEntry[];
    collaboratorTouchState?: CollaboratorTouchSnapshot;
    collaborationLog: CollaborationLogItem[];
    cloudRelayState?: CloudConnectionRelayState;
    residency: SparseResidencyRelay;
    transferId: string;
    windowId: string;
    sessionId: string;
}

interface FullStateGlyphsMsg {
    type: 'full-state-glyphs';
    documents: SnapshotDocument[];
    transferId: string;
    windowId: string;
    sessionId: string;
}

interface FullStateEndMsg {
    type: 'full-state-end';
    transferId: string;
    glyphCount: number;
    windowId: string;
    sessionId: string;
}

interface FullStateAbortMsg {
    type: 'full-state-abort';
    transferId: string;
    error: string;
    windowId: string;
    sessionId: string;
}

interface HydrationRequestMsg {
    type: 'hydration-request';
    requestId: string;
    text?: string;
    glyphNames?: string[];
    purpose?: 'ui' | 'compile';
    windowId: string;
    sessionId: string;
}

interface HydrationResultMsg {
    type: 'hydration-result';
    requestId: string;
    glyphNames: string[];
    error?: string;
    windowId: string;
    sessionId: string;
}

interface SparseResidencyMsg {
    type: 'sparse-residency';
    residency: SparseResidencyRelay;
    windowId: string;
    sessionId: string;
}

/** Glyph revision tokens main received from the room's feed. */
interface GlyphRevisionsMsg {
    type: 'glyph-revisions';
    revisions: Array<{ glyphId: string; revision: string }>;
    windowId: string;
    sessionId: string;
}

interface WindowClosingMsg {
    type: 'window-closing';
    windowId: string;
    sessionId: string;
}

interface MainWindowClosingMsg {
    type: 'main-window-closing';
    windowId: string;
    sessionId: string;
}

interface CloudConnectionStatusMsg {
    type: 'cloud-connection-status';
    state: CloudConnectionRelayState;
    windowId: string;
    sessionId: string;
}

/** Main could not store an edit for the cloud; linked windows show it too. */
interface CloudPersistFailedMsg {
    type: 'cloud-persist-failed';
    detail: { documentId?: string; reason?: string; storageFull?: boolean };
    windowId: string;
    sessionId: string;
}

/** Main's answer to `main-ping` (liveness fallback without Web Locks). */
interface MainHeartbeatMsg {
    type: 'main-heartbeat';
    windowId: string;
    sessionId: string;
    at: number;
}

interface MainPingMsg {
    type: 'main-ping';
    windowId: string;
    sessionId: string;
}

/** Main dropped this document (it opens another font); linked windows wait read-only. */
interface MainDetachedMsg {
    type: 'main-detached';
    windowId: string;
    sessionId: string;
}

interface ClaimMainMsg {
    type: 'claim-main';
    windowId: string;
    sessionId: string;
}

/**
 * An undo or redo failed part way in the sending window and its history
 * entry was taken back there (the engine's `history-replay-failed`). The
 * entry may already have reached the other windows with the replay's
 * packets; each takes it back too, so every window's history matches.
 */
export type HistoryEntryTakeBack = {
    historyAction: 'undo' | 'redo';
    /** The history item the failed undo or redo was for. */
    targetHistoryItemId: string;
    /**
     * The taken-back entry's own history item id, when the engine names it
     * (`takenBackHistoryItemId` in the event detail); null when it does not.
     */
    entryHistoryItemId: string | null;
    /** The window whose replay failed: the entry's author. */
    windowId: string;
};

/** What the engine's `history-replay-failed` event carries. */
export type HistoryReplayFailedDetail = {
    historyAction?: 'undo' | 'redo';
    historyItemId?: string;
    reason?: string;
    documentIdsNotRolledBack?: string[];
    /** The taken-back entry's own history item id, if the engine names it. */
    takenBackHistoryItemId?: string;
};

/**
 * The engine hook that takes a relayed entry back: true when it found and
 * removed the entry, false when this window does not hold it. Optional
 * until the engine provides it.
 */
type HistoryTakeBackEngine = {
    takeBackHistoryEntry?: (takeBack: HistoryEntryTakeBack) => boolean;
};

interface HistoryEntryTakenBackMsg {
    type: 'history-entry-taken-back';
    takeBack: HistoryEntryTakeBack;
    windowId: string;
    sessionId: string;
}

/** A drag or key burst in progress; the commit follows as a `yjs-update`. */
interface LivePreviewMsg {
    type: 'live-preview';
    previewId: string;
    payload: LivePreviewPayload;
    windowId: string;
    sessionId: string;
}

interface LivePreviewEndMsg {
    type: 'live-preview-end';
    previewId: string;
    windowId: string;
    sessionId: string;
}

type SyncMessage =
    | HistoryEntryTakenBackMsg
    | LivePreviewMsg
    | LivePreviewEndMsg
    | YjsUpdateMsg
    | FullStateRequestMsg
    | FullStateBeginMsg
    | FullStateGlyphsMsg
    | FullStateEndMsg
    | FullStateAbortMsg
    | HydrationRequestMsg
    | HydrationResultMsg
    | SparseResidencyMsg
    | GlyphRevisionsMsg
    | WindowClosingMsg
    | MainWindowClosingMsg
    | CloudConnectionStatusMsg
    | CloudPersistFailedMsg
    | MainHeartbeatMsg
    | MainPingMsg
    | MainDetachedMsg
    | ClaimMainMsg;

/**
 * Lets other tasks run between snapshot batches. A hidden main window
 * throttles setTimeout to one call per second (per minute after a while),
 * which would stretch a large snapshot past the linked window’s timeout.
 * Message events are not throttled.
 */
function yieldToEventLoop(): Promise<void> {
    if (typeof MessageChannel === 'undefined') {
        return new Promise((resolve) => setTimeout(resolve, 0));
    }
    return new Promise((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
            channel.port1.close();
            channel.port2.close?.();
            resolve();
        };
        channel.port2.postMessage(null);
    });
}

const MAIN_PING_INTERVAL_MS = 2000;
const MAIN_PING_MISSES_BEFORE_LATCH = 3;
const MAIN_CLAIM_PROBE_MS = 1000;
const LINKED_BOOTSTRAP_HISTORY_LIMIT = 80;

const WINDOW_SYNC_MESSAGE_TYPES = new Set([
    'yjs-update',
    'full-state-request',
    'full-state-begin',
    'full-state-glyphs',
    'full-state-end',
    'full-state-abort',
    'hydration-request',
    'hydration-result',
    'sparse-residency',
    'glyph-revisions',
    'window-closing',
    'main-window-closing',
    'cloud-connection-status',
    'cloud-persist-failed',
    'main-heartbeat',
    'main-ping',
    'main-detached',
    'claim-main',
    'live-preview',
    'live-preview-end',
    'history-entry-taken-back'
]);

export function parseWindowSyncMessage(raw: unknown): SyncMessage | null {
    if (!raw || typeof raw !== 'object') {
        return null;
    }
    const msg = raw as Record<string, unknown>;
    if (
        typeof msg.type !== 'string' ||
        !WINDOW_SYNC_MESSAGE_TYPES.has(msg.type)
    ) {
        return null;
    }
    if (typeof msg.sessionId !== 'string' || typeof msg.windowId !== 'string') {
        return null;
    }
    return msg as unknown as SyncMessage;
}

// ── WindowSync class ────────────────────────────────────────────────

export class WindowSync {
    private static _timingLoggingEnabled = false;
    private _channel: BroadcastChannel | null = null;
    private _bridge: PatchSyncEngine;
    private _peers = new Set<string>();
    /** Documents whose packet failed to apply here; later ones are refused. */
    private readonly _stoppedDocuments = new Set<string>();
    /**
     * Main only: linked-window packets main refused because the font was
     * read-only, per document in arrival order. Each one went on to the
     * cloud relay, which keeps it in main's write-ahead log unsent. Once
     * main accepts edits again they go into main's document, in order,
     * before that document's next linked packet, so it builds on them.
     */
    private readonly _refusedWhileReadOnly = new Map<
        string,
        YjsUpdatePacket[]
    >();
    /**
     * Packets for a glyph or layout document this window has not loaded:
     * they wait, in arrival order, for its full load (a catch-up state, a
     * snapshot, or a load by another path), then apply in that order.
     */
    private readonly _heldUntilLoaded =
        new HeldDocumentDeltas<YjsUpdatePacket>();
    /** Packets already handed to main's cloud relay (prevents double-relay after read-only -> held transition). */
    private readonly _relayedToCloud = new WeakSet<YjsUpdatePacket>();
    private _fullStateBootstrap: FullStateBootstrapState = { kind: 'idle' };
    private _mainWindowClosingListeners = new Set<() => void>();
    private _outboundFlush: MicrotaskFlushQueueState<YjsUpdatePacket> = {
        kind: 'idle',
        queue: []
    };
    /** @internal Compatibility projection over `_outboundFlush` for legacy tests. */
    private get _pendingOutboundPackets(): YjsUpdatePacket[] {
        return this._outboundFlush.queue;
    }
    private set _pendingOutboundPackets(packets: YjsUpdatePacket[]) {
        this._outboundFlush = {
            kind: this._outboundFlush.kind,
            queue: packets
        };
    }
    /** @internal Compatibility projection over `_outboundFlush` for legacy tests. */
    private get _outboundFlushScheduled(): boolean {
        return this._outboundFlush.kind === 'scheduled';
    }
    private set _outboundFlushScheduled(scheduled: boolean) {
        this._outboundFlush = {
            kind: scheduled ? 'scheduled' : 'idle',
            queue: this._outboundFlush.queue
        };
    }
    /** Take-backs that wait for the inbound packets queued before them. */
    private _pendingHistoryTakeBacks: HistoryEntryTakeBack[] = [];
    /** Take-backs that already removed an entry while sibling shards remain held. */
    private readonly _matchedHistoryTakeBacks =
        new WeakSet<HistoryEntryTakeBack>();
    private _livePreviewReceiver: LinkedLivePreviewReceiver | null = null;
    private _livePreviewSender: LivePreviewSenderState = { kind: 'idle' };
    private _livePreviewSerial = 0;
    private _livePreviewThrottle = new LivePreviewThrottle<LivePreviewPayload>(
        (payload) => {
            if (
                this._livePreviewSender.kind !== 'active' ||
                this._livePreviewSender.committed
            ) {
                return;
            }
            this._send({
                type: 'live-preview',
                previewId: this._livePreviewSender.previewId,
                payload,
                windowId: this._bridge.windowId,
                sessionId: this._sessionId
            });
        },
        APP_SETTINGS.LINKED_LIVE_PACE_MS
    );
    private _inboundFlush: MicrotaskFlushQueueState<YjsUpdateMsg> = {
        kind: 'idle',
        queue: []
    };
    /** @internal Compatibility projection over `_inboundFlush` for legacy tests. */
    private get _pendingYjsMessages(): YjsUpdateMsg[] {
        return this._inboundFlush.queue;
    }
    private set _pendingYjsMessages(messages: YjsUpdateMsg[]) {
        this._inboundFlush = {
            kind: this._inboundFlush.kind,
            queue: messages
        };
    }
    /** @internal Compatibility projection over `_inboundFlush` for legacy tests. */
    private get _inboundFlushScheduled(): boolean {
        return this._inboundFlush.kind === 'scheduled';
    }
    private set _inboundFlushScheduled(scheduled: boolean) {
        this._inboundFlush = {
            kind: scheduled ? 'scheduled' : 'idle',
            queue: this._inboundFlush.queue
        };
    }
    private _sessionId: string;
    private _channelName: string;
    private _cloudBootstrapGate: CloudBootstrapGateState = { kind: 'ready' };
    private _residentSnapshotConsumer:
        ((fontData: Record<string, unknown>) => void) | null = null;
    private _pendingResidency: SparseResidencyRelay | null = null;
    private _snapshotSend: SnapshotSendState = { kind: 'idle' };
    private _hydrationServeChain: Promise<void> = Promise.resolve();
    private _missingGlyphHydration: MissingGlyphHydrationState = {
        kind: 'idle'
    };
    private _glyphCatalogIndexCache: {
        fontJson: Record<string, unknown>;
        catalogRef: unknown;
        glyphsRef: unknown;
        glyphsLength: number;
        idByName: Map<string, string>;
        nameById: Map<string, string>;
    } | null = null;
    private _hydrationRequests = new Map<
        string,
        {
            resolve: (names: string[]) => void;
            reject: (error: unknown) => void;
            timer: ReturnType<typeof setTimeout>;
        }
    >();
    private _inFlightHydrationByKey = new Map<string, Promise<string[]>>();
    private _mainLiveness: MainLivenessState = {
        kind: 'main',
        lockRelease: null
    };
    private _destroyed = false;
    private _localUpdateUnsubscribe: () => void = () => {};
    private _glyphRevisionFeedUnsubscribe: () => void = () => {};
    private _documentLoadedUnsubscribe: () => void = () => {};
    private _readOnlyChangedUnsubscribe: () => void = () => {};

    static enableTimingLogging(): void {
        WindowSync._timingLoggingEnabled = true;
        console.log('Timing logging enabled');
    }

    static disableTimingLogging(): void {
        WindowSync._timingLoggingEnabled = false;
        console.log('Timing logging disabled');
    }

    constructor(bridge: PatchSyncEngine, channelName: string) {
        this._bridge = bridge;
        this._sessionId = window.windowRole?.sessionId ?? 'main';
        this._channelName = channelName;

        if (typeof BroadcastChannel !== 'undefined') {
            this._bindChannel(channelName);

            // Wire bridge's local updates to broadcast. The broadcast itself is
            // microtask-batched so a single user transaction that emits several
            // Yjs updates produces one channel message and one receiver refresh.
            const onLocalUpdate: Parameters<
                PatchSyncEngine['onLocalUpdate']
            >[0] = (
                _update,
                collaborationMessage,
                entries,
                documentId,
                meta
            ) => {
                // Linked windows share this history: they need the full
                // replay values the cloud envelope leaves out.
                this._queueOutboundBroadcast(
                    _update,
                    isCollaborationMessageEnvelope(collaborationMessage)
                        ? withFullReplayValues(collaborationMessage, entries)
                        : collaborationMessage,
                    documentId,
                    meta?.burstKey
                );
            };
            bridge.onLocalUpdate(onLocalUpdate);
            this._localUpdateUnsubscribe = () => {
                bridge.offLocalUpdate?.(onLocalUpdate);
            };
            this._glyphRevisionFeedUnsubscribe =
                bridge.onGlyphRevisionFeed?.((glyphIds) => {
                    this._sendGlyphRevisions(glyphIds);
                }) ?? (() => {});
            // Packets held until their document loads apply as soon as it
            // does, not only when the next packet arrives.
            this._documentLoadedUnsubscribe = subscribeDocumentLoaded(
                bridge,
                () => this.drainDeltasHeldUntilLoaded()
            );
            // Linked packets main refused while read-only go into main's
            // document as soon as it accepts edits again, not only before
            // that document's next linked packet.
            this._readOnlyChangedUnsubscribe =
                bridge.onReadOnlyChanged?.((reason) => {
                    if (reason === null && this._refusedWhileReadOnly.size) {
                        queueMicrotask(() =>
                            this._replayAllRefusedLinkedPackets()
                        );
                    }
                }) ?? (() => {});
            window.addEventListener?.(
                'cloud-persist-failed',
                this._onCloudPersistFailed
            );
            window.addEventListener?.(
                'history-replay-failed',
                this._onHistoryReplayFailed
            );
            window.addEventListener?.('online', this._onOnline);
        }

        this._startMainLiveness();
    }

    /**
     * This window's undo or redo failed and its entry was taken back. Tell
     * the other windows, after every packet queued before it (the replay's
     * own and its rollback), so each takes the entry back after it arrived.
     */
    private _onHistoryReplayFailed = (event: Event): void => {
        const detail =
            (event as CustomEvent<HistoryReplayFailedDetail | undefined>)
                .detail ?? {};
        const { historyAction, historyItemId } = detail;
        if (
            (historyAction !== 'undo' && historyAction !== 'redo') ||
            typeof historyItemId !== 'string' ||
            !historyItemId
        ) {
            console.error(
                'history-replay-failed without its history item; linked windows can’t take the entry back',
                detail
            );
            recordCollabTrace('history-take-back-unsent', [], {
                historyAction: historyAction ?? null,
                historyItemId: historyItemId ?? null
            });
            return;
        }
        const takeBack: HistoryEntryTakeBack = {
            historyAction,
            targetHistoryItemId: historyItemId,
            entryHistoryItemId:
                typeof detail.takenBackHistoryItemId === 'string' &&
                detail.takenBackHistoryItemId
                    ? detail.takenBackHistoryItemId
                    : null,
            windowId: this._bridge.windowId
        };
        this._flushOutboundBroadcast();
        const sent = this._send({
            type: 'history-entry-taken-back',
            takeBack,
            windowId: this._bridge.windowId,
            sessionId: this._sessionId
        });
        recordCollabTrace('history-take-back-sent', [], {
            ...takeBack,
            sent
        });
    };

    /** Take back relayed history entries once the packets before them applied. */
    private _applyHistoryTakeBacks(): void {
        if (this._destroyed || !this._pendingHistoryTakeBacks.length) {
            return;
        }
        const takeBacks = this._pendingHistoryTakeBacks;
        this._pendingHistoryTakeBacks = [];
        const engine = this._bridge as PatchSyncEngine & HistoryTakeBackEngine;
        const hasPendingPackets =
            this._heldUntilLoaded.documentIds().length > 0 ||
            this._refusedWhileReadOnly.size > 0;
        for (const takeBack of takeBacks) {
            if (typeof engine.takeBackHistoryEntry !== 'function') {
                console.error(
                    'This window can’t take back a history entry another window took back; its history may still list it',
                    takeBack
                );
                recordCollabTrace('history-take-back-unsupported', [], {
                    ...takeBack
                });
                continue;
            }
            const removed = engine.takeBackHistoryEntry(takeBack);
            if (removed) {
                recordCollabTrace('history-entry-taken-back', [], {
                    ...takeBack
                });
                if (hasPendingPackets) {
                    // Sibling shards from the same multi-document replay may
                    // still be held until loaded or read-only lifts; keep the
                    // take-back armed until those queues drain.
                    this._matchedHistoryTakeBacks.add(takeBack);
                    this._pendingHistoryTakeBacks.push(takeBack);
                }
            } else if (hasPendingPackets) {
                // The entry may come with a packet still held until its
                // document loads or until read-only lifts: try again after
                // those apply.
                this._pendingHistoryTakeBacks.push(takeBack);
            } else if (!this._matchedHistoryTakeBacks.has(takeBack)) {
                // This window never got the entry (it opened after it, or
                // the replay failed before anything was sent).
                recordCollabTrace('history-take-back-unmatched', [], {
                    ...takeBack
                });
            }
        }
    }

    private _receiveHistoryTakeBack(takeBack: HistoryEntryTakeBack): void {
        if (
            !takeBack ||
            (takeBack.historyAction !== 'undo' &&
                takeBack.historyAction !== 'redo') ||
            typeof takeBack.targetHistoryItemId !== 'string' ||
            typeof takeBack.windowId !== 'string' ||
            (takeBack.entryHistoryItemId !== null &&
                typeof takeBack.entryHistoryItemId !== 'string')
        ) {
            console.warn('WindowSync: ignored a malformed history take-back');
            return;
        }
        this._pendingHistoryTakeBacks.push(takeBack);
        if (
            this._inboundFlush.kind === 'scheduled' ||
            this._hasBootstrapPromise() ||
            this._inboundFlush.queue.length > 0
        ) {
            // Packets that arrived before it apply first; the inbound
            // flush takes it back after them.
            return;
        }
        this._applyHistoryTakeBacks();
    }

    private _onCloudPersistFailed = (event: Event): void => {
        if (window.windowRole?.isMainWindow?.() !== true) {
            return;
        }
        this.broadcastCloudPersistFailure(
            (event as CustomEvent<CloudPersistFailedMsg['detail']>).detail ?? {}
        );
    };

    /** Current main-window cloud bootstrap gate state. */
    get cloudBootstrapGateState(): CloudBootstrapGateState {
        return this._cloudBootstrapGate;
    }

    /** Current full-state bootstrap lifecycle state. */
    get fullStateBootstrapState(): FullStateBootstrapState {
        return this._fullStateBootstrap;
    }

    /** Current main-window liveness lifecycle state. */
    get mainLivenessState(): MainLivenessState {
        return this._mainLiveness;
    }

    /** Current missing-glyph sparse hydration retry state. */
    get missingGlyphHydrationState(): MissingGlyphHydrationState {
        return this._missingGlyphHydration;
    }

    /** Current full-state snapshot send serialization state. */
    get snapshotSendState(): SnapshotSendState {
        return this._snapshotSend;
    }

    /** Current outbound microtask broadcast batch state. */
    get outboundFlushState(): MicrotaskFlushQueueState<YjsUpdatePacket> {
        return this._outboundFlush;
    }

    /** Current inbound microtask apply batch state. */
    get inboundFlushState(): MicrotaskFlushQueueState<YjsUpdateMsg> {
        return this._inboundFlush;
    }

    private _onOnline = (): void => {
        this._wakeMissingGlyphHydrationRetry();
    };

    /**
     * True when a linked window has latched read-only because main went away,
     * detached from this document, or is currently claiming main.
     */
    get mainMissingLatched(): boolean {
        return (
            this._mainLiveness.kind === 'linked-missing' ||
            this._mainLiveness.kind === 'linked-detached' ||
            this._mainLiveness.kind === 'claiming-main'
        );
    }

    private _hasBootstrapPromise(): boolean {
        const state = this._fullStateBootstrap;
        return (
            state.kind === 'requested' ||
            state.kind === 'receiving' ||
            state.kind === 'seeding'
        );
    }

    private _isAwaitingFullState(): boolean {
        return (
            this._fullStateBootstrap.kind === 'requested' ||
            this._fullStateBootstrap.kind === 'receiving'
        );
    }

    private _hasAppliedFullStateSnapshot(): boolean {
        return (
            this._fullStateBootstrap.kind === 'seeding' ||
            this._fullStateBootstrap.kind === 'applied'
        );
    }

    /**
     * Reload this window as main and replay the local WAL — only once main
     * is really gone. With Web Locks this window takes main's lock and keeps
     * it until it unloads, so a second linked window cannot also claim.
     */
    claimMainWindow(): void {
        if (
            this._destroyed ||
            window.windowRole?.isMainWindow?.() === true ||
            this._mainLiveness.kind === 'linked-detached' ||
            this._mainLiveness.kind === 'claiming-main'
        ) {
            return;
        }
        const locks = lockManager();
        if (locks) {
            this._releaseMainLivenessTimersAndWatch();
            this._mainLiveness = {
                kind: 'claiming-main',
                probeTimer: null
            };
            void locks
                .request(
                    this._mainLockName(),
                    { ifAvailable: true },
                    (lock: Lock | null) => {
                        if (
                            this._destroyed ||
                            this._mainLiveness.kind !== 'claiming-main'
                        ) {
                            return undefined;
                        }
                        if (!lock) {
                            this._noteMainAlive();
                            return undefined;
                        }
                        this._becomeMainWindow();
                        return new Promise<void>(() => {});
                    }
                )
                .catch((error: unknown) => {
                    console.warn('WindowSync: claiming main failed', error);
                    if (
                        !this._destroyed &&
                        this._mainLiveness.kind === 'claiming-main'
                    ) {
                        this._latchMainMissing();
                    }
                });
            return;
        }
        this._releaseMainLivenessTimersAndWatch();
        this._sendMainPing();
        const probeTimer = setTimeout(() => {
            if (
                this._destroyed ||
                this._mainLiveness.kind !== 'claiming-main'
            ) {
                return;
            }
            this._mainLiveness.probeTimer = null;
            this._becomeMainWindow();
        }, MAIN_CLAIM_PROBE_MS);
        this._mainLiveness = {
            kind: 'claiming-main',
            probeTimer
        };
    }

    private _becomeMainWindow(): void {
        this._send({
            type: 'claim-main',
            windowId: this._bridge.windowId,
            sessionId: this._sessionId
        });
        const url = new URL(window.location.href);
        url.searchParams.delete('linked');
        url.searchParams.delete('sync');
        url.searchParams.delete(SYNC_CHANNEL_QUERY_PARAM);
        window.location.assign(url.toString());
    }

    /**
     * Call this when a new window opens with `sync=true`.
     *
     * Pre-registers a pending worker-document sync promise with
     * FontCompilation so that any editing compile that fires before the
     * resident snapshot arrives waits for the linked-window bootstrap
     * instead of failing with "requires a ready worker Yjs document".
     * (Compilation edit policy rule 24: cached editing compiles MUST wait
     * for the tracked worker-document sync whenever the gate is closed.)
     */
    requestFullState(): void {
        if (
            this._fullStateBootstrap.kind === 'requested' ||
            this._fullStateBootstrap.kind === 'receiving'
        ) {
            // Preserve the active in-flight bootstrap promise/timer; just
            // re-send the request so main can answer if the first was missed.
            this._send({
                type: 'full-state-request',
                windowId: this._bridge.windowId,
                sessionId: this._sessionId
            });
            return;
        }
        if (this._fullStateBootstrap.kind === 'seeding') {
            return;
        }

        const fontCompilation = window.fontCompilation;
        let resolve: (() => void) | null = null;
        let reject: ((error: unknown) => void) | null = null;
        if (fontCompilation) {
            fontCompilation.setWorkerCacheDocumentReady?.(false);

            const bootstrapPromise = new Promise<void>((res, rej) => {
                resolve = res;
                reject = rej;
            });

            // Track this as a pending worker-document sync so
            // awaitWorkerDocumentSync() in compileEditingFromJsonCached
            // blocks until the linked-window seedYdoc completes.
            // The ready gate is closed above before the request is sent, so
            // early compiles always wait for this pending bootstrap.
            fontCompilation.trackWorkerDocumentSync(bootstrapPromise);
        }

        this._fullStateBootstrap = {
            kind: 'requested',
            resolve,
            reject,
            timer: null
        };
        if (fontCompilation) {
            // Safety timeouts: if the main window never responds (closed,
            // crashed, or on a different font), reject the bootstrap promise
            // so compiles don't hang forever. workerCacheDocumentReady is
            // already false, so the compile will fail after
            // awaitWorkerDocumentSync rejects.
            this._armFullStateTimeout();
        }

        this._send({
            type: 'full-state-request',
            windowId: this._bridge.windowId,
            sessionId: this._sessionId
        });
    }

    /** Called once the resident snapshot has been materialized into font JSON. */
    setResidentSnapshotConsumer(
        consumer: (fontData: Record<string, unknown>) => void
    ): void {
        this._residentSnapshotConsumer = consumer;
    }

    /** Announce that this window is closing. */
    announceClose(): void {
        this._send({
            type: 'window-closing',
            windowId: this._bridge.windowId,
            sessionId: this._sessionId
        });
    }

    /**
     * Resolve or reject the pending full-state bootstrap promise.
     * Pass null to resolve (bootstrap succeeded), or an Error to reject.
     * Clears the timeout and transitions the bootstrap state machine so
     * subsequent calls are no-ops and failed transfers never flush queued
     * updates or history take-backs.
     */
    private _resolveFullStateBootstrap(error: unknown | null): void {
        const prev = this._fullStateBootstrap;
        let resolve: (() => void) | null = null;
        let reject: ((error: unknown) => void) | null = null;
        if (prev.kind === 'requested' || prev.kind === 'receiving') {
            if (prev.timer !== null) {
                clearTimeout(prev.timer);
            }
            resolve = prev.resolve;
            reject = prev.reject;
        } else if (prev.kind === 'seeding') {
            resolve = prev.resolve;
            reject = prev.reject;
        }

        if (error) {
            this._fullStateBootstrap = { kind: 'failed', error };
            reject?.(error);
            return;
        }

        this._fullStateBootstrap = { kind: 'applied' };
        resolve?.();
        if (this._destroyed) {
            return;
        }

        if (
            (this._inboundFlush.queue.length > 0 ||
                this._pendingResidency ||
                this._hasLoadedHeldDeltas()) &&
            this._inboundFlush.kind === 'idle'
        ) {
            this._inboundFlush = {
                kind: 'scheduled',
                queue: this._inboundFlush.queue
            };
            queueMicrotask(() => this._flushPendingYjsUpdates());
        } else if (
            this._pendingHistoryTakeBacks.length > 0 &&
            this._inboundFlush.kind === 'idle'
        ) {
            // A take-back that arrived during the bootstrap waited for it;
            // with no packets left to apply first, it runs now.
            queueMicrotask(() => {
                if (
                    this._inboundFlush.kind === 'idle' &&
                    !this._hasBootstrapPromise()
                ) {
                    this._applyHistoryTakeBacks();
                }
            });
        }
    }

    private _failFullStateTransfer(error: unknown): void {
        this._resolveFullStateBootstrap(error);
    }

    announceMainWindowClosing(): void {
        this._send({
            type: 'main-window-closing',
            windowId: this._bridge.windowId,
            sessionId: this._sessionId
        });
    }

    broadcastDocumentCatchUp(documentId: string, update: Uint8Array): void {
        this.broadcastCloudRelayUpdate(
            update,
            createLinkedWindowCatchUpEnvelope(
                documentId,
                this._bridge.windowId
            ),
            documentId
        );
    }

    /**
     * Relay multiple document catch-ups in chunked `yjs-update` batches so
     * linked windows apply each batch inside one `runWithBatchedRemoteAfterSync`
     * instead of rebuilding the font model once per glyph.
     */
    broadcastDocumentCatchUpBatch(
        items: ReadonlyArray<{ documentId: string; update: Uint8Array }>
    ): void {
        if (!items.length) {
            return;
        }
        if (items.length === 1) {
            this.broadcastDocumentCatchUp(items[0].documentId, items[0].update);
            return;
        }
        for (
            let index = 0;
            index < items.length;
            index += LINKED_WINDOW_GLYPH_BATCH
        ) {
            const chunk = items.slice(index, index + LINKED_WINDOW_GLYPH_BATCH);
            this._sendYjsUpdate(
                chunk.map(({ documentId, update }) => ({
                    update,
                    documentId: documentId || FONT_CORE_DOCUMENT_ID,
                    collaborationMessage: createLinkedWindowCatchUpEnvelope(
                        documentId || FONT_CORE_DOCUMENT_ID,
                        this._bridge.windowId
                    ),
                    fromCollaborator: true
                }))
            );
        }
    }

    broadcastCloudRelayUpdate(
        update: Uint8Array,
        collaborationMessage: CollaborationMessageEnvelope,
        documentId?: string
    ): void {
        this._sendYjsUpdate([
            {
                update,
                documentId: documentId || 'font-core',
                collaborationMessage,
                fromCollaborator: true
            }
        ]);
    }

    broadcastCloudConnectionStatus(state: CloudConnectionRelayState): void {
        this._send({
            type: 'cloud-connection-status',
            state,
            windowId: this._bridge.windowId,
            sessionId: this._sessionId
        });
    }

    broadcastCloudPersistFailure(
        detail: CloudPersistFailedMsg['detail']
    ): void {
        this._send({
            type: 'cloud-persist-failed',
            detail,
            windowId: this._bridge.windowId,
            sessionId: this._sessionId
        });
    }

    /** True while this linked window has no main to carry its edits. */
    get linkedReadOnly(): boolean {
        return (
            window.windowRole?.isLinkedWindow?.() === true &&
            (this._mainLiveness.kind === 'linked-missing' ||
                this._mainLiveness.kind === 'linked-detached' ||
                this._mainLiveness.kind === 'claiming-main')
        );
    }

    onMainWindowClosing(callback: () => void): () => void {
        this._mainWindowClosingListeners.add(callback);
        return () => {
            this._mainWindowClosingListeners.delete(callback);
        };
    }

    /** Get the set of known peer window IDs. */
    get peers(): ReadonlySet<string> {
        return this._peers;
    }

    get channelName(): string {
        return this._channelName;
    }

    /**
     * Ask the main window to hydrate glyphs. Linked windows do not open
     * their own cloud sockets; the result arrives after the relayed shards.
     */
    requestHydration(input: LinkedWindowHydrationRequest): Promise<string[]> {
        if (this._destroyed) {
            return Promise.reject(new Error('WindowSync destroyed'));
        }
        const key = `${input.purpose ?? ''}\0${input.text ?? ''}\0${[
            ...new Set((input.glyphNames ?? []).filter(Boolean))
        ]
            .sort()
            .join(',')}`;
        const existing = this._inFlightHydrationByKey.get(key);
        if (existing) {
            return existing;
        }
        const requestId = `${this._bridge.windowId}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
        const promise = new Promise<string[]>((resolve, reject) => {
            const timer = setTimeout(() => {
                this._hydrationRequests.delete(requestId);
                reject(
                    new Error(
                        'Linked-window hydration request timed out — main window did not finish'
                    )
                );
            }, FULL_STATE_TRANSFER_TIMEOUT_MS);
            this._hydrationRequests.set(requestId, { resolve, reject, timer });
            this._send({
                type: 'hydration-request',
                requestId,
                text: input.text,
                glyphNames: input.glyphNames,
                purpose: input.purpose,
                windowId: this._bridge.windowId,
                sessionId: this._sessionId
            });
        }).finally(() => {
            if (this._inFlightHydrationByKey.get(key) === promise) {
                this._inFlightHydrationByKey.delete(key);
            }
        });
        this._inFlightHydrationByKey.set(key, promise);
        return promise;
    }

    /** Relay glyph revision tokens to linked windows (all when no ids given). */
    private _sendGlyphRevisions(glyphIds?: string[]): void {
        const tokens = this._bridge.listGlyphRevisionTokens?.() ?? [];
        const wanted = glyphIds ? new Set(glyphIds) : null;
        const revisions = wanted
            ? tokens.filter((token) => wanted.has(token.glyphId))
            : tokens;
        if (!revisions.length) {
            return;
        }
        this._send({
            type: 'glyph-revisions',
            revisions,
            windowId: this._bridge.windowId,
            sessionId: this._sessionId
        });
    }

    broadcastSparseResidency(residency: SparseResidencyRelay): void {
        this._send({
            type: 'sparse-residency',
            residency,
            windowId: this._bridge.windowId,
            sessionId: this._sessionId
        });
    }

    /**
     * Send core, deps, and every glyph shard currently resident on this
     * window. Glyph shards are batched so encoding them does not freeze
     * the sender. The linked worker seeds only after the terminal batch.
     */
    sendFullStateSnapshot(): Promise<void> {
        const prev = this._snapshotSend;
        const emit =
            prev.kind === 'idle'
                ? this._emitFullStateSnapshot()
                : prev.tail.then(() => this._emitFullStateSnapshot());
        const settled = emit.then(
            () => undefined,
            () => undefined
        );
        this._snapshotSend = { kind: 'sending', tail: settled };
        void settled.then(() => {
            if (
                this._snapshotSend.kind === 'sending' &&
                this._snapshotSend.tail === settled
            ) {
                this._snapshotSend = { kind: 'idle' };
            }
        });
        return emit;
    }

    private _armFullStateTimeout(): void {
        if (
            this._fullStateBootstrap.kind !== 'requested' &&
            this._fullStateBootstrap.kind !== 'receiving'
        ) {
            return;
        }
        if (this._fullStateBootstrap.timer !== null) {
            clearTimeout(this._fullStateBootstrap.timer);
        }
        this._fullStateBootstrap.timer = setTimeout(() => {
            this._failFullStateTransfer(
                new Error(
                    'Linked-window full-state transfer timed out — no part of the resident snapshot arrived for 60s'
                )
            );
        }, FULL_STATE_TRANSFER_TIMEOUT_MS);
    }

    private _readSparseResidency(): SparseResidencyRelay {
        const liveIds = this._bridge.listLiveGlyphDocumentIds?.() ?? [];
        return {
            sparse: this._bridge.hasSparseWorkingSet?.() === true,
            workingGlyphIds: this._bridge.listSparseWorkingGlyphIds?.() ?? [],
            residentGlyphIds: liveIds.map((documentId) =>
                documentId.startsWith('glyph:')
                    ? documentId.slice('glyph:'.length)
                    : documentId
            ),
            previewOnly: window.cloudPlugin?.isSparsePreviewOnly?.() === true
        };
    }

    /**
     * The whole state of one document for a linked window. Throws while the
     * document is broken or holds changes it could not place: a linked
     * window must never start from a copy with a hole.
     */
    private _encodeWholeDocument(documentId: string): Uint8Array | undefined {
        if (typeof this._bridge.encodeVerifiedDocumentState === 'function') {
            return this._bridge.encodeVerifiedDocumentState(documentId, {
                copyBytes: false
            });
        }
        const bytes = this._bridge.encodeDocumentState?.(documentId);
        if (bytes?.byteLength) {
            assertEncodableDocumentState(bytes, documentId);
        }
        return bytes;
    }

    private _encodeDocuments(documentIds: string[]): SnapshotDocument[] {
        const documents: SnapshotDocument[] = [];
        for (const documentId of documentIds) {
            const bytes = this._encodeWholeDocument(documentId);
            if (bytes?.byteLength) {
                documents.push({ documentId, state: bytes });
            }
        }
        return documents;
    }

    private async _emitFullStateSnapshot(): Promise<void> {
        const transferId = `${this._bridge.windowId}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
        try {
            const residency = this._readSparseResidency();
            const fullChangeLog = this._bridge.getChangeLog();
            const slicedChangeLog = linkedWindowChangeLogSlice(
                fullChangeLog,
                LINKED_BOOTSTRAP_HISTORY_LIMIT
            );
            const sliceStartIndex = Math.max(
                0,
                fullChangeLog.length - slicedChangeLog.length
            );
            const collaboratorTouchState =
                this._bridge.exportCollaboratorTouchState?.(sliceStartIndex);
            const postedBegin = this._send({
                type: 'full-state-begin',
                documents: this._encodeDocuments([
                    FONT_CORE_DOCUMENT_ID,
                    FONT_DEPS_DOCUMENT_ID,
                    // Room layout 2: the font is not whole without these.
                    ...(this._bridge.layoutDocumentIds?.() ?? [])
                ]),
                changeLog: slicedChangeLog,
                ...(collaboratorTouchState
                    ? { collaboratorTouchState }
                    : undefined),
                collaborationLog: this._bridge
                    .getCollaborationLog()
                    .slice(-LINKED_BOOTSTRAP_HISTORY_LIMIT),
                cloudRelayState:
                    window.windowRole?.isMainWindow() &&
                    window.cloudPlugin?.getRelayConnectionState
                        ? window.cloudPlugin.getRelayConnectionState()
                        : undefined,
                residency,
                transferId,
                windowId: this._bridge.windowId,
                sessionId: this._sessionId
            });
            if (!postedBegin) {
                this._abortFullStateSnapshot(
                    transferId,
                    'Linked-window snapshot failed to send font-core'
                );
                return;
            }
            const liveIds = this._bridge.listLiveGlyphDocumentIds?.() ?? [];
            let postedGlyphCount = 0;
            for (
                let index = 0;
                index < liveIds.length;
                index += LINKED_WINDOW_GLYPH_BATCH
            ) {
                if (index > 0) {
                    await yieldToEventLoop();
                    if (this._destroyed) {
                        return;
                    }
                }
                const documents = this._encodeDocuments(
                    liveIds.slice(index, index + LINKED_WINDOW_GLYPH_BATCH)
                );
                if (!documents.length) {
                    continue;
                }
                const posted = this._send({
                    type: 'full-state-glyphs',
                    documents,
                    transferId,
                    windowId: this._bridge.windowId,
                    sessionId: this._sessionId
                });
                if (!posted) {
                    this._abortFullStateSnapshot(
                        transferId,
                        'Linked-window snapshot failed to send glyph shards'
                    );
                    return;
                }
                postedGlyphCount += documents.length;
            }
            this._sendGlyphRevisions();
            const postedEnd = this._send({
                type: 'full-state-end',
                transferId,
                glyphCount: postedGlyphCount,
                windowId: this._bridge.windowId,
                sessionId: this._sessionId
            });
            if (!postedEnd) {
                this._abortFullStateSnapshot(
                    transferId,
                    'Linked-window snapshot failed to finish'
                );
            }
        } catch (error) {
            this._abortFullStateSnapshot(
                transferId,
                error instanceof Error ? error.message : String(error)
            );
            throw error;
        }
    }

    private _abortFullStateSnapshot(transferId: string, error: string): void {
        this._send({
            type: 'full-state-abort',
            transferId,
            error,
            windowId: this._bridge.windowId,
            sessionId: this._sessionId
        });
    }

    private _rememberSnapshotDocuments(documents: SnapshotDocument[]): void {
        if (this._fullStateBootstrap.kind !== 'receiving') {
            return;
        }
        const receiving = this._fullStateBootstrap;
        for (const document of documents) {
            const bytes = toUint8Array(document.state);
            receiving.seedDocuments.push({
                documentId: document.documentId,
                bytes
            });
            if (document.documentId.startsWith('glyph:')) {
                receiving.glyphCount += 1;
            }
        }
    }

    private _applySnapshotDocuments(documents: SnapshotDocument[]): void {
        if (!documents.length) {
            return;
        }
        this._glyphCatalogIndexCache = null;
        const shards = documents.map((document) => ({
            documentId: document.documentId,
            bytes: toUint8Array(document.state)
        }));
        if (typeof this._bridge.applySnapshotBytes === 'function') {
            this._bridge.applySnapshotBytes(shards);
            return;
        }
        this._bridge.applyDocumentSetState(shards);
    }

    private _applySparseResidency(
        residency: SparseResidencyRelay,
        options: { unload: boolean }
    ): void {
        this._bridge.setSparseResidency?.(
            residency.sparse,
            residency.workingGlyphIds
        );
        window.cloudPlugin?.applyRelayedSparseResidency?.(residency);
        if (!options.unload) {
            return;
        }
        this._bridge.unloadCleanGlyphDocuments?.(residency.residentGlyphIds, {
            ignorePeers: true
        });
        this._scheduleMissingWorkingGlyphHydration(residency.workingGlyphIds);
    }

    private _isGlyphStillMissingForHydration(glyphId: string): boolean {
        if (!glyphId) {
            return false;
        }
        const documentId = glyphDocumentId(glyphId);
        if (this._bridge.isDeletedGlyphDocument?.(documentId) === true) {
            return false;
        }
        if (typeof this._bridge.hasResidentGlyphDocument === 'function') {
            return !this._bridge.hasResidentGlyphDocument(documentId);
        }
        return !documentIsLoaded(this._bridge, documentId);
    }

    private _resetMissingGlyphHydration(): void {
        const current = this._missingGlyphHydration;
        if (current.kind === 'scheduled' || current.kind === 'retry-waiting') {
            clearTimeout(current.timer);
        }
        this._missingGlyphHydration = { kind: 'idle' };
    }

    private _pruneMissingGlyphHydrationIfResolved(): void {
        const current = this._missingGlyphHydration;
        if (current.kind !== 'scheduled' && current.kind !== 'retry-waiting') {
            return;
        }
        for (const glyphId of [...current.pendingGlyphIds]) {
            if (!this._isGlyphStillMissingForHydration(glyphId)) {
                current.pendingGlyphIds.delete(glyphId);
            }
        }
        if (current.pendingGlyphIds.size === 0) {
            clearTimeout(current.timer);
            this._missingGlyphHydration = { kind: 'idle' };
        }
    }

    private _enqueueMissingGlyphIds(
        glyphIds: Iterable<string>,
        options?: { immediate?: boolean }
    ): void {
        if (this._destroyed) {
            return;
        }
        const missingIds: string[] = [];
        for (const glyphId of glyphIds) {
            if (this._isGlyphStillMissingForHydration(glyphId)) {
                missingIds.push(glyphId);
            }
        }
        if (!missingIds.length) {
            return;
        }
        const immediate = options?.immediate === true;
        const current = this._missingGlyphHydration;
        if (current.kind === 'in-flight') {
            for (const glyphId of missingIds) {
                if (!current.inFlightGlyphIds.has(glyphId)) {
                    current.pendingGlyphIds.add(glyphId);
                }
            }
            return;
        }
        const merged = new Set<string>(
            current.kind === 'scheduled' || current.kind === 'retry-waiting'
                ? current.pendingGlyphIds
                : []
        );
        let addedNew = false;
        for (const glyphId of missingIds) {
            if (!merged.has(glyphId)) {
                merged.add(glyphId);
                addedNew = true;
            }
        }
        if (immediate) {
            if (
                current.kind === 'scheduled' ||
                current.kind === 'retry-waiting'
            ) {
                clearTimeout(current.timer);
            }
            this._flushMissingGlyphHydration(merged, 0);
            return;
        }
        if (current.kind === 'retry-waiting' && !addedNew) {
            return;
        }
        if (current.kind === 'scheduled' || current.kind === 'retry-waiting') {
            clearTimeout(current.timer);
        }
        const timer = setTimeout(() => {
            if (
                this._destroyed ||
                this._missingGlyphHydration.kind !== 'scheduled' ||
                this._missingGlyphHydration.timer !== timer
            ) {
                return;
            }
            const nextIds = new Set(
                this._missingGlyphHydration.pendingGlyphIds
            );
            this._missingGlyphHydration = { kind: 'idle' };
            this._flushMissingGlyphHydration(nextIds, 0);
        }, MISSING_GLYPH_HYDRATION_DELAY_MS);
        this._missingGlyphHydration = {
            kind: 'scheduled',
            timer,
            pendingGlyphIds: merged
        };
    }

    private _flushMissingGlyphHydration(
        candidateGlyphIds: Set<string>,
        attempt: number
    ): void {
        if (this._destroyed) {
            this._resetMissingGlyphHydration();
            return;
        }
        const inFlightGlyphIds = new Set<string>();
        const requestedNames: string[] = [];
        const seenNames = new Set<string>();
        for (const glyphId of candidateGlyphIds) {
            if (!this._isGlyphStillMissingForHydration(glyphId)) {
                continue;
            }
            const glyphName = this._glyphNameForId(glyphId);
            if (!glyphName) {
                continue;
            }
            inFlightGlyphIds.add(glyphId);
            if (!seenNames.has(glyphName)) {
                seenNames.add(glyphName);
                requestedNames.push(glyphName);
            }
        }
        if (!requestedNames.length) {
            this._missingGlyphHydration = { kind: 'idle' };
            return;
        }
        this._missingGlyphHydration = {
            kind: 'in-flight',
            inFlightGlyphIds,
            pendingGlyphIds: new Set(),
            attempt
        };
        void this._ensureSparseHydration({
            glyphNames: requestedNames,
            purpose: 'ui'
        })
            .then(
                () => undefined,
                () => undefined
            )
            .finally(() => {
                if (this._destroyed) {
                    this._resetMissingGlyphHydration();
                    return;
                }
                const state = this._missingGlyphHydration;
                if (state.kind !== 'in-flight') {
                    return;
                }
                const retryIds = new Set<string>();
                for (const glyphId of state.inFlightGlyphIds) {
                    if (this._isGlyphStillMissingForHydration(glyphId)) {
                        retryIds.add(glyphId);
                    }
                }
                const newlyQueued = new Set<string>();
                for (const glyphId of state.pendingGlyphIds) {
                    if (this._isGlyphStillMissingForHydration(glyphId)) {
                        newlyQueued.add(glyphId);
                    }
                }
                if (retryIds.size === 0) {
                    this._missingGlyphHydration = { kind: 'idle' };
                    if (newlyQueued.size > 0) {
                        this._flushMissingGlyphHydration(newlyQueued, 0);
                    }
                    return;
                }
                for (const glyphId of newlyQueued) {
                    retryIds.add(glyphId);
                }
                const nextAttempt = state.attempt + 1;
                const delayMs = Math.min(
                    MISSING_GLYPH_HYDRATION_RETRY_BASE_MS *
                        Math.pow(2, state.attempt),
                    MISSING_GLYPH_HYDRATION_RETRY_MAX_MS
                );
                const timer = setTimeout(() => {
                    if (
                        this._destroyed ||
                        this._missingGlyphHydration.kind !== 'retry-waiting' ||
                        this._missingGlyphHydration.timer !== timer
                    ) {
                        return;
                    }
                    const nextIds = new Set(
                        this._missingGlyphHydration.pendingGlyphIds
                    );
                    const retryAttempt = this._missingGlyphHydration.attempt;
                    this._missingGlyphHydration = { kind: 'idle' };
                    this._flushMissingGlyphHydration(nextIds, retryAttempt);
                }, delayMs);
                this._missingGlyphHydration = {
                    kind: 'retry-waiting',
                    timer,
                    pendingGlyphIds: retryIds,
                    attempt: nextAttempt,
                    delayMs
                };
            });
    }

    private _wakeMissingGlyphHydrationRetry(): void {
        if (this._destroyed) {
            return;
        }
        const wakeIds = new Set<string>();
        for (const documentId of this._heldUntilLoaded.documentIds()) {
            if (documentId.startsWith('glyph:')) {
                const glyphId = documentId.slice('glyph:'.length);
                if (this._isGlyphStillMissingForHydration(glyphId)) {
                    wakeIds.add(glyphId);
                }
            }
        }
        const current = this._missingGlyphHydration;
        if (current.kind === 'retry-waiting' || current.kind === 'scheduled') {
            for (const glyphId of current.pendingGlyphIds) {
                if (this._isGlyphStillMissingForHydration(glyphId)) {
                    wakeIds.add(glyphId);
                }
            }
            clearTimeout(current.timer);
            this._missingGlyphHydration = { kind: 'idle' };
        } else if (current.kind === 'in-flight') {
            for (const glyphId of wakeIds) {
                if (!current.inFlightGlyphIds.has(glyphId)) {
                    current.pendingGlyphIds.add(glyphId);
                }
            }
            return;
        }
        if (wakeIds.size > 0) {
            this._flushMissingGlyphHydration(wakeIds, 0);
        }
    }

    /**
     * A residency relay can arrive before the glyph bytes, or after an unload.
     * Ask the main window for working glyphs this window still has no shard for.
     */
    private _scheduleMissingWorkingGlyphHydration(
        workingGlyphIds: string[]
    ): void {
        if (
            this._destroyed ||
            window.windowRole?.isLinkedWindow?.() !== true ||
            !workingGlyphIds.length
        ) {
            return;
        }
        this._enqueueMissingGlyphIds(workingGlyphIds);
    }

    private _ensureSparseHydration(
        input: LinkedWindowHydrationRequest
    ): Promise<string[]> {
        if (typeof window.fontManager?.ensureSparseHydration === 'function') {
            return window.fontManager.ensureSparseHydration(input);
        }
        return (
            window.cloudPlugin?.ensureSparseHydration?.(input) ??
            Promise.resolve([])
        );
    }

    private _getGlyphCatalogIndex(): {
        idByName: Map<string, string>;
        nameById: Map<string, string>;
    } {
        const fontJson = this._bridge.getFontJsonSnapshot?.();
        if (!fontJson) {
            return { idByName: new Map(), nameById: new Map() };
        }
        const formatSpecific = fontJson.format_specific as
            Record<string, unknown> | undefined;
        const nestedCloud = formatSpecific?.['space.counterpunch.cloud'] as
            Record<string, unknown> | undefined;
        const rawCatalog =
            fontJson.glyphCatalog ?? nestedCloud?.glyphCatalog ?? null;
        const glyphs = Array.isArray(fontJson.glyphs) ? fontJson.glyphs : null;
        const glyphsLength = glyphs ? glyphs.length : -1;
        const cached = this._glyphCatalogIndexCache;
        if (
            cached &&
            cached.fontJson === fontJson &&
            cached.catalogRef === rawCatalog &&
            cached.glyphsRef === glyphs &&
            cached.glyphsLength === glyphsLength
        ) {
            return cached;
        }
        const catalog = catalogFromCoreJson(fontJson)?.glyphCatalog;
        const idByName = new Map<string, string>();
        const nameById = new Map<string, string>();
        if (catalog) {
            for (const entry of Object.values(catalog)) {
                if (entry.deleted === true) {
                    continue;
                }
                if (entry.name && entry.glyphId) {
                    if (!idByName.has(entry.name)) {
                        idByName.set(entry.name, entry.glyphId);
                    }
                    if (!nameById.has(entry.glyphId)) {
                        nameById.set(entry.glyphId, entry.name);
                    }
                }
            }
        }
        for (const glyph of listGlyphRecords(fontJson)) {
            if (
                typeof glyph.name === 'string' &&
                glyph.name &&
                typeof glyph.id === 'string' &&
                glyph.id
            ) {
                if (!idByName.has(glyph.name)) {
                    idByName.set(glyph.name, glyph.id);
                }
                if (!nameById.has(glyph.id)) {
                    nameById.set(glyph.id, glyph.name);
                }
            }
        }
        this._glyphCatalogIndexCache = {
            fontJson,
            catalogRef: rawCatalog,
            glyphsRef: glyphs,
            glyphsLength,
            idByName,
            nameById
        };
        return this._glyphCatalogIndexCache;
    }

    private _glyphNameForId(glyphId: string): string | null {
        const bridgeName = this._bridge.glyphNameForId?.(glyphId);
        if (bridgeName) {
            return bridgeName;
        }
        return this._getGlyphCatalogIndex().nameById.get(glyphId) ?? null;
    }

    private _glyphIdForName(glyphName: string): string | null {
        const bridgeDocId = this._bridge.glyphDocumentIdForName?.(glyphName);
        if (bridgeDocId?.startsWith('glyph:')) {
            return bridgeDocId.slice('glyph:'.length);
        }
        return this._getGlyphCatalogIndex().idByName.get(glyphName) ?? null;
    }

    private _buildGlyphIdByNameMap(): Map<string, string> {
        return this._getGlyphCatalogIndex().idByName;
    }

    private _relayResidentGlyphs(glyphNames: string[]): void {
        if (window.windowRole?.isMainWindow?.() !== true) {
            return;
        }
        let fallbackIdByName: Map<string, string> | null = null;
        const batch: Array<{ documentId: string; update: Uint8Array }> = [];
        for (const glyphName of glyphNames) {
            let glyphId: string | null = null;
            const bridgeDocId =
                this._bridge.glyphDocumentIdForName?.(glyphName);
            if (bridgeDocId?.startsWith('glyph:')) {
                glyphId = bridgeDocId.slice('glyph:'.length);
            } else {
                fallbackIdByName ??= this._buildGlyphIdByNameMap();
                glyphId = fallbackIdByName.get(glyphName) ?? null;
            }
            if (!glyphId) {
                continue;
            }
            const documentId = glyphDocumentId(glyphId);
            if (
                this._bridge.hasResidentGlyphDocument &&
                !this._bridge.hasResidentGlyphDocument(documentId)
            ) {
                continue;
            }
            const bytes = this._encodeWholeDocument(documentId);
            if (!bytes?.byteLength) {
                continue;
            }
            batch.push({ documentId, update: bytes });
        }
        if (batch.length) {
            this.broadcastDocumentCatchUpBatch(batch);
        }
    }

    private _acceptInboundTransfer(transferId: string): boolean {
        const state = this._fullStateBootstrap;
        if (state.kind === 'requested') {
            this._fullStateBootstrap = {
                kind: 'receiving',
                transferId,
                residency: null,
                seedDocuments: [],
                glyphCount: 0,
                resolve: state.resolve,
                reject: state.reject,
                timer: state.timer
            };
            this._armFullStateTimeout();
            return true;
        }
        if (state.kind === 'receiving') {
            if (state.transferId && state.transferId !== transferId) {
                return false;
            }
            state.transferId = transferId;
            this._armFullStateTimeout();
            return true;
        }
        return false;
    }

    private _serveHydrationRequest(msg: HydrationRequestMsg): void {
        const serve = this._hydrationServeChain.then(async () => {
            try {
                const requested = msg.glyphNames || [];
                let names: string[] = [];
                let lastError: unknown = null;
                for (let attempt = 0; attempt < 8; attempt += 1) {
                    if (this._destroyed) {
                        return;
                    }
                    this._bridge.refreshOwnedCatalogFromYDoc?.();
                    try {
                        lastError = null;
                        names =
                            (await this._ensureSparseHydration({
                                text: msg.text,
                                glyphNames: msg.glyphNames,
                                purpose: msg.purpose
                            })) ?? [];
                    } catch (err) {
                        lastError = err;
                        names = [];
                    }
                    let existingNames: Set<string> | null = null;
                    let inventoryChecked = false;
                    let hasFontInventory = false;
                    const glyphExistsInFont = (name: string): boolean => {
                        if (!inventoryChecked) {
                            inventoryChecked = true;
                            const snapshot =
                                this._bridge.getFontJsonSnapshot?.();
                            const catalog = snapshot
                                ? catalogFromCoreJson(snapshot)?.glyphCatalog
                                : undefined;
                            hasFontInventory = Boolean(
                                Array.isArray(snapshot?.glyphOrder) ||
                                Array.isArray(snapshot?.glyphs) ||
                                (snapshot?.glyphs &&
                                    typeof snapshot.glyphs === 'object') ||
                                catalog
                            );
                            if (hasFontInventory) {
                                existingNames = new Set<string>();
                                if (Array.isArray(snapshot?.glyphOrder)) {
                                    for (const entry of snapshot.glyphOrder) {
                                        if (
                                            typeof entry === 'string' &&
                                            entry
                                        ) {
                                            existingNames.add(entry);
                                        }
                                    }
                                }
                                const glyphs = snapshot
                                    ? listGlyphRecords(snapshot)
                                    : [];
                                for (const glyph of glyphs) {
                                    if (
                                        typeof glyph.name === 'string' &&
                                        glyph.name
                                    ) {
                                        existingNames.add(glyph.name);
                                    }
                                }
                                if (catalog) {
                                    for (const entry of Object.values(
                                        catalog
                                    )) {
                                        if (
                                            entry.name &&
                                            entry.deleted !== true
                                        ) {
                                            existingNames.add(entry.name);
                                        }
                                    }
                                }
                            }
                        }
                        if (!hasFontInventory) {
                            return true;
                        }
                        return existingNames!.has(name);
                    };
                    const hydratedNameSet = new Set(names);
                    const unresolved = requested.filter((name) => {
                        if (hydratedNameSet.has(name)) {
                            return false;
                        }
                        const documentId =
                            this._bridge.glyphDocumentIdForName?.(name);
                        if (
                            documentId &&
                            this._bridge.hasResidentGlyphDocument?.(
                                documentId
                            ) === true
                        ) {
                            return false;
                        }
                        // A glyph that no longer exists in main's font (e.g.
                        // just deleted by a collaborator) will never materialize
                        // on retry; do not stall linked-window compiles for 11.5s.
                        if (!lastError && !glyphExistsInFont(name)) {
                            return false;
                        }
                        return true;
                    });
                    if (!unresolved.length || attempt === 7) {
                        if (unresolved.length && lastError) {
                            throw lastError;
                        }
                        break;
                    }
                    const delay = Math.min(2000, 500 * 2 ** attempt);
                    await new Promise((resolve) => setTimeout(resolve, delay));
                    if (this._destroyed) {
                        return;
                    }
                }
                const toRelay = [...new Set([...requested, ...names])];
                // Only relay font-core when main actually resolved/hydrated at
                // least one requested glyph; relaying font-core for deleted or
                // absent glyphs triggers redundant full model rebuilds on
                // linked windows.
                let hasResolvedGlyph = names.length > 0;
                if (requested.length && !hasResolvedGlyph) {
                    let fallbackIdByName: Map<string, string> | null = null;
                    hasResolvedGlyph = toRelay.some((name) => {
                        const bridgeDocId =
                            this._bridge.glyphDocumentIdForName?.(name);
                        if (bridgeDocId?.startsWith('glyph:')) {
                            return true;
                        }
                        fallbackIdByName ??= this._buildGlyphIdByNameMap();
                        return fallbackIdByName.has(name);
                    });
                }
                if (requested.length && hasResolvedGlyph) {
                    this._relayFontCoreCatalog();
                }
                this._relayResidentGlyphs(toRelay);
                this._send({
                    type: 'hydration-result',
                    requestId: msg.requestId,
                    glyphNames: names,
                    windowId: this._bridge.windowId,
                    sessionId: this._sessionId
                });
            } catch (error) {
                this._send({
                    type: 'hydration-result',
                    requestId: msg.requestId,
                    glyphNames: [],
                    error:
                        error instanceof Error ? error.message : String(error),
                    windowId: this._bridge.windowId,
                    sessionId: this._sessionId
                });
            }
        });
        this._hydrationServeChain = serve.then(
            () => undefined,
            () => undefined
        );
    }

    private _relayFontCoreCatalog(): void {
        if (window.windowRole?.isMainWindow?.() !== true) {
            return;
        }
        const bytes = this._encodeWholeDocument(FONT_CORE_DOCUMENT_ID);
        if (bytes?.byteLength) {
            this.broadcastDocumentCatchUp(FONT_CORE_DOCUMENT_ID, bytes);
        }
    }

    private _settleHydrationRequest(msg: HydrationResultMsg): void {
        const pending = this._hydrationRequests.get(msg.requestId);
        if (!pending) {
            return;
        }
        clearTimeout(pending.timer);
        this._hydrationRequests.delete(msg.requestId);
        if (msg.error) {
            pending.reject(new Error(msg.error));
            return;
        }
        pending.resolve(msg.glyphNames);
    }

    /**
     * Seed the linked Rust worker from the bridge after every resident
     * shard in this transfer has been applied. The bootstrap promise stays
     * open until that seed finishes.
     */
    private _seedLinkedWorker(): void {
        const fontCompilation = window.fontCompilation;
        if (!fontCompilation) {
            this._resolveFullStateBootstrap(null);
            return;
        }
        const fontManager = window.fontManager as
            | (typeof window.fontManager & {
                  buildWorkerSeedYjsState?: () => Uint8Array | null;
                  buildWorkerSeedDocumentSet?: () => Array<{
                      documentId: string;
                      bytes: Uint8Array;
                  }> | null;
              })
            | undefined;

        void (async () => {
            const initialized = fontCompilation.isInitialized
                ? true
                : await fontCompilation.initialize();
            if (this._destroyed) {
                return;
            }
            if (!initialized) {
                throw new Error(
                    'Font compilation worker not initialized for linked-window bootstrap'
                );
            }

            const transferred =
                this._fullStateBootstrap.kind === 'seeding' ||
                this._fullStateBootstrap.kind === 'receiving'
                    ? this._fullStateBootstrap.seedDocuments
                    : [];
            if (
                this._fullStateBootstrap.kind === 'seeding' ||
                this._fullStateBootstrap.kind === 'receiving'
            ) {
                this._fullStateBootstrap.seedDocuments = [];
            }
            if (!transferred.length && !fontManager?.currentFont) {
                throw new Error(
                    'No font loaded for linked-window worker bootstrap'
                );
            }

            const documentSet = transferred.length
                ? transferred
                : fontManager?.buildWorkerSeedDocumentSet?.();
            const seedState = transferred.length
                ? null
                : fontManager?.buildWorkerSeedYjsState?.();
            if (!documentSet?.length && !seedState?.length) {
                throw new Error(
                    'Failed to build worker seed Yjs state for linked-window bootstrap'
                );
            }
            if (this._destroyed) {
                return;
            }

            fontManager?.recordFullFontCrossing?.();
            if (documentSet?.length) {
                if (
                    typeof fontCompilation.seedWorkerDocumentSet === 'function'
                ) {
                    await fontCompilation.seedWorkerDocumentSet(documentSet);
                } else {
                    await fontCompilation.sendMessage({
                        type: 'seedYdoc',
                        documents: documentSet.map(
                            (document: {
                                documentId: string;
                                bytes: Uint8Array;
                            }) => ({
                                documentId: document.documentId,
                                state: document.bytes
                            })
                        )
                    });
                }
            } else {
                await fontCompilation.sendMessage({
                    type: 'seedYdoc',
                    state: seedState
                });
            }
        })()
            .then(() => {
                if (this._destroyed) {
                    return;
                }
                this._resolveFullStateBootstrap(null);
            })
            .catch((error: unknown) => {
                if (this._destroyed) {
                    return;
                }
                console.warn(
                    'Failed to bootstrap worker state from linked-window snapshot',
                    error
                );
                window.fontCompilation?.setWorkerCacheDocumentReady?.(false);
                this._resolveFullStateBootstrap(error);
            });
    }

    /**
     * Main window: hold the one initial linked-window snapshot until the
     * cloud session has passed its ready barrier, then answer queued requests.
     * Later peer updates stay document-scoped.
     */
    notifyCloudBootstrapReady(): void {
        const prev = this._cloudBootstrapGate;
        this._cloudBootstrapGate = { kind: 'ready' };
        if (prev.kind !== 'holding' || prev.pendingRequests <= 0) {
            return;
        }
        void this.sendFullStateSnapshot().catch((error) => {
            console.warn('WindowSync: full-state snapshot failed', error);
        });
    }

    notifyCloudBootstrapPending(): void {
        if (this._cloudBootstrapGate.kind === 'holding') {
            return;
        }
        this._cloudBootstrapGate = { kind: 'holding', pendingRequests: 0 };
    }

    /**
     * Clean up. On main this also tells linked windows the document is gone
     * from here, so they stop editing until they are reloaded or closed.
     */
    destroy(): void {
        if (this._destroyed) {
            return;
        }
        this._destroyed = true;
        this._localUpdateUnsubscribe();
        this._glyphRevisionFeedUnsubscribe();
        this._documentLoadedUnsubscribe();
        this._readOnlyChangedUnsubscribe();
        window.removeEventListener?.(
            'cloud-persist-failed',
            this._onCloudPersistFailed
        );
        window.removeEventListener?.(
            'history-replay-failed',
            this._onHistoryReplayFailed
        );
        window.removeEventListener?.('online', this._onOnline);
        this._resetMissingGlyphHydration();
        this._glyphCatalogIndexCache = null;
        this._releaseMainLivenessTimersAndWatch();
        const destroyed = new Error('WindowSync destroyed');
        for (const [requestId, pending] of this._hydrationRequests) {
            clearTimeout(pending.timer);
            this._hydrationRequests.delete(requestId);
            pending.reject(destroyed);
        }
        this._inFlightHydrationByKey.clear();
        this._inboundFlush = { kind: 'idle', queue: [] };
        this._pendingResidency = null;
        this._pendingHistoryTakeBacks = [];
        this._heldUntilLoaded.clear();
        this._refusedWhileReadOnly.clear();
        this._stoppedDocuments.clear();
        this._peers.clear();
        this._mainWindowClosingListeners.clear();
        if (
            this._fullStateBootstrap.kind === 'requested' ||
            this._fullStateBootstrap.kind === 'receiving' ||
            this._fullStateBootstrap.kind === 'seeding'
        ) {
            this._failFullStateTransfer(destroyed);
        }
        this._livePreviewThrottle.cancel();
        this._livePreviewSender = { kind: 'idle' };
        this._livePreviewReceiver?.destroy();
        this._livePreviewReceiver = null;
        this._flushOutboundBroadcast();
        if (window.windowRole?.isMainWindow?.() === true) {
            this._send({
                type: 'main-detached',
                windowId: this._bridge.windowId,
                sessionId: this._sessionId
            });
        }
        this.announceClose();
        if (
            this._mainLiveness.kind === 'main' &&
            this._mainLiveness.lockRelease
        ) {
            const release = this._mainLiveness.lockRelease;
            this._mainLiveness.lockRelease = null;
            release();
        }
        this._channel?.close();
        this._channel = null;
    }

    private _bindChannel(channelName: string): void {
        this._channelName = channelName;
        if (typeof BroadcastChannel === 'undefined') {
            this._channel = null;
            return;
        }
        this._channel = new BroadcastChannel(channelName);
        this._channel.onmessage = (ev: MessageEvent<SyncMessage>) => {
            const parsed = parseWindowSyncMessage(ev.data);
            if (!parsed) {
                console.warn(
                    'WindowSync: ignored malformed BroadcastChannel message'
                );
                return;
            }
            this._handleMessage(parsed);
        };
    }

    // ── Internal ─────────────────────────────────────────────────

    private _send(msg: SyncMessage): boolean {
        if (!this._channel) {
            return false;
        }
        try {
            this._channel.postMessage(msg);
            return true;
        } catch (error) {
            console.warn('WindowSync: failed to postMessage', error);
            return false;
        }
    }

    /** Another window is open on this font, so previews have an audience. */
    hasLinkedPeers(): boolean {
        return this._peers.size > 0;
    }

    setLivePreviewReceiver(receiver: LinkedLivePreviewReceiver | null): void {
        this._livePreviewReceiver?.destroy();
        this._livePreviewReceiver = receiver;
    }

    /** Current outbound live-preview sender lifecycle state. */
    get livePreviewSenderState(): LivePreviewSenderState {
        return this._livePreviewSender;
    }

    /** Post the newest state of a drag or key burst to the other windows. */
    queueLivePreview(payload: LivePreviewPayload): void {
        const now = performance.now?.() ?? Date.now();
        if (
            this._livePreviewSender.kind !== 'active' ||
            this._livePreviewSender.committed ||
            now - this._livePreviewSender.lastAt > 2000
        ) {
            this._livePreviewSender = {
                kind: 'active',
                previewId: `${this._bridge.windowId}:${++this._livePreviewSerial}`,
                lastAt: now,
                committed: false
            };
        } else {
            this._livePreviewSender.lastAt = now;
        }
        this._livePreviewThrottle.push(payload);
    }

    /** The gesture is over; peers drop what the commit has not replaced. */
    endLivePreview(options?: { discardPending?: boolean }): void {
        const sender = this._livePreviewSender;
        const previewId = sender.kind === 'active' ? sender.previewId : null;
        if (
            sender.kind === 'active' &&
            !sender.committed &&
            !options?.discardPending
        ) {
            this._livePreviewThrottle.flush();
        } else {
            this._livePreviewThrottle.cancel();
        }
        this._livePreviewSender = { kind: 'idle' };
        // The commit goes first, or peers would show the old state in between.
        this._flushOutboundBroadcast();
        if (previewId) {
            this._send({
                type: 'live-preview-end',
                previewId,
                windowId: this._bridge.windowId,
                sessionId: this._sessionId
            });
        }
    }

    /**
     * A commit supersedes previews still waiting to go out, while retaining
     * `previewId` so `endLivePreview()` still sends `live-preview-end` for any
     * earlier previewed target not covered by the commit.
     */
    private _dropPendingLivePreview(): void {
        this._livePreviewThrottle.cancel();
        if (this._livePreviewSender.kind === 'active') {
            this._livePreviewSender.committed = true;
        }
    }

    private _queueOutboundBroadcast(
        update: Uint8Array,
        collaborationMessage?: CollaborationMessageEnvelope | null,
        documentId?: string,
        burstKey?: string | null,
        dependsOn?: string[]
    ): void {
        this._dropPendingLivePreview();
        const packet: YjsUpdatePacket = {
            update,
            documentId: documentId || 'font-core'
        };
        if (burstKey) {
            // Main holds the burst back from the room until it ends.
            packet.burstKey = burstKey;
        }
        if (dependsOn?.length) {
            packet.dependsOn = dependsOn;
        }
        if (isCollaborationMessageEnvelope(collaborationMessage)) {
            packet.collaborationMessage = collaborationMessage;
        }
        this._outboundFlush.queue.push(packet);
        if (this._outboundFlush.kind === 'scheduled') {
            return;
        }
        this._outboundFlush = {
            kind: 'scheduled',
            queue: this._outboundFlush.queue
        };
        queueMicrotask(() => this._flushOutboundBroadcast());
    }

    private _flushOutboundBroadcast(): void {
        if (this._outboundFlush.kind !== 'scheduled') {
            return;
        }
        const packets = this._outboundFlush.queue;
        this._outboundFlush = { kind: 'idle', queue: [] };
        if (!packets.length) {
            return;
        }

        const logTiming = WindowSync._timingLoggingEnabled;
        const startTime = logTiming ? (performance.now?.() ?? Date.now()) : 0;
        this._sendYjsUpdate(packets);
        if (logTiming) {
            this._logTiming('outbound-yjs-update', {
                updateCount: packets.length,
                collaborationMessageCount: packets.filter(
                    (packet) => !!packet.collaborationMessage
                ).length,
                updateBytes: packets.reduce(
                    (total, packet) =>
                        total + toUint8Array(packet.update).byteLength,
                    0
                ),
                peerCount: this._peers.size,
                durationMs: this._elapsed(startTime)
            });
        }
    }

    private _sendYjsUpdate(packets: YjsUpdatePacket[]): void {
        this._send({
            type: 'yjs-update',
            updates: packets,
            windowId: this._bridge.windowId,
            sessionId: this._sessionId
        });
    }

    private _queueYjsUpdate(msg: YjsUpdateMsg): void {
        this._inboundFlush.queue.push(msg);
        if (this._hasBootstrapPromise()) {
            return;
        }
        if (this._inboundFlush.kind === 'scheduled') {
            return;
        }
        this._inboundFlush = {
            kind: 'scheduled',
            queue: this._inboundFlush.queue
        };
        queueMicrotask(() => this._flushPendingYjsUpdates());
    }

    private _flushPendingYjsUpdates(): void {
        if (this._destroyed || this._inboundFlush.kind !== 'scheduled') {
            return;
        }
        if (this._hasBootstrapPromise()) {
            this._inboundFlush = {
                kind: 'idle',
                queue: this._inboundFlush.queue
            };
            return;
        }
        const messages = this._inboundFlush.queue;
        this._inboundFlush = { kind: 'idle', queue: [] };
        if (this._pendingResidency) {
            const residency = this._pendingResidency;
            this._pendingResidency = null;
            this._applySparseResidency(residency, { unload: true });
        }
        if (!messages.length && !this._hasLoadedHeldDeltas()) {
            this._applyHistoryTakeBacks();
            return;
        }

        const startTime = performance.now?.() ?? Date.now();
        const stats = { updateBytes: 0, collaborationMessageCount: 0 };
        // One model rebuild for the whole batch, not one per packet.
        const applyAll = () => this._applyInboundYjsMessages(messages, stats);
        if (typeof this._bridge.runWithBatchedRemoteAfterSync === 'function') {
            this._bridge.runWithBatchedRemoteAfterSync(applyAll);
        } else {
            applyAll();
        }
        this._logTiming('inbound-yjs-update', {
            messageCount: messages.length,
            collaborationMessageCount: stats.collaborationMessageCount,
            updateBytes: stats.updateBytes,
            durationMs: this._elapsed(startTime)
        });
        this._applyHistoryTakeBacks();
    }

    /**
     * The packets to apply now for one that arrived: none while its
     * document is not loaded here (it is held), the held ones first once
     * the document is loaded, or a full state followed by what waited for
     * it. Font-core and font-deps are always loaded.
     */
    private _packetsReadyToApply(packet: YjsUpdatePacket): YjsUpdatePacket[] {
        const documentId = packet.documentId || FONT_CORE_DOCUMENT_ID;
        if (this._stoppedDocuments.has(documentId)) {
            return [];
        }
        if (documentIsLoaded(this._bridge, documentId)) {
            return this._heldUntilLoaded.has(documentId)
                ? [...this._heldUntilLoaded.take(documentId), packet]
                : [packet];
        }
        if (
            packet.collaborationMessage?.source === 'window-sync.catch-up' ||
            (!this._heldUntilLoaded.has(documentId) &&
                isCompleteDocumentState(
                    toUint8Array(packet.update),
                    documentId
                ))
        ) {
            // The document’s complete state (a catch-up, or the first
            // packet of a document another window just made): it loads the
            // document, and what waited for it applies after it, in order.
            return [packet, ...this._heldUntilLoaded.take(documentId)];
        }
        this._heldUntilLoaded.hold(documentId, packet);
        console.log(
            `holding a packet for ${documentId} until it is loaded (${this._heldUntilLoaded.count(documentId)} waiting)`
        );
        const isMain = window.windowRole?.isMainWindow?.() === true;
        const isLinked = window.windowRole?.isLinkedWindow?.() === true;
        if (
            documentId.startsWith('glyph:') &&
            ((isMain && packet.fromCollaborator !== true) || isLinked)
        ) {
            // Defer until the current inbound batch finishes so sibling
            // `font-core` / `catalog` packets (e.g. an undo restoring a
            // deleted glyph) apply before resolving the glyph's name.
            queueMicrotask(() => {
                this._requestHydrationForHeldGlyph(documentId);
            });
        }
        return [];
    }

    /** Ask to hydrate an unloaded glyph shard that has held deltas waiting. */
    private _requestHydrationForHeldGlyph(documentId: string): void {
        if (
            this._destroyed ||
            !documentId.startsWith('glyph:') ||
            !this._heldUntilLoaded.has(documentId) ||
            documentIsLoaded(this._bridge, documentId) ||
            this._bridge.isDeletedGlyphDocument?.(documentId) === true
        ) {
            return;
        }
        this._enqueueMissingGlyphIds([documentId.slice('glyph:'.length)], {
            immediate: true
        });
    }

    private _hasLoadedHeldDeltas(): boolean {
        return this._heldUntilLoaded
            .documentIds()
            .some((documentId) => documentIsLoaded(this._bridge, documentId));
    }

    /**
     * A document was loaded by another path (a hydrate, a cloud catch-up):
     * apply the packets that waited for it, in order.
     */
    drainDeltasHeldUntilLoaded(): void {
        this._pruneMissingGlyphHydrationIfResolved();
        if (
            !this._hasLoadedHeldDeltas() ||
            this._inboundFlush.kind === 'scheduled'
        ) {
            return;
        }
        this._inboundFlush = {
            kind: 'scheduled',
            queue: this._inboundFlush.queue
        };
        queueMicrotask(() => this._flushPendingYjsUpdates());
    }

    /** How many packets wait for `documentId` to load (tests, diagnostics). */
    heldUntilLoadedCount(documentId: string): number {
        return this._heldUntilLoaded.count(documentId);
    }

    private _applyInboundYjsMessages(
        messages: YjsUpdateMsg[],
        stats: { updateBytes: number; collaborationMessageCount: number }
    ): void {
        // Documents loaded since their packets were held go first.
        const ready: YjsUpdatePacket[] = [];
        for (const documentId of this._heldUntilLoaded.documentIds()) {
            if (documentIsLoaded(this._bridge, documentId)) {
                ready.push(...this._heldUntilLoaded.take(documentId));
            }
        }
        const incoming = [...ready, ...messages.flatMap((msg) => msg.updates)];
        let sawCatalogOrCoreUpdate = false;
        for (const arrived of incoming) {
            for (const packet of this._packetsReadyToApply(arrived)) {
                const packetDocumentId =
                    packet.documentId || FONT_CORE_DOCUMENT_ID;
                if (this._stoppedDocuments.has(packetDocumentId)) {
                    // An earlier packet of this document failed to apply:
                    // nothing after it applies or goes on to the room ahead
                    // of it. The document is broken until reload.
                    continue;
                }
                const update = toUint8Array(packet.update);
                stats.updateBytes += update.byteLength;
                if (packet.collaborationMessage) {
                    stats.collaborationMessageCount += 1;
                }
                const collaborationMessages = isCollaborationMessageEnvelope(
                    packet.collaborationMessage
                )
                    ? [packet.collaborationMessage]
                    : undefined;
                const isCatchUp =
                    packet.collaborationMessage?.source ===
                    'window-sync.catch-up';
                if (
                    !isCatchUp &&
                    (packetDocumentId === FONT_CORE_DOCUMENT_ID ||
                        packetDocumentId.startsWith('catalog:'))
                ) {
                    sawCatalogOrCoreUpdate = true;
                }
                const fromLinkedWindow =
                    !isCatchUp &&
                    packet.fromCollaborator !== true &&
                    window.windowRole?.isMainWindow?.() === true;
                try {
                    if (fromLinkedWindow) {
                        this._replayRefusedLinkedPackets(packetDocumentId);
                    }
                    if (isCatchUp) {
                        this._bridge.applyDocumentCatchUp(
                            packet.documentId || FONT_CORE_DOCUMENT_ID,
                            update,
                            collaborationMessages
                        );
                    } else {
                        this._bridge.applyRemoteUpdate(
                            update,
                            undefined,
                            collaborationMessages,
                            packet.documentId,
                            // A collaborator’s edit is theirs to undo: like
                            // main, keep it out of this window’s history.
                            packet.fromCollaborator === true
                                ? {
                                      fromCollaborator: true,
                                      captureInUndo: false
                                  }
                                : window.windowRole?.isMainWindow()
                                  ? // A linked window's own edit: main
                                    // projects the catalog for it.
                                    { fromLinkedWindow: true }
                                  : undefined
                        );
                        if (fromLinkedWindow) {
                            this._relayLinkedPacketToCloud(packet, update);
                        }
                    }
                } catch (error) {
                    if (fromLinkedWindow && isReadOnlyFontError(error)) {
                        // Main is read-only and refused its linked window's
                        // edit before anything changed. Nothing is damaged:
                        // the edit goes on to the cloud relay, which keeps
                        // it in main's write-ahead log unsent.
                        try {
                            this._keepRefusedLinkedPacket(
                                packet,
                                packetDocumentId,
                                update,
                                error
                            );
                            continue;
                        } catch (relayError) {
                            this._stopDocument(packetDocumentId, relayError);
                            continue;
                        }
                    }
                    this._stopDocument(packetDocumentId, error);
                }
            }
        }
        // If a non-catch-up catalog or core packet in this batch restored a
        // glyph whose delta was already held from an earlier message, hydrate
        // it now (on both main and linked windows). Never re-trigger on
        // `window-sync.catch-up` (which main sends while serving a hydration
        // request) or deleted/missing glyphs loop.
        if (sawCatalogOrCoreUpdate) {
            this._glyphCatalogIndexCache = null;
        }
        if (
            sawCatalogOrCoreUpdate &&
            (window.windowRole?.isLinkedWindow?.() === true ||
                window.windowRole?.isMainWindow?.() === true)
        ) {
            for (const documentId of this._heldUntilLoaded.documentIds()) {
                if (documentId.startsWith('glyph:')) {
                    this._requestHydrationForHeldGlyph(documentId);
                }
            }
        }
    }

    /**
     * The edit is in no copy but its author’s: the document is incomplete
     * from here on, so stop it loudly.
     */
    private _stopDocument(packetDocumentId: string, error: unknown): void {
        this._stoppedDocuments.add(packetDocumentId);
        this._refusedWhileReadOnly.delete(packetDocumentId);
        this._heldUntilLoaded.take(packetDocumentId);
        this._bridge.markDocumentBroken(
            packetDocumentId,
            error instanceof Error ? error : new Error(String(error))
        );
        if (
            window.windowRole?.isMainWindow?.() === true &&
            window.fontManager?.currentFont?.isCloudBacked?.() === true
        ) {
            // The edit never reached the cloud relay; say so in every window
            // instead of dropping it quietly.
            window.dispatchEvent(
                new CustomEvent('cloud-persist-failed', {
                    detail: {
                        documentId: packetDocumentId,
                        reason: String(error),
                        storageFull: false
                    }
                })
            );
        }
        this._applyHistoryTakeBacks();
    }

    /** Main hands a linked window's packet to the room relay. */
    private _relayLinkedPacketToCloud(
        packet: YjsUpdatePacket,
        update: Uint8Array
    ): void {
        if (this._relayedToCloud.has(packet)) {
            return;
        }
        this._relayedToCloud.add(packet);
        // The room gets the wire form, not the full replay values meant for
        // linked windows.
        const wireEnvelope = isCollaborationMessageEnvelope(
            packet.collaborationMessage
        )
            ? toWireReplayValues(packet.collaborationMessage)
            : null;
        if (typeof this._bridge.relayPeerPacketToCloud === 'function') {
            this._bridge.relayPeerPacketToCloud(
                update,
                wireEnvelope,
                packet.documentId,
                packet.burstKey,
                packet.dependsOn
            );
        } else {
            window.cloudPlugin?.relayPeerWindowUpdateToCloud?.(
                update,
                wireEnvelope,
                packet.documentId
            );
        }
    }

    /**
     * Main refused a linked window's packet because the font is read-only.
     * The packet still goes to the cloud relay, which keeps it in main's
     * write-ahead log without sending it (never lost), and it is remembered
     * here, in order, to go into main's document once main accepts edits
     * again. The reason is shown once. The document is not broken.
     */
    private _keepRefusedLinkedPacket(
        packet: YjsUpdatePacket,
        documentId: string,
        update: Uint8Array,
        error: Error
    ): void {
        this._relayLinkedPacketToCloud(packet, update);
        const kept = this._refusedWhileReadOnly.get(documentId) ?? [];
        kept.push(packet);
        this._refusedWhileReadOnly.set(documentId, kept);
        recordCollabTrace('linked-edit-kept-read-only', [], {
            document: documentId,
            kept: kept.length
        });
        noticeReadOnlyRefusal(error);
    }

    /**
     * Before a linked packet of `documentId` applies in main, put the
     * packets main refused earlier while read-only into the document, in
     * arrival order, so the new packet builds on them. While main is still
     * read-only they wait. A packet the document already holds (the cloud
     * session restored it from the write-ahead log) is skipped. They are
     * not relayed again: their rows are in the write-ahead log already.
     */
    private _replayRefusedLinkedPackets(documentId: string): void {
        const kept = this._refusedWhileReadOnly.get(documentId);
        if (!kept?.length || this._bridge.isReadOnly?.() === true) {
            return;
        }
        let applied = 0;
        let skipped = 0;
        let index = 0;
        try {
            while (index < kept.length) {
                const packet = kept[index];
                const update = toUint8Array(packet.update);
                const doc = documentInstanceOf(this._bridge, documentId);
                if (!doc) {
                    // Document was unloaded while read-only: prepend remaining
                    // kept packets ahead of any newer deltas already waiting in
                    // `_heldUntilLoaded` so hydration applies them in arrival order.
                    this._heldUntilLoaded.prepend(
                        documentId,
                        kept.slice(index)
                    );
                    kept.length = 0;
                    index = 0;
                    this._refusedWhileReadOnly.delete(documentId);
                    if (documentId.startsWith('glyph:')) {
                        queueMicrotask(() => {
                            this._requestHydrationForHeldGlyph(documentId);
                        });
                    }
                    return;
                }
                if (unsentRowIsIntegrated(doc, update)) {
                    skipped += 1;
                } else {
                    this._bridge.applyRemoteUpdate(
                        update,
                        undefined,
                        isCollaborationMessageEnvelope(
                            packet.collaborationMessage
                        )
                            ? [packet.collaborationMessage]
                            : undefined,
                        packet.documentId,
                        { fromLinkedWindow: true }
                    );
                    applied += 1;
                }
                index += 1;
            }
        } finally {
            if (index > 0 && kept.length) {
                kept.splice(0, index);
            }
        }
        this._refusedWhileReadOnly.delete(documentId);
        recordCollabTrace('linked-edit-kept-replayed', [], {
            document: documentId,
            applied,
            skipped
        });
    }

    /**
     * Main became writable again: put every document's refused linked
     * packets into main now, in order. A document that fails to take them
     * for any reason but read-only is stopped loudly; one that turned
     * read-only again keeps them for later.
     */
    private _replayAllRefusedLinkedPackets(): void {
        if (this._destroyed) {
            return;
        }
        const replayAll = () => {
            for (const documentId of [...this._refusedWhileReadOnly.keys()]) {
                if (this._stoppedDocuments.has(documentId)) {
                    this._refusedWhileReadOnly.delete(documentId);
                    continue;
                }
                try {
                    this._replayRefusedLinkedPackets(documentId);
                } catch (error) {
                    if (isReadOnlyFontError(error)) {
                        return;
                    }
                    this._stopDocument(documentId, error);
                }
            }
        };
        if (typeof this._bridge.runWithBatchedRemoteAfterSync === 'function') {
            this._bridge.runWithBatchedRemoteAfterSync(replayAll);
        } else {
            replayAll();
        }
        this._applyHistoryTakeBacks();
    }

    /** Linked packets main refused while read-only and still holds, per document (tests, diagnostics). */
    refusedWhileReadOnlyCount(documentId: string): number {
        return this._refusedWhileReadOnly.get(documentId)?.length ?? 0;
    }

    private _elapsed(startTime: number): number {
        const now = performance.now?.() ?? Date.now();
        return Math.round((now - startTime) * 10) / 10;
    }

    private _logTiming(label: string, detail: Record<string, unknown>): void {
        if (!WindowSync._timingLoggingEnabled) {
            return;
        }
        console.log(label, detail);
    }

    private _handleMessage(msg: SyncMessage): void {
        if (msg.sessionId !== this._sessionId) {
            return;
        }

        switch (msg.type) {
            case 'live-preview':
                if (msg.windowId === this._bridge.windowId) return;
                this._peers.add(msg.windowId);
                if (this._hasBootstrapPromise()) return;
                this._livePreviewReceiver?.receive(msg.previewId, msg.payload);
                break;

            case 'live-preview-end':
                if (msg.windowId === this._bridge.windowId) return;
                this._livePreviewReceiver?.end(msg.previewId);
                break;

            case 'yjs-update':
                if (msg.windowId === this._bridge.windowId) return;
                this._peers.add(msg.windowId);
                this._queueYjsUpdate(msg);
                break;

            case 'full-state-request':
                if (msg.windowId === this._bridge.windowId) return;
                this._peers.add(msg.windowId);
                // Only main answers. Another linked window may still be
                // bootstrapping itself, or hold a copy main no longer backs.
                if (window.windowRole?.isMainWindow?.() !== true) {
                    break;
                }
                if (this._cloudBootstrapGate.kind === 'holding') {
                    this._cloudBootstrapGate.pendingRequests += 1;
                    break;
                }
                void this.sendFullStateSnapshot().catch((error) => {
                    console.warn(
                        'WindowSync: full-state snapshot failed',
                        error
                    );
                });
                break;

            case 'full-state-begin':
                if (msg.windowId === this._bridge.windowId) return;
                this._peers.add(msg.windowId);
                if (this._hasAppliedFullStateSnapshot()) {
                    if (msg.cloudRelayState) {
                        window.cloudPlugin?.applyRelayedConnectionState?.(
                            msg.cloudRelayState
                        );
                    }
                    return;
                }
                if (!this._acceptInboundTransfer(msg.transferId)) {
                    return;
                }
                this._bridge.importChangeLog(msg.changeLog);
                if (msg.collaboratorTouchState) {
                    this._bridge.importCollaboratorTouchState?.(
                        msg.collaboratorTouchState
                    );
                }
                this._bridge.importCollaborationMessages(
                    msg.collaborationLog ?? []
                );
                if (this._fullStateBootstrap.kind === 'receiving') {
                    this._fullStateBootstrap.residency = msg.residency;
                    this._fullStateBootstrap.glyphCount = 0;
                    this._fullStateBootstrap.seedDocuments = [];
                }
                this._rememberSnapshotDocuments(msg.documents);
                try {
                    this._applySnapshotDocuments(msg.documents);
                } catch (error) {
                    this._failFullStateTransfer(
                        error instanceof Error
                            ? error
                            : new Error(String(error))
                    );
                    return;
                }
                this._applySparseResidency(msg.residency, { unload: false });
                if (msg.cloudRelayState) {
                    window.cloudPlugin?.applyRelayedConnectionState?.(
                        msg.cloudRelayState
                    );
                }
                break;

            case 'full-state-glyphs':
                if (msg.windowId === this._bridge.windowId) return;
                // Only `full-state-begin` may transition `requested -> receiving`.
                // Ignore mid-stream glyph batches for another peer's transfer.
                if (
                    this._fullStateBootstrap.kind !== 'receiving' ||
                    this._fullStateBootstrap.transferId !== msg.transferId
                ) {
                    return;
                }
                this._armFullStateTimeout();
                this._rememberSnapshotDocuments(msg.documents);
                try {
                    this._applySnapshotDocuments(msg.documents);
                } catch (error) {
                    this._failFullStateTransfer(
                        error instanceof Error
                            ? error
                            : new Error(String(error))
                    );
                    return;
                }
                break;

            case 'full-state-end': {
                if (msg.windowId === this._bridge.windowId) return;
                if (
                    this._fullStateBootstrap.kind !== 'receiving' ||
                    this._fullStateBootstrap.transferId !== msg.transferId
                ) {
                    return;
                }
                if (msg.glyphCount !== this._fullStateBootstrap.glyphCount) {
                    this._failFullStateTransfer(
                        new Error(
                            'Linked-window snapshot glyph count did not match'
                        )
                    );
                    return;
                }
                const { residency, seedDocuments, resolve, reject, timer } =
                    this._fullStateBootstrap;
                if (timer !== null) {
                    clearTimeout(timer);
                }
                this._fullStateBootstrap = {
                    kind: 'seeding',
                    seedDocuments,
                    resolve,
                    reject
                };
                if (residency) {
                    this._applySparseResidency(residency, {
                        unload: true
                    });
                }
                // Packets that waited for a document the snapshot loaded.
                this.drainDeltasHeldUntilLoaded();
                try {
                    const fontData = this._bridge.materializeSnapshotFont?.();
                    if (fontData) {
                        this._residentSnapshotConsumer?.(fontData);
                    }
                } catch (error) {
                    this._failFullStateTransfer(
                        error instanceof Error
                            ? error
                            : new Error(String(error))
                    );
                    return;
                }
                this._seedLinkedWorker();
                break;
            }

            case 'full-state-abort':
                if (msg.windowId === this._bridge.windowId) return;
                if (
                    this._fullStateBootstrap.kind !== 'receiving' ||
                    this._fullStateBootstrap.transferId !== msg.transferId
                ) {
                    return;
                }
                this._failFullStateTransfer(new Error(msg.error));
                break;

            case 'hydration-request':
                if (msg.windowId === this._bridge.windowId) return;
                this._peers.add(msg.windowId);
                if (!window.windowRole?.isMainWindow()) {
                    return;
                }
                this._serveHydrationRequest(msg);
                break;

            case 'hydration-result':
                if (msg.windowId === this._bridge.windowId) return;
                this._settleHydrationRequest(msg);
                break;

            case 'glyph-revisions':
                if (msg.windowId === this._bridge.windowId) return;
                if (window.windowRole?.isMainWindow()) {
                    return;
                }
                // Main held each commit's revisions until all had come; linked
                // windows never run cloud catch-up fetches themselves.
                this._bridge.applyGlyphRevisionFeed?.(
                    Array.isArray(msg.revisions) ? msg.revisions : [],
                    { hold: false, trackAwaitingFetch: false }
                );
                break;

            case 'sparse-residency':
                if (msg.windowId === this._bridge.windowId) return;
                this._peers.add(msg.windowId);
                if (
                    this._isAwaitingFullState() ||
                    this._hasBootstrapPromise()
                ) {
                    this._pendingResidency = msg.residency;
                    break;
                }
                this._applySparseResidency(msg.residency, { unload: true });
                break;

            case 'window-closing':
                this._peers.delete(msg.windowId);
                this._livePreviewReceiver?.endFromWindow(msg.windowId);
                break;

            case 'main-heartbeat':
                if (msg.windowId === this._bridge.windowId) return;
                if (window.windowRole?.isMainWindow()) return;
                this._noteMainAlive();
                break;

            case 'main-ping':
                if (msg.windowId === this._bridge.windowId) return;
                if (window.windowRole?.isMainWindow?.() === true) {
                    this._sendMainHeartbeat();
                }
                break;

            case 'main-detached':
                if (msg.windowId === this._bridge.windowId) return;
                if (window.windowRole?.isLinkedWindow?.() !== true) return;
                this._releaseMainLivenessTimersAndWatch();
                this._mainLiveness = { kind: 'linked-detached' };
                this._setLinkedReadOnly(true);
                // Replaces a take-over offer if the freed lock came first.
                this._showMainMissingOverlay();
                break;

            case 'claim-main':
                if (msg.windowId === this._bridge.windowId) return;
                if (window.windowRole?.isMainWindow?.() === true) {
                    // Main is alive: the claimer's probe sees this and backs off.
                    this._sendMainHeartbeat();
                    break;
                }
                // Another linked window becomes main from its own copy; this
                // window's document has no main any more, like main closing.
                for (const callback of this._mainWindowClosingListeners) {
                    callback();
                }
                break;

            case 'main-window-closing':
                if (msg.windowId === this._bridge.windowId) return;
                for (const callback of this._mainWindowClosingListeners) {
                    callback();
                }
                break;

            case 'cloud-connection-status':
                if (msg.windowId === this._bridge.windowId) return;
                window.cloudPlugin?.applyRelayedConnectionState?.(msg.state);
                break;

            case 'history-entry-taken-back':
                if (msg.windowId === this._bridge.windowId) return;
                this._receiveHistoryTakeBack(msg.takeBack);
                break;

            case 'cloud-persist-failed':
                if (msg.windowId === this._bridge.windowId) return;
                if (window.windowRole?.isLinkedWindow?.() !== true) return;
                window.dispatchEvent(
                    new CustomEvent('cloud-persist-failed', {
                        detail: msg.detail
                    })
                );
                break;
        }
    }

    private _mainLockName(): string {
        return mainWindowLockName(this._sessionId, this._channelName);
    }

    /**
     * Main liveness. Main holds a Web Lock for as long as it lives; a linked
     * window queues for the same lock and is granted it only once main is
     * gone (closed, crashed or dropped the document). No timers, so a hidden
     * main tab, whose timers the browser throttles, is never taken for gone.
     * Without Web Locks a linked window pings main, which answers from its
     * message handler.
     */
    private _startMainLiveness(): void {
        if (window.windowRole?.isMainWindow?.() === true) {
            this._mainLiveness = { kind: 'main', lockRelease: null };
            this._holdMainLock();
            return;
        }
        if (window.windowRole?.isLinkedWindow?.() !== true) {
            this._mainLiveness = { kind: 'main', lockRelease: null };
            return;
        }
        this._mainLiveness = {
            kind: 'linked-alive',
            misses: 0,
            awaitingReply: false,
            lockWatch: null,
            pingTimer: null
        };
        if (lockManager()) {
            this._watchMainLock();
            return;
        }
        this._startMainPings();
    }

    private _releaseMainLivenessTimersAndWatch(): void {
        const state = this._mainLiveness;
        if (state.kind === 'linked-alive' || state.kind === 'linked-missing') {
            if (state.pingTimer !== null) {
                clearInterval(state.pingTimer);
                state.pingTimer = null;
            }
            if (state.lockWatch !== null) {
                const watch = state.lockWatch;
                state.lockWatch = null;
                watch.abort();
            }
        } else if (state.kind === 'claiming-main') {
            if (state.probeTimer !== null) {
                clearTimeout(state.probeTimer);
                state.probeTimer = null;
            }
        }
    }

    private _holdMainLock(): void {
        const locks = lockManager();
        if (
            !locks ||
            this._mainLiveness.kind !== 'main' ||
            this._mainLiveness.lockRelease
        ) {
            return;
        }
        const held = new Promise<void>((resolve) => {
            if (this._mainLiveness.kind === 'main') {
                this._mainLiveness.lockRelease = resolve;
            }
        });
        void locks
            .request(this._mainLockName(), () => held)
            .catch((error: unknown) => {
                console.warn('WindowSync: main-window lock failed', error);
            });
    }

    private _watchMainLock(): void {
        const locks = lockManager();
        if (
            !locks ||
            this._destroyed ||
            this._mainLiveness.kind !== 'linked-alive' ||
            this._mainLiveness.lockWatch !== null
        ) {
            return;
        }
        const watch = new AbortController();
        this._mainLiveness.lockWatch = watch;
        void locks
            .request(this._mainLockName(), { signal: watch.signal }, () => {
                if (
                    this._mainLiveness.kind !== 'linked-alive' ||
                    this._mainLiveness.lockWatch !== watch
                ) {
                    return;
                }
                this._mainLiveness.lockWatch = null;
                this._latchMainMissing();
            })
            .catch((error: unknown) => {
                if (!isAbortError(error)) {
                    console.warn(
                        'WindowSync: main-window lock watch failed',
                        error
                    );
                }
            });
    }

    private _startMainPings(): void {
        if (
            this._mainLiveness.kind !== 'linked-alive' ||
            this._mainLiveness.pingTimer !== null
        ) {
            return;
        }
        // Jest (and other fake-timer hosts) must not arm intervals from construct.
        if (
            typeof process !== 'undefined' &&
            process.env &&
            process.env.NODE_ENV === 'test'
        ) {
            return;
        }
        this._mainLiveness.pingTimer = setInterval(() => {
            if (this._destroyed) {
                return;
            }
            const state = this._mainLiveness;
            if (state.kind === 'linked-alive') {
                // A throttled tick here only stretches the interval: a miss
                // counts only for a ping main did not answer.
                if (state.awaitingReply) {
                    state.misses += 1;
                    if (state.misses >= MAIN_PING_MISSES_BEFORE_LATCH) {
                        this._latchMainMissing();
                    }
                }
                if (this._mainLiveness.kind === 'linked-alive') {
                    this._mainLiveness.awaitingReply = true;
                }
                this._sendMainPing();
            } else if (state.kind === 'linked-missing') {
                this._sendMainPing();
            }
        }, MAIN_PING_INTERVAL_MS);
    }

    private _sendMainPing(): void {
        this._send({
            type: 'main-ping',
            windowId: this._bridge.windowId,
            sessionId: this._sessionId
        });
    }

    private _sendMainHeartbeat(): void {
        this._send({
            type: 'main-heartbeat',
            windowId: this._bridge.windowId,
            sessionId: this._sessionId,
            at: Date.now()
        });
    }

    private _noteMainAlive(): void {
        if (this._destroyed) {
            return;
        }
        const prev = this._mainLiveness;
        if (prev.kind === 'main' || prev.kind === 'linked-detached') {
            // Once detached (main opened another font), a late heartbeat must
            // stay in linked-detached and never re-arm lock watching or clear
            // the read-only state.
            return;
        }
        if (prev.kind === 'linked-alive') {
            prev.awaitingReply = false;
            prev.misses = 0;
            this._watchMainLock();
            return;
        }
        if (prev.kind === 'linked-missing') {
            this._mainLiveness = {
                kind: 'linked-alive',
                misses: 0,
                awaitingReply: false,
                lockWatch: prev.lockWatch,
                pingTimer: prev.pingTimer
            };
            this._setLinkedReadOnly(false);
            this._watchMainLock();
            this._wakeMissingGlyphHydrationRetry();
            return;
        }
        // prev.kind === 'claiming-main'
        if (prev.probeTimer !== null) {
            clearTimeout(prev.probeTimer);
        }
        this._mainLiveness = {
            kind: 'linked-alive',
            misses: 0,
            awaitingReply: false,
            lockWatch: null,
            pingTimer: null
        };
        this._setLinkedReadOnly(false);
        if (lockManager()) {
            this._watchMainLock();
        } else {
            this._startMainPings();
        }
        this._wakeMissingGlyphHydrationRetry();
    }

    private _latchMainMissing(): void {
        if (
            this._destroyed ||
            window.windowRole?.isMainWindow?.() === true ||
            this._mainLiveness.kind === 'linked-missing' ||
            this._mainLiveness.kind === 'linked-detached'
        ) {
            return;
        }
        const prev = this._mainLiveness;
        let lockWatch: AbortController | null = null;
        let pingTimer: ReturnType<typeof setInterval> | null = null;
        if (prev.kind === 'linked-alive') {
            lockWatch = prev.lockWatch;
            pingTimer = prev.pingTimer;
        } else if (prev.kind === 'claiming-main' && prev.probeTimer !== null) {
            clearTimeout(prev.probeTimer);
        }
        this._mainLiveness = {
            kind: 'linked-missing',
            lockWatch,
            pingTimer
        };
        this._setLinkedReadOnly(true);
        this._showMainMissingOverlay();
    }

    private _setLinkedReadOnly(readOnly: boolean): void {
        document.documentElement.classList.toggle(
            'linked-window-read-only',
            readOnly
        );
        document.documentElement.dataset.linkedReadOnly = readOnly
            ? 'true'
            : 'false';
        if (!readOnly) {
            // Main answered after all; leaving the overlay up would block
            // this window for the rest of the session.
            document.getElementById('linked-make-main-banner')?.remove();
        }
    }

    /**
     * Block a linked window that has no main. The overlay is what keeps it
     * from editing a document nobody else receives. When main dropped the
     * document on purpose (it opened another font) there is nothing to take
     * over: main reloads or closes this window.
     */
    private _showMainMissingOverlay(): void {
        const detached = this._mainLiveness.kind === 'linked-detached';
        const existing = document.getElementById('linked-make-main-banner');
        if (existing) {
            if (existing.dataset.detached === String(detached)) {
                return;
            }
            existing.remove();
        }
        const banner = document.createElement('div');
        banner.id = 'linked-make-main-banner';
        banner.className = 'info-popup-overlay';
        banner.dataset.detached = String(detached);
        banner.innerHTML = detached
            ? '<div class="info-popup confirm-dialog"><div class="info-popup-header"><h2>Font closed in the main window</h2></div><div class="info-popup-content"><p>The main window opened another font. This linked window is read-only.</p></div></div>'
            : '<div class="info-popup confirm-dialog"><div class="info-popup-header"><h2>Main window closed</h2></div><div class="info-popup-content"><p>This linked window is read-only. Make it the main window to continue editing (reloads and replays the WAL).</p><div class="dialog-actions"><button type="button" class="dialog-button dialog-button-primary" data-action="make-main">Make this the main window</button></div></div></div>';
        banner
            .querySelector('[data-action="make-main"]')
            ?.addEventListener('click', () => this.claimMainWindow());
        document.body.appendChild(banner);
    }
}

function toUint8Array(payload: BinaryPayload): Uint8Array {
    if (payload instanceof Uint8Array) {
        return payload;
    }
    if (Array.isArray(payload)) {
        return new Uint8Array(payload);
    }
    return new Uint8Array(payload);
}
