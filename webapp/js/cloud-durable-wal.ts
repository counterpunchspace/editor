import { inspectYjsUpdateV1 } from './rust-yrs';
import type { CollaborationMessageEnvelope } from './collaboration-message';
import { inCausalOrder } from './cloud-wal-order';
import { recordCollabTrace } from './collab-trace';
import { Logger } from './logger';
import type { StructuralBase } from './structural-edit-watch';

const console = new Logger('CloudDurableWal');

const DB_NAME = 'counterpunch-cloud-outbox';
const STORE = 'pending-transactions';
/** Schema without prepared/generation quarantine; one connection per WAL. */
const DB_VERSION = 4;
const DB_OPEN_TICK_MS = 100;
const DB_OPEN_TICKS = 15;
const FIRST_READABLE_DB_VERSION = 4;

export type CloudWalState = 'applied' | 'sent' | 'acknowledged';

export type CloudWalRevisionObligation = {
    kind: 'glyph-revision-publication';
    glyphIds: string[];
    published?: boolean;
};

export type CloudWalRecord = {
    assetId: string;
    documentId: string;
    clientTransactionId: string;
    /** Transaction ids that must be ACK'd before this row may flush. */
    dependsOn?: string[];
    collaborationMessage?: CollaborationMessageEnvelope | null;
    collaborationMetadata?: CollaborationMessageEnvelope['metadata'];
    revisionObligations?: CloudWalRevisionObligation[];
    state?: CloudWalState;
    attempts: number;
    updateBytes: Uint8Array;
    createdAt: number;
    /** Monotonic per-WAL append sequence; breaks same-ms `createdAt` ties and resists clock skew. */
    seq?: number;
    lastError?: string;
    /** The account that made the edit; missing on rows of earlier releases. */
    userId?: string;
    /**
     * Set on a copy of a row the room took without some of its edits: what
     * those are. A copy is never loaded, so it is neither sent nor counted.
     */
    notCarriedOver?: string[];
    /**
     * The drawing structures this edit was written over, so that after a
     * reload a simultaneous edit that replaced it is still told apart from
     * one that changed nothing. Stays on this device; missing on rows of
     * earlier releases and on edits that change no structure.
     */
    structuralBases?: StructuralBase[];
};

function copyUpdateBytes(bytes: Uint8Array): Uint8Array {
    return bytes.slice();
}

const BASE64_CHUNK_BYTES = 0x4000;

export function bytesToBase64(bytes: Uint8Array): string {
    if (!bytes?.byteLength) {
        return '';
    }
    const chunks: string[] = [];
    for (let i = 0; i < bytes.length; i += BASE64_CHUNK_BYTES) {
        const end = Math.min(i + BASE64_CHUNK_BYTES, bytes.length);
        chunks.push(String.fromCharCode(...bytes.subarray(i, end)));
    }
    return btoa(chunks.join(''));
}

export function base64ToBytes(encoded: string | undefined): Uint8Array {
    if (!encoded) {
        return new Uint8Array();
    }
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

export function walUpdateByteLength(record: CloudWalRecord): number {
    const raw = record.updateBytes as unknown;
    if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) {
        return raw.byteLength;
    }
    if (
        raw &&
        typeof raw === 'object' &&
        (raw as { buffer?: unknown }).buffer instanceof ArrayBuffer
    ) {
        return (raw as ArrayBufferView).byteLength;
    }
    return 0;
}

export function walUpdateBytes(record: CloudWalRecord): Uint8Array {
    const raw = record.updateBytes as unknown;
    if (raw instanceof Uint8Array) {
        return copyUpdateBytes(raw);
    }
    if (raw instanceof ArrayBuffer) {
        return new Uint8Array(raw.slice(0));
    }
    if (
        raw &&
        typeof raw === 'object' &&
        (raw as { buffer?: unknown }).buffer instanceof ArrayBuffer
    ) {
        const view = raw as ArrayBufferView;
        return new Uint8Array(
            view.buffer.slice(
                view.byteOffset,
                view.byteOffset + view.byteLength
            )
        );
    }
    return new Uint8Array();
}

export type CloudWalHealth = 'initializing' | 'ready' | 'unavailable';

/**
 * Explicit lifecycle state machine for `CloudDurableWal`.
 * Once `closed`, health/recovery transitions and change emissions are no-ops;
 * late `append()`/`acknowledgeMany()` calls may still flush via a short-lived
 * IndexedDB handle that closes immediately in `finally`.
 */
export type WalLifecycleState =
    | { kind: 'initializing'; loaded: boolean }
    | { kind: 'ready'; loaded: boolean }
    | {
          kind: 'unavailable';
          loaded: boolean;
          recoveryTimer: ReturnType<typeof setTimeout> | null;
          recoveryAttempts: number;
          recoverPromise: Promise<boolean> | null;
      }
    | { kind: 'closed'; loaded: boolean };

/**
 * Explicit IndexedDB handle lifecycle state machine for `CloudDurableWal`.
 * Replaces loose `_db`, `_openPromise`, and `_openGeneration` fields so a
 * late `append()`/`acknowledgeMany()` joining an in-flight `load()` open can
 * promote `allowWhenClosed` and never lose its write across `close()`.
 */
export type WalDbState =
    | { kind: 'closed'; generation: number }
    | {
          kind: 'opening';
          generation: number;
          promise: Promise<IDBDatabase>;
          allowWhenClosed: boolean;
      }
    | { kind: 'open'; generation: number; db: IDBDatabase };

const WRITE_ATTEMPTS = 3;
const WRITE_RETRY_DELAY_MS = 100;
const RECOVERY_BASE_DELAY_MS = 1_000;
const RECOVERY_MAX_DELAY_MS = 30_000;

function isQuotaExceededError(error: unknown): boolean {
    return (
        typeof error === 'object' &&
        error !== null &&
        'name' in error &&
        error.name === 'QuotaExceededError'
    );
}

/**
 * A row IndexedDB refused. The WAL still holds it in memory (so the outbox can
 * send it) and keeps retrying the write in the background.
 */
export class CloudWalPersistError extends Error {
    readonly quotaExceeded: boolean;

    constructor(cause: unknown) {
        const quotaExceeded = isQuotaExceededError(cause);
        super(
            quotaExceeded
                ? 'This browser’s storage for the site is full. Free up disk space or clear other site data so edits can be kept offline.'
                : `Cloud write-ahead storage is unavailable: ${
                      cause instanceof Error ? cause.message : String(cause)
                  }`
        );
        this.name = 'CloudWalPersistError';
        this.quotaExceeded = quotaExceeded;
    }
}

const WAL_PEER_CHANNEL = 'counterpunch-cloud-wal';

type WalRecordIdentity = Pick<
    CloudWalRecord,
    'assetId' | 'documentId' | 'clientTransactionId'
>;

export function recordKey(record: WalRecordIdentity): string {
    return `${record.assetId}:${record.documentId}:${record.clientTransactionId}`;
}

function normalizeLoadedRecord(record: CloudWalRecord): CloudWalRecord | null {
    const updateBytes = walUpdateBytes(record);
    if (updateBytes.byteLength === 0) {
        return null;
    }
    const dependsOn = Array.isArray(record.dependsOn)
        ? record.dependsOn.filter(
              (id): id is string => typeof id === 'string' && id.length > 0
          )
        : [];
    const seq =
        typeof record.seq === 'number' &&
        Number.isFinite(record.seq) &&
        record.seq > 0
            ? record.seq
            : undefined;
    return {
        assetId: record.assetId,
        documentId: record.documentId,
        clientTransactionId: record.clientTransactionId,
        dependsOn,
        collaborationMessage: record.collaborationMessage ?? null,
        collaborationMetadata:
            record.collaborationMetadata ||
            record.collaborationMessage?.metadata,
        revisionObligations: Array.isArray(record.revisionObligations)
            ? record.revisionObligations
            : [],
        state: record.state === 'sent' ? 'sent' : 'applied',
        attempts: Number(record.attempts ?? 0),
        updateBytes,
        createdAt: Number(record.createdAt || Date.now()),
        ...(seq !== undefined ? { seq } : {}),
        lastError: record.lastError,
        ...(typeof record.userId === 'string' && record.userId
            ? { userId: record.userId }
            : {}),
        ...(Array.isArray(record.structuralBases) &&
        record.structuralBases.length
            ? { structuralBases: record.structuralBases }
            : {})
    };
}

function minClocksByClient(record: CloudWalRecord): Map<number, number> | null {
    const bytes = walUpdateBytes(record);
    if (!bytes.byteLength) {
        return null;
    }
    try {
        const inspected = inspectYjsUpdateV1(bytes);
        const clocks = new Map<number, number>();
        for (const [clientKey, clock] of Object.entries(inspected.minClocks)) {
            clocks.set(Number(clientKey), clock);
        }
        return clocks.size > 0 ? clocks : null;
    } catch {
        return null;
    }
}

function compareYjsCausalOrder(a: CloudWalRecord, b: CloudWalRecord): number {
    if (a.documentId !== b.documentId) {
        return 0;
    }
    const aClocks = minClocksByClient(a);
    const bClocks = minClocksByClient(b);
    if (!aClocks || !bClocks) {
        return 0;
    }
    for (const [client, aClock] of aClocks) {
        const bClock = bClocks.get(client);
        if (bClock !== undefined && aClock !== bClock) {
            return aClock - bClock;
        }
    }
    return 0;
}

function compareWalRecords(a: CloudWalRecord, b: CloudWalRecord): number {
    if (a.seq !== undefined && b.seq !== undefined && a.seq !== b.seq) {
        return a.seq - b.seq;
    }
    if (a.createdAt !== b.createdAt) {
        return a.createdAt - b.createdAt;
    }
    const causal = compareYjsCausalOrder(a, b);
    if (causal !== 0) {
        return causal;
    }
    if (a.seq !== b.seq) {
        return a.seq === undefined ? -1 : 1;
    }
    return 0;
}

function persistableRecord(record: CloudWalRecord): CloudWalRecord & {
    key: string;
} {
    const normalized = normalizeLoadedRecord(record);
    if (!normalized) {
        throw new Error('Cloud WAL row requires update bytes');
    }
    return {
        ...normalized,
        key: recordKey(normalized)
    };
}

export class CloudDurableWal {
    private _lifecycle: WalLifecycleState = {
        kind: 'initializing',
        loaded: false
    };
    /**
     * The account whose token sends these rows, or null when unknown. Rows
     * another account made are never loaded, so they are neither sent nor
     * counted here; they stay stored for that account (CT-49).
     */
    userId: string | null = null;
    private _records = new Map<string, CloudWalRecord>();
    private _nextSeq = 1;
    private _pendingCount = 0;
    private _unacknowledgedCount = 0;
    private _pendingByDoc = new Map<string, number>();
    private _pendingTxCounts = new Map<string, number>();
    private _trackedRecordCount = 0;
    /** Lazily built per-document record buckets; nulled on any `_records` mutation. */
    private _recordsByDoc: Map<string, CloudWalRecord[]> | null = null;
    private _dbState: WalDbState = { kind: 'closed', generation: 0 };
    private _changeListeners = new Set<() => void>();
    /** Keys of rows held only in memory because IndexedDB refused them. */
    private _unpersisted = new Set<string>();
    /** Keys known to exist in IndexedDB (even if a later same-key write failed or raced). */
    private _persistedKeys = new Set<string>();
    /** Monotonic per-key write version to detect overlapping same-key appends. */
    private _nextWriteVersion = 0;
    private _latestWriteVersion = new Map<string, number>();
    /** Keys already acknowledged by the room whose IndexedDB delete failed. */
    private _pendingDeletes = new Set<string>();
    /**
     * Rows an edit hold in this page staged. The hold sends them merged
     * under the same id, so a resend must not send them early: the room
     * would commit the first edit and refuse the merged one. After a
     * reload no hold owns them and they replay like any unsent edit.
     */
    private _heldStaged = new Set<string>();
    /**
     * Rows still in IndexedDB that a longer row (the key) holds in full.
     * They are deleted in the same transaction that stores it, so there is
     * always one of them on the device.
     */
    private _superseded = new Map<string, string[]>();
    /**
     * Bounded ring-set of keys already durably acknowledged in this WAL
     * instance. Prevents a late `append()` (e.g. from `PatchSyncEngine`'s
     * global `_cloudEmitPersistChain` after an HTTP/WS ack) from resurrecting
     * an already-acknowledged row.
     */
    private _ackedKeys = new Set<string>();
    /** Active IndexedDB operations; defers post-close `_resetDb()` until all finish. */
    private _activeDbOps = 0;
    /**
     * Another tab on the same font loads the same rows. When one tab drops a
     * row, the others hear it here, so their pending count and unload prompt
     * do not wait for a row that is already gone.
     */
    private _peerChannel: BroadcastChannel | null = null;

    get lifecycleState(): WalLifecycleState {
        return this._lifecycle;
    }

    get dbState(): WalDbState {
        return this._dbState;
    }

    private _transitionLifecycle(next: WalLifecycleState): void {
        const prev = this._lifecycle;
        if (prev === next || prev.kind === 'closed') {
            return;
        }
        if (prev.kind === 'unavailable' && prev.recoveryTimer !== null) {
            const keptTimer =
                next.kind === 'unavailable' &&
                next.recoveryTimer === prev.recoveryTimer;
            if (!keptTimer) {
                clearTimeout(prev.recoveryTimer);
                prev.recoveryTimer = null;
            }
        }
        this._lifecycle = next;
    }

    private _isClosed(): boolean {
        return this._lifecycle.kind === 'closed';
    }

    private _ensurePeerChannel(): void {
        if (
            this._isClosed() ||
            this._peerChannel ||
            typeof BroadcastChannel === 'undefined'
        ) {
            return;
        }
        try {
            this._peerChannel = new BroadcastChannel(WAL_PEER_CHANNEL);
            // Node (tests, tooling) would otherwise stay alive for the channel.
            (this._peerChannel as { unref?: () => void }).unref?.();
            this._peerChannel.onmessage = (event: MessageEvent) => {
                const keys = (event.data as { dropped?: unknown })?.dropped;
                if (!Array.isArray(keys)) {
                    return;
                }
                let changed = false;
                for (const key of keys) {
                    if (typeof key !== 'string') {
                        continue;
                    }
                    this._rememberAcknowledged(key);
                    this._persistedKeys.delete(key);
                    const deletedRecord = this._removeRecord(key);
                    if (this._heldStaged.has(key)) {
                        recordCollabTrace('wal-held-row-sent-by-peer', [], {
                            key
                        });
                    }
                    const deletedPending = this._pendingDeletes.delete(key);
                    if (deletedRecord || deletedPending) {
                        this._unpersisted.delete(key);
                        this._heldStaged.delete(key);
                        changed = true;
                    }
                }
                if (changed) {
                    this._emitChange();
                }
            };
        } catch {
            this._peerChannel = null;
        }
    }

    private _announceDropped(keys: string[]): void {
        if (this._isClosed() || !keys.length) {
            return;
        }
        this._ensurePeerChannel();
        try {
            this._peerChannel?.postMessage({ dropped: keys });
        } catch {
            /* other tabs fall back to their next load */
        }
    }

    get health(): CloudWalHealth {
        return this._lifecycle.kind === 'closed'
            ? 'unavailable'
            : this._lifecycle.kind;
    }

    /** True once a load succeeded; appends after that never lose a row. */
    get isLoaded(): boolean {
        return this._lifecycle.loaded;
    }

    private _adjustRecordCounters(record: CloudWalRecord, delta: 1 | -1): void {
        if (record.state === 'acknowledged') {
            return;
        }
        this._unacknowledgedCount += delta;
        if (walUpdateByteLength(record) <= 0) {
            return;
        }
        this._pendingCount += delta;
        const nextDocCount =
            (this._pendingByDoc.get(record.documentId) ?? 0) + delta;
        if (nextDocCount > 0) {
            this._pendingByDoc.set(record.documentId, nextDocCount);
        } else {
            this._pendingByDoc.delete(record.documentId);
        }
        const nextTxCount =
            (this._pendingTxCounts.get(record.clientTransactionId) ?? 0) +
            delta;
        if (nextTxCount > 0) {
            this._pendingTxCounts.set(record.clientTransactionId, nextTxCount);
        } else {
            this._pendingTxCounts.delete(record.clientTransactionId);
        }
    }

    private _putRecord(key: string, record: CloudWalRecord): void {
        this._ensureCountersSynced();
        const previous = this._records.get(key);
        if (previous) {
            this._adjustRecordCounters(previous, -1);
        }
        this._records.set(key, record);
        this._adjustRecordCounters(record, 1);
        this._trackedRecordCount = this._records.size;
        this._recordsByDoc = null;
    }

    private _removeRecord(key: string): boolean {
        this._ensureCountersSynced();
        this._latestWriteVersion.delete(key);
        const previous = this._records.get(key);
        if (!previous) {
            return false;
        }
        this._records.delete(key);
        this._adjustRecordCounters(previous, -1);
        this._trackedRecordCount = this._records.size;
        this._recordsByDoc = null;
        return true;
    }

    private _clearRecords(): void {
        for (const key of this._records.keys()) {
            this._latestWriteVersion.delete(key);
        }
        this._records.clear();
        this._pendingCount = 0;
        this._unacknowledgedCount = 0;
        this._pendingByDoc.clear();
        this._pendingTxCounts.clear();
        this._trackedRecordCount = 0;
        this._recordsByDoc = null;
    }

    private _ensureCountersSynced(): void {
        if (this._records.size === this._trackedRecordCount) {
            return;
        }
        this._pendingCount = 0;
        this._unacknowledgedCount = 0;
        this._pendingByDoc.clear();
        this._pendingTxCounts.clear();
        for (const record of this._records.values()) {
            this._adjustRecordCounters(record, 1);
        }
        this._trackedRecordCount = this._records.size;
        this._recordsByDoc = null;
    }

    private _getRecordsByDoc(): Map<string, CloudWalRecord[]> {
        this._ensureCountersSynced();
        if (!this._recordsByDoc) {
            const byDoc = new Map<string, CloudWalRecord[]>();
            for (const record of this._records.values()) {
                let list = byDoc.get(record.documentId);
                if (!list) {
                    list = [];
                    byDoc.set(record.documentId, list);
                }
                list.push(record);
            }
            this._recordsByDoc = byDoc;
        }
        return this._recordsByDoc;
    }

    get pendingCount(): number {
        this._ensureCountersSynced();
        return this._pendingCount;
    }

    /** Count of unacknowledged WAL rows (including held staged rows), in O(1). */
    get unacknowledgedCount(): number {
        this._ensureCountersSynced();
        return this._unacknowledgedCount;
    }

    /** Distinct document ids with at least one pending non-empty WAL row, in O(1). */
    pendingDocumentIds(): Iterable<string> {
        this._ensureCountersSynced();
        return this._pendingByDoc.keys();
    }

    /** Unacked rows for one room. Adapters share this log, so a glyph row must not count as font-deps work. */
    pendingCountFor(documentId: string): number {
        this._ensureCountersSynced();
        return this._pendingByDoc.get(documentId) ?? 0;
    }

    /**
     * Fires after a row is stored or dropped. Every adapter listening on a
     * shared log needs this: an ack handled by the glyph socket otherwise
     * never wakes a waiter registered on font-deps.
     */
    onChange(listener: () => void): () => void {
        this._changeListeners.add(listener);
        return () => {
            this._changeListeners.delete(listener);
        };
    }

    private _emitChange(): void {
        for (const listener of this._changeListeners) {
            try {
                listener();
            } catch (error) {
                console.warn('CloudDurableWal: change listener failed', error);
            }
        }
    }

    getRecord(record: WalRecordIdentity): CloudWalRecord | undefined {
        return this._records.get(recordKey(record));
    }

    recordsFor(documentId?: string): CloudWalRecord[] {
        const list = documentId
            ? [...(this._getRecordsByDoc().get(documentId) ?? [])]
            : [...this._records.values()];
        return list.sort(compareWalRecords);
    }

    /**
     * True while a row this transaction depends on (`dependsOn`) is still
     * pending, in any document. A glyph-revision stamp must not reach peers
     * before the glyph bytes it announces are in their rooms.
     */
    hasPendingDependencies(
        documentId: string,
        clientTransactionId: string,
        assetId?: string
    ): boolean {
        let record: CloudWalRecord | undefined;
        if (assetId) {
            record = this._records.get(
                recordKey({ assetId, documentId, clientTransactionId })
            );
        } else {
            for (const candidate of this._records.values()) {
                if (
                    candidate.documentId === documentId &&
                    candidate.clientTransactionId === clientTransactionId
                ) {
                    record = candidate;
                    break;
                }
            }
        }
        const dependsOn = record?.dependsOn ?? [];
        if (!dependsOn.length) {
            return false;
        }
        this._ensureCountersSynced();
        for (const dep of dependsOn) {
            if (this._pendingTxCounts.has(dep)) {
                return true;
            }
        }
        return false;
    }

    transactionIdsFor(documentId: string): Set<string> {
        const ids = new Set<string>();
        for (const record of this._getRecordsByDoc().get(documentId) ?? []) {
            ids.add(record.clientTransactionId);
        }
        return ids;
    }

    holdStaged(record: WalRecordIdentity): void {
        const key = recordKey(record);
        if (this._ackedKeys.has(key)) {
            return;
        }
        this._heldStaged.add(key);
    }

    releaseStaged(record: WalRecordIdentity): void {
        this._heldStaged.delete(recordKey(record));
    }

    isHeldStaged(record: WalRecordIdentity): boolean {
        return this._heldStaged.has(recordKey(record));
    }

    isAcknowledged(record: WalRecordIdentity): boolean {
        return this._ackedKeys.has(recordKey(record));
    }

    private _rememberAcknowledged(key: string): void {
        this._ackedKeys.add(key);
        if (this._ackedKeys.size > 2000) {
            const oldest = this._ackedKeys.values().next().value;
            if (oldest !== undefined) {
                this._ackedKeys.delete(oldest);
            }
        }
    }

    /**
     * Unacked rows in dependsOn order (creation order within independent
     * rows). Rows a hold in this page still owns are left out unless
     * `includeHeld`.
     */
    replayableRecords(options?: {
        includeHeld?: boolean;
        documentId?: string;
    }): CloudWalRecord[] {
        const pending = this.recordsFor(options?.documentId).filter(
            (record) =>
                record.state !== 'acknowledged' &&
                (options?.includeHeld === true ||
                    !this._heldStaged.has(recordKey(record)))
        );
        if (
            pending.length <= 1 ||
            pending.every((record) => !record.dependsOn?.length)
        ) {
            return pending;
        }
        const byKey = new Map<string, CloudWalRecord>();
        const keysByTxId = new Map<string, string[]>();
        const unvisited = new Map<string, string[]>();
        for (const record of pending) {
            const key = recordKey(record);
            byKey.set(key, record);
            const rows = unvisited.get(record.documentId);
            if (rows) {
                rows.push(key);
            } else {
                unvisited.set(record.documentId, [key]);
            }
            const list = keysByTxId.get(record.clientTransactionId);
            if (list) {
                list.push(key);
            } else {
                keysByTxId.set(record.clientTransactionId, [key]);
            }
        }
        const result: CloudWalRecord[] = [];
        const visiting = new Set<string>();
        const visited = new Set<string>();
        const visit = (key: string): void => {
            if (visited.has(key) || visiting.has(key)) {
                return;
            }
            const record = byKey.get(key);
            if (!record) {
                return;
            }
            visiting.add(key);
            for (const dep of record.dependsOn || []) {
                const depKeys = keysByTxId.get(dep);
                if (!depKeys) {
                    continue;
                }
                for (const depKey of depKeys) {
                    // The rows of its document before it go first.
                    const rows = unvisited.get(byKey.get(depKey)!.documentId)!;
                    while (rows.length && !visited.has(depKey)) {
                        visit(rows.shift()!);
                    }
                }
            }
            visiting.delete(key);
            visited.add(key);
            result.push(record);
        };
        for (const record of pending) {
            visit(recordKey(record));
        }
        return result;
    }

    private async _ensureDb(options?: {
        allowWhenClosed?: boolean;
    }): Promise<IDBDatabase> {
        if (this._isClosed() && !options?.allowWhenClosed) {
            throw new Error('Cloud WAL is closed');
        }
        if (this._dbState.kind === 'open') {
            return this._dbState.db;
        }
        if (this._dbState.kind === 'opening') {
            if (options?.allowWhenClosed === true) {
                this._dbState.allowWhenClosed = true;
            }
            return this._dbState.promise;
        }
        const openGeneration = this._dbState.generation;
        const openingState: Extract<WalDbState, { kind: 'opening' }> = {
            kind: 'opening',
            generation: openGeneration,
            promise: null as unknown as Promise<IDBDatabase>,
            allowWhenClosed: options?.allowWhenClosed === true
        };
        this._dbState = openingState;
        const openPromise = new Promise<IDBDatabase>((resolve, reject) => {
            if (typeof indexedDB === 'undefined') {
                reject(new Error('IndexedDB is unavailable'));
                return;
            }
            const request = indexedDB.open(DB_NAME, DB_VERSION);
            let timer: ReturnType<typeof setTimeout> | undefined;
            let settled = false;
            const settle = (fn: () => void) => {
                if (settled) {
                    return;
                }
                settled = true;
                if (timer) {
                    clearTimeout(timer);
                }
                fn();
            };
            // Count only time in which the page could have taken the answer.
            // Building a large font blocks it for seconds, and one timer over
            // the whole wait ran out before the answer that was already there.
            let ticksLeft = DB_OPEN_TICKS;
            const tick = () => {
                ticksLeft -= 1;
                if (ticksLeft < 0) {
                    settle(() => reject(new Error('IndexedDB open timed out')));
                    return;
                }
                timer = setTimeout(tick, DB_OPEN_TICK_MS);
            };
            tick();
            request.onupgradeneeded = (event) => {
                const db = request.result;
                // Rows are unsent edits. Only the formats before version 4
                // are unreadable; a later bump must migrate, not drop.
                if (
                    db.objectStoreNames.contains(STORE) &&
                    event.oldVersion < FIRST_READABLE_DB_VERSION
                ) {
                    db.deleteObjectStore(STORE);
                }
                if (!db.objectStoreNames.contains(STORE)) {
                    db.createObjectStore(STORE, { keyPath: 'key' });
                }
            };
            request.onsuccess = () => {
                if (
                    settled ||
                    openGeneration !== this._dbState.generation ||
                    this._dbState !== openingState ||
                    (this._isClosed() && !openingState.allowWhenClosed)
                ) {
                    request.result.close();
                    if (!settled) {
                        settle(() => reject(new Error('Cloud WAL is closed')));
                    }
                    return;
                }
                settle(() => {
                    const db = request.result;
                    this._dbState = {
                        kind: 'open',
                        generation: openGeneration,
                        db
                    };
                    db.onclose = () => this._markDbClosedIfCurrent(db);
                    // A newer editor in another tab is upgrading the
                    // database; holding it open would block that tab.
                    db.onversionchange = () => {
                        db.close();
                        this._markDbClosedIfCurrent(db);
                    };
                    resolve(db);
                });
            };
            request.onerror = () => settle(() => reject(request.error));
            request.onblocked = () =>
                settle(() => reject(new Error('IndexedDB is blocked')));
        }).finally(() => {
            if (this._dbState === openingState) {
                this._dbState = {
                    kind: 'closed',
                    generation: openGeneration
                };
            }
        });
        openingState.promise = openPromise;
        return openPromise;
    }

    private _markDbClosedIfCurrent(db: IDBDatabase): void {
        if (this._dbState.kind === 'open' && this._dbState.db === db) {
            this._dbState = {
                kind: 'closed',
                generation: this._dbState.generation
            };
        }
    }

    private async _withActiveDbOp<T>(fn: () => Promise<T>): Promise<T> {
        this._activeDbOps += 1;
        try {
            return await fn();
        } finally {
            this._activeDbOps -= 1;
            if (this._isClosed() && this._activeDbOps === 0) {
                this._resetDb();
            }
        }
    }

    async load(assetId: string): Promise<CloudWalRecord[]> {
        if (typeof indexedDB === 'undefined') {
            this._unavailableState();
            return [];
        }
        if (this._isClosed()) {
            return [];
        }
        let records: CloudWalRecord[];
        try {
            records = await this._withActiveDbOp(async () => {
                const db = await this._ensureDb();
                if (this._isClosed()) {
                    return [];
                }
                return await new Promise<CloudWalRecord[]>(
                    (resolve, reject) => {
                        const tx = db.transaction(STORE, 'readonly');
                        const store = tx.objectStore(STORE);
                        const range =
                            typeof IDBKeyRange !== 'undefined' &&
                            typeof IDBKeyRange.bound === 'function'
                                ? IDBKeyRange.bound(
                                      `${assetId}:`,
                                      `${assetId}:\uffff`
                                  )
                                : undefined;
                        const request =
                            range !== undefined
                                ? store.getAll(range)
                                : store.getAll();
                        request.onerror = () => reject(request.error);
                        request.onsuccess = () => {
                            const loaded: CloudWalRecord[] = [];
                            let ofOthers = 0;
                            for (const raw of request.result as Array<
                                CloudWalRecord & { key: string }
                            >) {
                                if (
                                    raw.assetId !== assetId ||
                                    raw.notCarriedOver
                                ) {
                                    continue;
                                }
                                const normalized = normalizeLoadedRecord(raw);
                                if (
                                    this.userId &&
                                    normalized?.userId &&
                                    normalized.userId !== this.userId
                                ) {
                                    ofOthers += 1;
                                } else if (normalized) {
                                    loaded.push(normalized);
                                }
                            }
                            if (ofOthers > 0) {
                                recordCollabTrace(
                                    'wal-rows-of-other-account-kept',
                                    [],
                                    { asset: assetId, rows: ofOthers }
                                );
                            }
                            resolve(loaded);
                        };
                    }
                );
            });
        } catch (error) {
            if (!this._isClosed()) {
                this._unavailableState();
            }
            if (this._activeDbOps === 0) {
                this._resetDb();
            }
            throw error;
        }
        if (this._isClosed()) {
            return [];
        }
        const existingForAsset = [...this._records.entries()].flatMap(
            ([key, record]) =>
                record.assetId === assetId && !this._ackedKeys.has(key)
                    ? [[key, record] as const]
                    : []
        );
        this._clearRecords();
        let maxSeq = 0;
        const superseded = new Set([...this._superseded.values()].flat());
        for (const record of records) {
            const key = recordKey(record);
            if (!this._ackedKeys.has(key) && !superseded.has(key)) {
                this._putRecord(key, record);
                this._persistedKeys.add(key);
                if (typeof record.seq === 'number' && record.seq > maxSeq) {
                    maxSeq = record.seq;
                }
            }
        }
        const toMerge = existingForAsset
            .filter(
                ([key]) =>
                    !this._records.has(key) ||
                    this._unpersisted.has(key) ||
                    this._latestWriteVersion.has(key) ||
                    this._records.get(key)?.seq === undefined
            )
            .sort(([, a], [, b]) => compareWalRecords(a, b));
        for (const [key, record] of toMerge) {
            let merged = record;
            if (merged.seq === undefined || merged.seq <= maxSeq) {
                maxSeq += 1;
                merged = { ...merged, seq: maxSeq };
            } else if (merged.seq > maxSeq) {
                maxSeq = merged.seq;
            }
            this._putRecord(key, merged);
        }
        const rows = this.recordsFor();
        const ordered = inCausalOrder(rows);
        if (ordered.some((row, index) => row !== rows[index])) {
            // Only here, not in the database, which other windows write too.
            for (const row of ordered)
                this._putRecord(recordKey(row), { ...row, seq: ++maxSeq });
            recordCollabTrace('wal-rows-reordered', [], {
                asset: assetId,
                rows: rows.length
            });
        }
        for (const keySet of [this._unpersisted, this._persistedKeys]) {
            for (const key of [...keySet]) {
                if (!this._records.has(key)) {
                    keySet.delete(key);
                }
            }
        }
        if (maxSeq >= this._nextSeq) {
            this._nextSeq = maxSeq + 1;
        }
        this._lifecycle.loaded = true;
        this._ensurePeerChannel();
        if (this._unpersisted.size > 0 || this._pendingDeletes.size > 0) {
            this._unavailableState();
        } else {
            this._transitionLifecycle({ kind: 'ready', loaded: true });
        }
        return [...this._records.values()];
    }

    private _resetDb(): void {
        const nextGeneration = this._dbState.generation + 1;
        if (this._dbState.kind === 'open') {
            try {
                this._dbState.db.close();
            } catch {
                /* already closing */
            }
        }
        this._dbState = { kind: 'closed', generation: nextGeneration };
    }

    private async _runDbStoreWrite(
        mutate: (store: IDBObjectStore) => void
    ): Promise<void> {
        await this._withActiveDbOp(async () => {
            const db = await this._ensureDb({ allowWhenClosed: true });
            await new Promise<void>((resolve, reject) => {
                const tx = db.transaction(STORE, 'readwrite');
                mutate(tx.objectStore(STORE));
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error);
                tx.onabort = () => reject(tx.error);
            });
        });
    }

    private async _runDbStoreWriteWithRetry(
        run: () => Promise<void>,
        options: {
            maxAttempts: number;
            stopOnQuota?: boolean;
            delayMs?: number;
        }
    ): Promise<void> {
        const limit = Math.max(1, options.maxAttempts);
        for (let attempt = 1; ; attempt += 1) {
            try {
                await run();
                return;
            } catch (error) {
                if (this._activeDbOps === 0) {
                    this._resetDb();
                }
                if (
                    attempt >= limit ||
                    this._isClosed() ||
                    (options.stopOnQuota && isQuotaExceededError(error))
                ) {
                    throw error;
                }
                if (options.delayMs) {
                    await new Promise((resolve) =>
                        setTimeout(resolve, options.delayMs! * attempt)
                    );
                }
            }
        }
    }

    private async _putRows(
        rows: Array<CloudWalRecord & { key: string }>
    ): Promise<void> {
        await this._runDbStoreWrite((store) => {
            for (const row of rows) {
                store.put(row);
                for (const key of this._superseded.get(row.key) ?? []) {
                    store.delete(key);
                }
            }
        });
    }

    private async _putRowsWithRetry(
        rows: Array<CloudWalRecord & { key: string }>,
        maxAttempts = WRITE_ATTEMPTS
    ): Promise<void> {
        await this._runDbStoreWriteWithRetry(() => this._putRows(rows), {
            maxAttempts,
            stopOnQuota: true,
            delayMs: WRITE_RETRY_DELAY_MS
        });
    }

    private _noteRowsStored(rows: Iterable<{ key: string }>): void {
        for (const { key } of rows) {
            this._persistedKeys.add(key);
            for (const old of this._superseded.get(key) ?? []) {
                this._persistedKeys.delete(old);
            }
            this._superseded.delete(key);
        }
    }

    private _unpersistedRows(): Array<CloudWalRecord & { key: string }> {
        const rows: Array<CloudWalRecord & { key: string }> = [];
        for (const key of this._unpersisted) {
            const record = this._records.get(key);
            if (!record) {
                continue;
            }
            if (
                record.updateBytes instanceof Uint8Array &&
                record.updateBytes.byteLength > 0
            ) {
                rows.push(
                    (record as CloudWalRecord & { key?: string }).key === key
                        ? (record as CloudWalRecord & { key: string })
                        : { ...record, key }
                );
            } else {
                rows.push(persistableRecord(record));
            }
        }
        return rows;
    }

    private _markPersisted(
        writtenRows?: Iterable<
            string | (Pick<CloudWalRecord, 'updateBytes'> & { key: string })
        >
    ): void {
        let hadSuperseded = false;
        if (writtenRows) {
            for (const entry of writtenRows) {
                if (typeof entry === 'string') {
                    this._unpersisted.delete(entry);
                    continue;
                }
                const current = this._records.get(entry.key);
                if (current && current.updateBytes !== entry.updateBytes) {
                    // A newer append() for the same key superseded this row
                    // while our IDB write was in flight (and our write may
                    // have overwritten it in IDB). Keep it unpersisted so
                    // recovery rewrites the newer bytes.
                    this._unpersisted.add(entry.key);
                    hadSuperseded = true;
                } else {
                    this._unpersisted.delete(entry.key);
                }
            }
        } else {
            this._unpersisted.clear();
        }
        if (hadSuperseded && !this._isClosed()) {
            this._unavailableState();
            this._scheduleRecovery();
            return;
        }
        if (
            this._isClosed() ||
            this._unpersisted.size > 0 ||
            this._pendingDeletes.size > 0
        ) {
            return;
        }
        this._transitionLifecycle({
            kind: 'ready',
            loaded: this._lifecycle.loaded
        });
    }

    private _unavailableState(): Extract<
        WalLifecycleState,
        { kind: 'unavailable' }
    > | null {
        if (this._isClosed()) {
            return null;
        }
        if (this._lifecycle.kind !== 'unavailable') {
            this._transitionLifecycle({
                kind: 'unavailable',
                loaded: this._lifecycle.loaded,
                recoveryTimer: null,
                recoveryAttempts: 0,
                recoverPromise: null
            });
        }
        return this._lifecycle.kind === 'unavailable' ? this._lifecycle : null;
    }

    private _scheduleRecovery(): void {
        if (
            this._isClosed() ||
            (this._lifecycle.kind === 'unavailable' &&
                this._lifecycle.recoveryTimer !== null) ||
            typeof indexedDB === 'undefined'
        ) {
            return;
        }
        const state = this._unavailableState();
        if (!state) {
            return;
        }
        const delay = Math.min(
            RECOVERY_MAX_DELAY_MS,
            RECOVERY_BASE_DELAY_MS * 2 ** Math.min(state.recoveryAttempts, 5)
        );
        state.recoveryAttempts += 1;
        state.recoveryTimer = setTimeout(() => {
            if (this._lifecycle === state) {
                state.recoveryTimer = null;
            }
            void this.recover();
        }, delay);
    }

    private async _deletePersistedKeys(keys: string[]): Promise<unknown> {
        try {
            await this._deleteKeysWithRetry(keys);
            for (const key of keys) {
                this._pendingDeletes.delete(key);
                this._persistedKeys.delete(key);
            }
            return null;
        } catch (error) {
            for (const key of keys) {
                this._pendingDeletes.add(key);
            }
            this._unavailableState();
            this._scheduleRecovery();
            return error;
        }
    }

    private async _cleanupAckedWrittenKeys(
        writtenKeys: string[]
    ): Promise<void> {
        const cleaned = new Set<string>();
        while (true) {
            const acked = writtenKeys.filter(
                (key) => !cleaned.has(key) && this._ackedKeys.has(key)
            );
            if (!acked.length) {
                return;
            }
            for (const key of acked) {
                cleaned.add(key);
            }
            await this._deletePersistedKeys(acked);
        }
    }

    /**
     * Writes rows IndexedDB refused earlier (or a probe when none are left)
     * and returns the WAL to ready on success.
     */
    async recover(): Promise<boolean> {
        if (this._isClosed()) {
            return false;
        }
        if (
            this._lifecycle.kind === 'unavailable' &&
            this._lifecycle.recoverPromise
        ) {
            return this._lifecycle.recoverPromise;
        }
        const state = this._unavailableState();
        if (!state) {
            return false;
        }
        const run = this._recoverOnce().finally(() => {
            if (state.recoverPromise === run) {
                state.recoverPromise = null;
            }
        });
        state.recoverPromise = run;
        return run;
    }

    private async _recoverOnce(): Promise<boolean> {
        if (this._isClosed()) {
            return false;
        }
        let writtenRows: Array<CloudWalRecord & { key: string }> = [];
        try {
            if (this._pendingDeletes.size) {
                const deleteError = await this._deletePersistedKeys([
                    ...this._pendingDeletes
                ]);
                if (deleteError) {
                    throw deleteError;
                }
            }
            const rows = this._unpersistedRows();
            if (rows.length) {
                await this._putRowsWithRetry(rows);
                this._noteRowsStored(rows);
                writtenRows = rows;
            } else {
                await this._probe();
            }
        } catch (error) {
            if (this._isClosed()) {
                return false;
            }
            console.warn('CloudDurableWal: recovery write failed', error);
            this._unavailableState();
            this._scheduleRecovery();
            this._emitChange();
            return false;
        }
        if (this._isClosed()) {
            return false;
        }
        if (writtenRows.length) {
            await this._cleanupAckedWrittenKeys(
                writtenRows.map((row) => row.key)
            );
        }
        this._markPersisted(writtenRows);
        this._emitChange();
        return this.health === 'ready';
    }

    /**
     * Keep a copy of rows whose edits `names` are missing from the font, past
     * their acknowledgement. Returns whether any of them was not kept yet.
     */
    async keepNotCarriedOver(
        records: CloudWalRecord[],
        names: string[]
    ): Promise<boolean> {
        const copies = records.map((record) => {
            const row = persistableRecord(record);
            return {
                ...row,
                key: `${row.key}:not-carried-over`,
                notCarriedOver: names
            };
        });
        // A row gone already can’t be told from a new one: say it.
        let isNew = !copies.length;
        await this._runDbStoreWriteWithRetry(
            () =>
                this._runDbStoreWrite((store) => {
                    for (const copy of copies) {
                        const request = store.getKey(copy.key);
                        request.onsuccess = () => {
                            if (request.result !== undefined) return;
                            isNew = true;
                            store.put(copy);
                        };
                    }
                }),
            { maxAttempts: WRITE_ATTEMPTS, delayMs: WRITE_RETRY_DELAY_MS }
        );
        return isNew;
    }

    /**
     * Store a row. `supersedes` names the row of the same document whose
     * bytes this one holds in full (the shorter run of a held burst): the
     * new row takes its place in the order, and it is gone once the new one
     * is stored. Rows never change their bytes under one id, so an
     * acknowledgement always names exactly the bytes the room has. Other
     * tabs are not told: a copy they loaded stays theirs to send.
     */
    async append(record: CloudWalRecord, supersedes?: string): Promise<void> {
        const key = recordKey(record);
        const oldKey =
            supersedes && supersedes !== record.clientTransactionId
                ? recordKey({ ...record, clientTransactionId: supersedes })
                : null;
        if (this._ackedKeys.has(key)) {
            return;
        }
        if (oldKey) {
            this._superseded.set(key, [
                oldKey,
                ...(this._superseded.get(oldKey) ?? [])
            ]);
            this._superseded.delete(oldKey);
        }
        const existing =
            this._records.get(key) ??
            (oldKey ? this._records.get(oldKey) : undefined);
        const seq =
            typeof record.seq === 'number' &&
            Number.isFinite(record.seq) &&
            record.seq > 0
                ? record.seq
                : typeof existing?.seq === 'number' && existing.seq > 0
                  ? existing.seq
                  : this._lifecycle.loaded
                    ? this._nextSeq
                    : undefined;
        if (seq !== undefined && seq >= this._nextSeq) {
            this._nextSeq = seq + 1;
        }
        const userId = record.userId ?? existing?.userId ?? this.userId;
        const stored = persistableRecord({
            ...record,
            ...(seq !== undefined ? { seq } : {}),
            ...(userId ? { userId } : {})
        });
        const writeVersion = ++this._nextWriteVersion;
        this._latestWriteVersion.set(stored.key, writeVersion);
        const rowsToWrite = [
            stored,
            ...this._unpersistedRows().filter(
                (row) => row.key !== stored.key && row.key !== oldKey
            )
        ];
        const forgetOldRecord = () => {
            if (oldKey) {
                this._removeRecord(oldKey);
                this._unpersisted.delete(oldKey);
                this._heldStaged.delete(oldKey);
            }
        };
        const commitStoredRecord = () => {
            if (stored.seq === undefined && this._lifecycle.loaded) {
                stored.seq = this._nextSeq++;
            }
            this._putRecord(stored.key, stored);
            forgetOldRecord();
        };
        try {
            // Rows refused earlier ride along, so one good write heals the log.
            await this._putRowsWithRetry(
                rowsToWrite,
                this.health === 'unavailable' ? 1 : WRITE_ATTEMPTS
            );
        } catch (error) {
            if (this._ackedKeys.has(stored.key)) {
                if (this._latestWriteVersion.get(stored.key) === writeVersion) {
                    this._latestWriteVersion.delete(stored.key);
                }
                return;
            }
            if (this._latestWriteVersion.get(stored.key) === writeVersion) {
                commitStoredRecord();
                this._unpersisted.add(stored.key);
                this._unavailableState();
                this._scheduleRecovery();
                if (!this._isClosed()) {
                    this._emitChange();
                }
            }
            throw new CloudWalPersistError(error);
        }
        const writtenKeys = rowsToWrite.map((row) => row.key);
        this._noteRowsStored(rowsToWrite);
        // Any row acknowledged while the IndexedDB write was in flight (this
        // row or an earlier unpersisted row riding along) must be deleted from
        // IndexedDB so it is never replayed after a reload.
        await this._cleanupAckedWrittenKeys(writtenKeys);
        if (this._ackedKeys.has(stored.key)) {
            if (this._latestWriteVersion.get(stored.key) === writeVersion) {
                this._latestWriteVersion.delete(stored.key);
            }
            forgetOldRecord();
            const prevHealth = this.health;
            this._markPersisted(
                rowsToWrite.filter((row) => row.key !== stored.key)
            );
            if (!this._isClosed() && this.health !== prevHealth) {
                this._emitChange();
            }
            return;
        }
        if (this._latestWriteVersion.get(stored.key) === writeVersion) {
            commitStoredRecord();
        }
        this._markPersisted(rowsToWrite);
        if (!this._isClosed()) {
            this._emitChange();
        }
    }

    private async _probe(): Promise<void> {
        const probe = persistableRecord({
            assetId: '__wal_probe__',
            documentId: 'wal-probe',
            clientTransactionId: 'probe',
            updateBytes: new Uint8Array([1]),
            state: 'applied',
            createdAt: Date.now(),
            attempts: 0
        });
        await this._putRowsWithRetry([probe]);
        await this._deleteKeysWithRetry([probe.key]);
    }

    private async _deleteKeys(keys: string[]): Promise<void> {
        await this._runDbStoreWrite((store) => {
            for (const key of keys) {
                store.delete(key);
            }
        });
    }

    private async _deleteKeysWithRetry(keys: string[]): Promise<void> {
        await this._runDbStoreWriteWithRetry(() => this._deleteKeys(keys), {
            maxAttempts: 2
        });
    }

    async acknowledge(record: CloudWalRecord): Promise<void> {
        try {
            await this.acknowledgeMany(record.assetId, record.documentId, [
                record.clientTransactionId
            ]);
        } catch (deleteError) {
            console.warn('CloudDurableWal: acknowledge failed', deleteError);
            throw deleteError;
        }
    }

    async acknowledgeMany(
        assetId: string,
        documentId: string,
        clientTransactionIds: string[],
        /** False for a row a longer one replaced: no room has it yet. */
        announce = true
    ): Promise<void> {
        if (!clientTransactionIds.length) {
            return;
        }
        const keys = clientTransactionIds.map((clientTransactionId) =>
            recordKey({ assetId, documentId, clientTransactionId })
        );
        const persistedKeys = keys.filter(
            (key) =>
                this._persistedKeys.has(key) ||
                (!this._unpersisted.has(key) &&
                    (!this._lifecycle.loaded ||
                        this._records.has(key) ||
                        this._pendingDeletes.has(key)))
        );
        let hadLocal = false;
        for (const key of keys) {
            this._rememberAcknowledged(key);
            persistedKeys.push(...(this._superseded.get(key) ?? []));
            this._superseded.delete(key);
            if (this._heldStaged.delete(key)) {
                hadLocal = true;
            }
            if (this._removeRecord(key)) {
                hadLocal = true;
            }
            if (this._unpersisted.delete(key)) {
                hadLocal = true;
            }
        }
        const deleteError = persistedKeys.length
            ? await this._deletePersistedKeys(persistedKeys)
            : null;
        if (
            persistedKeys.length > 0 &&
            !deleteError &&
            this._lifecycle.loaded &&
            this._unpersisted.size === 0 &&
            this._pendingDeletes.size === 0 &&
            this.health === 'unavailable'
        ) {
            this._markPersisted();
        }
        if (hadLocal || persistedKeys.length) {
            if (announce) {
                this._announceDropped(keys);
            }
            if (!this._isClosed()) {
                this._emitChange();
            }
        }
        if (deleteError) {
            throw deleteError;
        }
    }

    close(): void {
        this._transitionLifecycle({
            kind: 'closed',
            loaded: this._lifecycle.loaded
        });
        if (this._activeDbOps === 0) {
            this._resetDb();
        }
        this._peerChannel?.close();
        this._peerChannel = null;
        this._latestWriteVersion.clear();
        this._changeListeners.clear();
    }
}
